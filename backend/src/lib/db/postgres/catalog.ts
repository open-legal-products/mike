/**
 * What `public` holds: tables and views with their columns, keys and foreign
 * keys, and functions with their arguments. Every identifier in a compiled
 * statement is looked up here, and embedded relations are resolved from here,
 * as PostgREST does with its schema cache.
 *
 * It is a copy, and a migration can overtake it. So nothing that decides what
 * a statement stores or calls is taken from it on trust: Postgres types a
 * payload itself, and checks that a function is still the one described here
 * (./compile.ts).
 */

export type Relation = {
  name: string;
  /** Column name to its type as Postgres prints it. */
  columns: ReadonlyMap<string, string>;
  primaryKey: readonly string[];
};

export type Reference = {
  from: string;
  fromColumns: readonly string[];
  to: string;
  toColumns: readonly string[];
  /** The referencing columns are themselves unique, so at most one row points at each target. */
  unique: boolean;
};

export type Routine = {
  name: string;
  /**
   * Which function this is. Postgres does not let a function change its
   * arguments or what it returns: one with others is a new one, with a new oid.
   */
  oid: string;
  arguments: readonly { name: string; type: string; optional: boolean }[];
  returns: "void" | "scalar" | "row";
  /** `returns setof` or `returns table`. */
  many: boolean;
};

export type Catalog = {
  relations: ReadonlyMap<string, Relation>;
  references: readonly Reference[];
  routines: ReadonlyMap<string, readonly Routine[]>;
};

/** One row, one column: the whole catalog as JSON text. */
export const CATALOG_SQL = `
with relation as (
  select c.oid, c.relname
  from pg_catalog.pg_class c
  where c.relnamespace = 'public'::pg_catalog.regnamespace
    and c.relkind in ('r', 'v', 'm', 'f', 'p')
    and not c.relispartition
),
key as (
  select k.oid, k.conrelid, k.contype, k.confrelid,
    (select pg_catalog.array_agg(a.attname::text order by n.position)
     from pg_catalog.unnest(k.conkey) with ordinality n(attnum, position)
     join pg_catalog.pg_attribute a on a.attrelid = k.conrelid and a.attnum = n.attnum) as columns,
    (select pg_catalog.array_agg(a.attname::text order by n.position)
     from pg_catalog.unnest(k.confkey) with ordinality n(attnum, position)
     join pg_catalog.pg_attribute a on a.attrelid = k.confrelid and a.attnum = n.attnum) as target_columns
  from pg_catalog.pg_constraint k
  where k.conrelid in (select oid from relation) and k.contype in ('p', 'u', 'f')
),
routine as (
  select p.oid, p.proname, p.pronargs, p.pronargdefaults, p.proargnames, p.proretset,
    p.prorettype, t.typtype, t.typrelid, p.proargmodes::text[] as modes,
    -- proargtypes counts from 0, proargnames and proallargtypes from 1.
    coalesce(p.proallargtypes, pg_catalog.string_to_array(p.proargtypes::text, ' ')::oid[]) as types
  from pg_catalog.pg_proc p
  join pg_catalog.pg_type t on t.oid = p.prorettype
  where p.pronamespace = 'public'::pg_catalog.regnamespace
    and p.prokind = 'f'
    and p.provariadic = 0
    and p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
)
select pg_catalog.json_build_object(
  'relations', (
    select coalesce(pg_catalog.json_agg(pg_catalog.json_build_object(
      'name', r.relname,
      'columns', (
        select coalesce(pg_catalog.json_agg(pg_catalog.json_build_array(
          a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod)) order by a.attnum), '[]')
        from pg_catalog.pg_attribute a
        where a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped),
      'primaryKey', coalesce((
        select pg_catalog.to_json(k.columns) from key k where k.conrelid = r.oid and k.contype = 'p'), '[]')
    )), '[]') from relation r),
  'references', (
    select coalesce(pg_catalog.json_agg(pg_catalog.json_build_object(
      'from', source.relname, 'fromColumns', k.columns,
      'to', target.relname, 'toColumns', k.target_columns,
      'unique', exists (
        select 1 from key u
        where u.conrelid = k.conrelid and u.contype in ('p', 'u')
          and u.columns <@ k.columns and k.columns <@ u.columns)
    )), '[]')
    from key k
    join relation source on source.oid = k.conrelid
    join relation target on target.oid = k.confrelid
    where k.contype = 'f'),
  'routines', (
    select coalesce(pg_catalog.json_agg(pg_catalog.json_build_object(
      'name', p.proname,
      'oid', p.oid::text,
      'arguments', (
        select coalesce(pg_catalog.json_agg(pg_catalog.json_build_object(
          'name', coalesce(p.proargnames[i.position], ''),
          'type', pg_catalog.format_type(p.types[i.position], null),
          'optional', i.nth > p.pronargs - p.pronargdefaults) order by i.position), '[]')
        from (
          select position, pg_catalog.row_number() over (order by position) as nth
          from pg_catalog.generate_subscripts(p.types, 1) position
          where p.modes is null or p.modes[position] in ('i', 'b')
        ) i),
      'returns', case
        when p.prorettype = 'pg_catalog.void'::pg_catalog.regtype then 'void'
        when p.modes && '{o,b,t}'::text[] or p.typtype = 'c'
          or p.prorettype = 'pg_catalog.record'::pg_catalog.regtype then 'row'
        else 'scalar' end,
      'many', p.proretset
    )), '[]') from routine p)
)::text`;

type CatalogJson = {
  relations: { name: string; columns: [string, string][]; primaryKey: string[] }[];
  references: Reference[];
  routines: Routine[];
};

export function parseCatalog(json: string): Catalog {
  const { relations, references, routines } = JSON.parse(json) as CatalogJson;
  const overloads = new Map<string, Routine[]>();
  for (const routine of routines) {
    const existing = overloads.get(routine.name);
    if (existing) existing.push(routine);
    else overloads.set(routine.name, [routine]);
  }
  return {
    relations: new Map(
      relations.map(({ name, columns, primaryKey }) => [name, { name, columns: new Map(columns), primaryKey }]),
    ),
    references,
    routines: overloads,
  };
}
