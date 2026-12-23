import type { Client } from "pg";

/**
 * At least two rows for every table, with every column filled that the
 * table's checks allow, so that reading them back compares every type in use.
 *
 * Row `k` of a table refers to row `k` of the tables it references: user 1
 * owns organization 1, project 1 belongs to both, and so on. Ids are written
 * out by {@link id}, which is how the comparisons tell a seeded id from one a
 * database generated.
 */

const FIXED = "00000000-0000-4000-8000-";
export const isFixedId = (value: string): boolean => value.startsWith(FIXED);
/** Row `row` of `table`, or any other id a test wants to choose. */
export function id(table: string, row: number): string {
  let hash = 0;
  for (const char of table) hash = (hash * 31 + char.charCodeAt(0)) % 0xffff_ffff;
  return `${FIXED}${hash.toString(16).padStart(8, "0")}${row.toString(16).padStart(4, "0")}`;
}
export const email = (user: number): string => `user${user}@example.test`;
const hex = (length: number, row: number): string => String(row).repeat(length).slice(0, length);

type Value = string | number | boolean | null | object;
type Row = Record<string, Value>;
const ROWS = [1, 2] as const;

/** What the generated value would get wrong: a check, a key, or how the rows relate. */
const COLUMNS: Record<string, (row: number) => Value> = {
  "*.org_id": (row) => id("organizations", row),
  "*.user_id": (row) => id("users", row),
  "*.email": email,
  "*.user_email": email,
  "*.shared_with_email": email,
  "*.account_email": email,
  "*.submitter_email": email,
  "*.content_hash": (row) => hex(64, row),
  "*.content_sha256": (row) => hex(64, row),
  "*.router": (row) => `router-${row}`,
  "*.model_id": (row) => `vendor/model-${row}`,
  "*.deleted_at": () => null,
  "*.deleted_by": () => null,
  "*.archived_at": () => null,
  "org_departure_archives.archived_at": () => "2026-01-05T03:04:05.123456Z",
  "tabular_review_legacy_shares.archived_at": () => "2026-01-05T03:04:05.123456Z",
  "audit_events.project_id": (row) => id("projects", row),
  "audit_events.chat_id": (row) => id("chats", row),
  "audit_events.document_id": (row) => id("documents", row),
  "audit_events.review_id": (row) => id("tabular_reviews", row),
  "db_jobs.status": (row) => (row === 1 ? "pending" : "running"),
  "db_jobs.kind": (row) => `seed.kind_${row}`,
  "db_jobs.payload": (row) => ({
    userId: id("users", row),
    actorUserId: id("users", row),
    versionId: id("document_versions", row),
    base: { userId: id("users", row) },
  }),
  "document_version_texts.status": () => "ready",
  "document_version_texts.source_revision": (row) => id("text_revision", row),
  "document_versions.text_revision": (row) => id("text_revision", row),
  "documents.current_version_id": (row) => id("document_versions", row),
  "library_folders.parent_folder_id": () => null,
  "project_subfolders.parent_folder_id": () => null,
  "memory_files.scope": (row) => (row === 1 ? "user" : "project"),
  "memory_files.user_id": (row) => (row === 1 ? id("users", 1) : null),
  "memory_files.org_id": (row) => (row === 1 ? id("organizations", 1) : null),
  "memory_files.project_id": (row) => (row === 2 ? id("projects", 2) : null),
  "memory_consolidation_states.conversation_id": (row) => id("chats", row),
  "memory_conversation_activity.conversation_id": (row) => id("chats", row),
  "memory_conversation_turn_leases.conversation_id": (row) => id("chats", row),
  "memory_consolidation_states.surface": () => "chat",
  "memory_conversation_activity.surface": () => "chat",
  "memory_conversation_turn_leases.surface": () => "chat",
  "mike_skills.source_commit": (row) => hex(40, row),
  "org_members.role": () => "owner",
  "org_members.can_access_private_content": () => false,
  "org_private_content_access.kind": () => "project",
  "org_private_content_access.item_id": (row) => id("projects", row),
  "org_departure_archives.kind": () => "project",
  "org_departure_archives.item_id": (row) => id("projects", row),
  "organizations.kind": (row) => (row === 2 ? "personal" : "team"),
  "organizations.personal_user_id": (row) => (row === 2 ? id("users", 2) : null),
  "organizations.purge_after": () => null,
  "playbook_runs.status": () => "running",
  "playbook_imports.status": () => "running",
  "tabular_reviews.document_ids": (row) => [id("documents", row)],
  "tabular_reviews.active_generation_id": () => null,
  "tabular_reviews.generation_lease_expires_at": () => null,
  "upload_session_files.expected_size_bytes": (row) => 1_000 + row,
  "upload_sessions.expected_total_bytes": (row) => 1_000 + row,
  "upload_sessions.expected_file_count": () => 1,
  "user_mcp_connectors.transport": () => "streamable_http",
  "user_profiles.account_deletion_requested_at": () => null,
  "user_profiles.profile_photo": () => "data:image/png;base64,iVBORw0KGgo=",
  "word_document_edits.occurrence": () => "all",
  "word_document_edits.apply_status": () => "applied",
  "hidden_skills.skill_id": (row) => id("skills", row),
};

/** Text that a driver gluing strings together would get wrong. */
const awkward = (name: string, row: number): string => `${name} ${row}: "q" 'a' \\ % é 漢 😀, (x)`;

function generated(table: string, name: string, type: string, choices: string[] | null, row: number): Value {
  const chosen = COLUMNS[`${table}.${name}`] ?? COLUMNS[`*.${name}`];
  if (chosen) return chosen(row);
  if (choices) return choices[(row - 1) % choices.length];
  switch (type) {
    case "uuid":
      return id(name, row);
    case "text":
      return awkward(name, row);
    case "text[]":
      return [`${name} ${row}`, "", "NULL", 'a,"b"', "c\\d", "{e}"];
    case "jsonb":
      return { [name]: row, big: 9007199254740991, half: 0.5, list: [1, "two", null, { three: true }], "ké": "\u2028" };
    case "timestamp with time zone":
      // Microseconds, and none, which Postgres prints without a fraction.
      return row === 1 ? "2026-01-02T03:04:05.123456Z" : "2026-01-03T00:00:00Z";
    case "date":
      return `2026-01-0${row}`;
    case "boolean":
      return true;
    case "bigint":
      return 9_007_199_254_740_000 + row;
    case "integer":
    case "smallint":
      return row;
    default:
      throw new Error(`the seed has no value for ${table}.${name} (${type})`);
  }
}

type Column = { name: string; type: string; target: string | null; choices: string[] | null };

const TABLES_SQL = `
select c.relname as table, pg_catalog.json_agg(pg_catalog.json_build_object(
  'name', a.attname,
  'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
  -- The narrowest foreign key: (org_id, user_id) to org_members also has one per column.
  'target', (
    select f.relname || '.' || fa.attname
    from pg_catalog.pg_constraint k
    join pg_catalog.pg_class f on f.oid = k.confrelid
    join pg_catalog.pg_attribute fa
      on fa.attrelid = k.confrelid and fa.attnum = k.confkey[pg_catalog.array_position(k.conkey, a.attnum)]
    where k.conrelid = c.oid and k.contype = 'f' and a.attnum = any (k.conkey)
    order by pg_catalog.cardinality(k.conkey) limit 1),
  -- What a check of the form column = ANY (ARRAY['a'::text, ...]) allows.
  'choices', (
    select pg_catalog.array_agg(m[1])
    from pg_catalog.pg_constraint k,
      pg_catalog.regexp_matches(
        pg_catalog.substring(pg_catalog.pg_get_constraintdef(k.oid), '\\m' || a.attname || ' = ANY \\(ARRAY\\[([^]]*)'),
        '''([^'']+)''::text', 'g') m
    where k.conrelid = c.oid and k.contype = 'c')
) order by a.attnum) as columns
from pg_catalog.pg_class c
join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname <> 'schema_migrations' and left(c.relname, 3) <> 'zz_'
group by c.relname order by c.relname`;

async function insert(client: Client, table: string, row: Row): Promise<void> {
  const names = Object.keys(row).map((name) => `"${name}"`).join(", ");
  await client.query(
    `insert into public."${table}" (${names}) overriding system value select ${names} from json_populate_record(null::public."${table}", $1::json)`,
    [JSON.stringify(row)],
  );
}

/** Rows the generic ones leave out, by table. */
const EXTRA: [string, Row][] = [
  // A member of a deleted organization, whom lib/access.ts must refuse.
  [
    "organizations",
    {
      id: id("organizations", 3),
      name: "Deleted team",
      kind: "team",
      created_by: id("users", 1),
      deleted_at: "2026-02-01T00:00:00Z",
      purge_after: "2099-01-01T00:00:00Z",
    },
  ],
  ["org_members", { id: id("org_members", 3), org_id: id("organizations", 3), user_id: id("users", 1), role: "owner" }],
  ["org_members", { id: id("org_members", 4), org_id: id("organizations", 1), user_id: id("users", 2), role: "member" }],
  ["org_members", { id: id("org_members", 5), org_id: id("organizations", 1), user_id: id("users", 3), role: "admin" }],
];

/** Fill an installed schema. Triggers and foreign keys are off while it runs. */
export async function seed(client: Client): Promise<void> {
  await client.query("begin");
  await client.query("set local session_replication_role = replica");
  for (const user of [1, 2, 3]) {
    await client.query(
      `insert into auth.users (id, email, aud, role, encrypted_password, email_confirmed_at, created_at, updated_at, raw_user_meta_data)
       values ($1, $2, 'authenticated', 'authenticated', 'x', $3, $3, $3, '{}')`,
      [id("users", user), email(user), "2026-01-01T00:00:00Z"],
    );
  }
  const { rows: tables } = await client.query<{ table: string; columns: Column[] }>(TABLES_SQL);
  for (const { table, columns } of tables) {
    for (const row of ROWS) {
      const values: Row = {};
      for (const { name, type, target, choices } of columns) {
        const fixed = COLUMNS[`${table}.${name}`];
        const [parent, key] = target?.split(".") ?? [];
        // A key that is itself a reference (org_members.user_id) is resolved by its own column.
        values[name] = fixed
          ? fixed(row)
          : parent && key === "id"
            ? id(parent, row)
            : name === "id" && type === "uuid"
              ? id(table, row)
              : generated(table, name, type, choices, row);
      }
      await insert(client, table, values);
    }
  }
  for (const [table, row] of EXTRA) await insert(client, table, row);
  await client.query("commit");
}
