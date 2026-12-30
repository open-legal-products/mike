import { createHash } from "node:crypto";
import { isFixedId } from "./seed";

/**
 * Two copies of one database, after the same statements ran on each: the first
 * through PostgREST, then the second through the direct driver. They may
 * differ in two things only. Ids a database generated have other values, but
 * must stand for the same rows everywhere. Times a database took from its
 * clock are later in the second copy, by no more than it took to run a
 * statement on both.
 */
export type Rows = Record<string, unknown[]>;

/**
 * The columns that Postgres sets from its clock, among those the suites cause
 * to be written, by table; `payload.x` is a key inside a jsonb column. In any
 * other place a time must be equal, because a caller supplied it. So must it
 * in these when a caller did: only the clock leaves the two values a
 * statement apart, the direct driver's the later one.
 */
const CLOCK_COLUMNS: Record<string, string> = {
  api_key_usage_batches: "recorded_at",
  api_key_usage_daily: "updated_at",
  assistant_turn_runs: "closed_at expires_at opened_at",
  audit_events: "created_at detail.purge_after",
  chat_messages: "created_at memory_eligible_at",
  chats: "created_at updated_at",
  db_jobs: "claimed_at created_at finished_at payload.projectTerminalAt payload.terminalAt run_at",
  default_skill_installations: "installed_at",
  document_version_texts: "updated_at",
  document_versions: "created_at deleted_at",
  documents: "created_at updated_at",
  library_folders: "created_at updated_at",
  memory_consolidation_states: "latest_terminal_at run_after updated_at",
  memory_conversation_activity: "latest_turn_completed_at quiet_until updated_at",
  memory_conversation_turn_leases: "created_at expires_at",
  memory_files: "created_at learning_cutoff_at updated_at",
  mike_skill_assets: "created_at",
  mike_skills: "created_at updated_at",
  org_departure_events: "created_at",
  org_members: "updated_at",
  org_private_content_access: "opened_at",
  org_router_models: "created_at updated_at",
  organizations: "deleted_at purge_after updated_at",
  playbook_runs: "completed_at updated_at",
  project_subfolders: "created_at updated_at",
  projects: "created_at updated_at",
  quick_actions: "created_at updated_at",
  skills: "created_at",
  tabular_reviews: "generation_lease_expires_at updated_at",
  upload_processing_jobs: "locked_at updated_at",
  upload_session_files: "created_at updated_at",
  upload_sessions: "created_at updated_at",
  user_google_drive_tokens: "updated_at",
  user_google_workspace_tokens: "updated_at",
  user_profiles: "updated_at",
  user_router_models: "created_at updated_at",
};
const CLOCK = new Set(Object.entries(CLOCK_COLUMNS).flatMap(([table, columns]) => columns.split(" ").map((column) => `${table}.${column}`)));
/** The same in an answer, where only the name is known, and the row an error quotes in its details. */
const CLOCK_ANSWERS = new Set([...CLOCK].map((column) => column.slice(column.lastIndexOf(".") + 1)).concat("mutation_at", "details"));

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const INSTANT = /(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(?:\+00(?::00)?|Z)/;
const INSTANTS = new RegExp(INSTANT, "g");
const isGenerated = (id: string): boolean => !isFixedId(id);

function micros(instant: string): bigint {
  const [, day, time, fraction = ""] = INSTANT.exec(instant) as RegExpExecArray;
  return BigInt(Date.parse(`${day}T${time}Z`)) * 1000n + BigInt(fraction.padEnd(6, "0"));
}

/** `value` with every string replaced; `field` is `table.column.key`, or in an answer the last key alone. */
function mapText(value: unknown, field: string, change: (text: string, field: string) => string): unknown {
  if (typeof value === "string") return change(value, field);
  if (Array.isArray(value)) return value.map((item) => mapText(item, field, change));
  if (value === null || typeof value !== "object") return value;
  const inside = (key: string) => (field === "" ? key : `${field}.${key}`);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [change(key, ""), mapText(item, inside(key), change)]));
}

/** A row as text without its clock times, cut at the generated ids nobody has paired yet. */
type Template = { pieces: string[]; ids: string[]; clock: string };

function group(items: Iterable<[string, string]>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const [key, item] of items) groups.set(key, [...(groups.get(key) ?? []), item]);
  return groups;
}

/**
 * A colour for each id in `rows` that says everything about where it appears:
 * in which rows, at which place, next to which other ids. Colours start equal
 * and are refined until no two more can be told apart.
 */
function colours(rows: Template[]): Map<string, string> {
  let colour = new Map(rows.flatMap(({ ids }) => ids.map((id) => [id, ""] as [string, string])));
  for (let told = 0; ; ) {
    const places: [string, string][] = [];
    for (const { pieces, ids } of rows) {
      const row = JSON.stringify([pieces, ids.map((id) => colour.get(id))]);
      ids.forEach((id, place) => places.push([id, `${place} ${row}`]));
    }
    const next = [...group(places)].map(([id, found]): [string, string] => [
      id,
      createHash("sha256").update(JSON.stringify([colour.get(id), found.sort()])).digest("hex"),
    ]);
    colour = new Map(next);
    const distinct = new Set(colour.values()).size;
    if (distinct === told) return colour;
    told = distinct;
  }
}

/** Which generated id of the one database is which of the other, as found out so far. */
export class Pairing {
  /** An id of the direct driver's database to PostgREST's, and back. */
  private readonly ids = new Map<string, string>();
  private readonly back = new Map<string, string>();
  private lag = 0n;

  /** A statement ran on one database and then the other, in `ms` altogether. */
  ran(ms: number): void {
    const micros = BigInt(Math.ceil(ms) + 1) * 1000n;
    if (micros > this.lag) this.lag = micros;
  }

  /**
   * `direct` as `rest` has it wherever the difference is allowed. So the two
   * answers agree if the result is `rest`, and otherwise it shows where not.
   */
  answer(rest: unknown, direct: unknown): unknown {
    return this.translated(rest, direct, "", CLOCK_ANSWERS, this.ids);
  }

  /** The same for the rows of some tables, both sorted alike. Their order is not compared. */
  rows(rest: Rows, direct: Rows): { rest: Rows; direct: Rows } {
    const ids = this.paired(rest, direct);
    const sorted = (rows: unknown[], table: string, known: ReadonlyMap<string, string>) =>
      rows
        .map((row) => ({ row, ...template(row, table, known, () => false) }))
        .map(({ row, pieces, clock }) => ({ row, key: JSON.stringify([pieces, clock]) }))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map(({ row }) => row);
    const answer: { rest: Rows; direct: Rows } = { rest: {}, direct: {} };
    for (const table of Object.keys(rest)) {
      answer.rest[table] = sorted(rest[table], table, new Map());
      answer.direct[table] = sorted(direct[table], table, ids).map((row, index) =>
        this.translated(answer.rest[table][index], row, table, CLOCK, ids),
      );
    }
    return answer;
  }

  private pair(ids: Map<string, string>, direct: string, rest: string): void {
    ids.set(direct, rest);
    if (ids === this.ids) this.back.set(rest, direct);
  }

  private translated(rest: unknown, direct: unknown, field: string, clock: ReadonlySet<string>, ids: Map<string, string>): unknown {
    if (typeof direct === "string") {
      const theirs = typeof rest === "string" ? (rest.match(UUID) ?? []) : [];
      let place = 0;
      const text = direct.replace(UUID, (id) => {
        const their = theirs[place++];
        // First seen here, at the same place in both: that is what pairs them.
        if (ids === this.ids && isGenerated(id) && !ids.has(id) && their && isGenerated(their) && !this.back.has(their)) {
          this.pair(ids, id, their);
        }
        return ids.get(id) ?? id;
      });
      if (!clock.has(field)) return text;
      const earlier = typeof rest === "string" ? (rest.match(INSTANTS) ?? []) : [];
      place = 0;
      return text.replace(INSTANTS, (time) => {
        const other = earlier[place++];
        const apart = other === undefined ? -1n : micros(time) - micros(other);
        return apart >= 0n && apart <= this.lag ? other : time;
      });
    }
    if (Array.isArray(direct)) {
      return direct.map((item, index) => this.translated(Array.isArray(rest) ? rest[index] : undefined, item, field, clock, ids));
    }
    if (direct === null || typeof direct !== "object") return direct;
    const theirs = rest !== null && typeof rest === "object" ? (rest as Record<string, unknown>) : {};
    // An answer names its columns itself; a row's are its table's.
    const inside = (key: string) => (clock === CLOCK ? `${field}.${key}` : key);
    return Object.fromEntries(
      Object.entries(direct).map(([key, item]) => {
        const name = key.replace(UUID, (id) => ids.get(id) ?? id);
        return [name, this.translated(theirs[name], item, inside(key), clock, ids)];
      }),
    );
  }

  /** Every generated id in the rows to its counterpart. Only what is certain is remembered for the next comparison. */
  private paired(rest: Rows, direct: Rows): Map<string, string> {
    const templates = (rows: Rows, known: ReadonlyMap<string, string>, isOpen: (id: string) => boolean) =>
      Object.entries(rows)
        .flatMap(([table, list]) => list.map((row) => template(row, table, known, isOpen)))
        .filter(({ ids }) => ids.length > 0);
    let ids = this.ids;
    for (;;) {
      const taken = new Set(ids.values());
      const ours = templates(direct, ids, (id) => isGenerated(id) && !ids.has(id));
      const theirs = templates(rest, new Map(), (id) => isGenerated(id) && !taken.has(id));
      const flipped = (rows: Template[]) => group([...colours(rows)].map(([id, colour]) => [colour, id]));
      const [found, wanted] = [flipped(ours), flipped(theirs)];
      let tied: string | null = null;
      let settled = 0;
      for (const [colour, members] of found) {
        const counterparts = wanted.get(colour) ?? [];
        if (members.length === 1 && counterparts.length === 1) {
          this.pair(ids, members[0], counterparts[0]);
          settled += 1;
        } else if (members.length === counterparts.length && (tied === null || colour < tied)) tied = colour;
      }
      if (tied === null) return ids;
      if (settled > 0) continue;
      // Rows that are the same but for their ids and times: any pairing will
      // do, and the order they were written in is the likely one.
      if (ids === this.ids) ids = new Map(ids);
      const first = (rows: Template[], members: string[]) =>
        members
          .map((id) => ({ id, clock: rows.filter((row) => row.ids.includes(id)).map(({ clock }) => clock).sort().join() }))
          .sort((a, b) => (a.clock < b.clock ? -1 : 1))[0].id;
      this.pair(ids, first(ours, found.get(tied) as string[]), first(theirs, wanted.get(tied) as string[]));
    }
  }
}

function template(row: unknown, table: string, known: ReadonlyMap<string, string>, isOpen: (id: string) => boolean): Template {
  const clock: string[] = [];
  const text = JSON.stringify(
    mapText(row, table, (value, field) => {
      if (!CLOCK.has(field)) return value;
      return value.replace(INSTANTS, (instant) => {
        clock.push(String(micros(instant)).padStart(20, "0"));
        return "<clock>";
      });
    }),
  );
  const pieces = [`${table} `];
  const ids: string[] = [];
  let end = 0;
  for (const match of text.matchAll(UUID)) {
    pieces[pieces.length - 1] += text.slice(end, match.index);
    end = match.index + match[0].length;
    if (isOpen(match[0])) {
      ids.push(match[0]);
      pieces.push("");
    } else pieces[pieces.length - 1] += known.get(match[0]) ?? match[0];
  }
  pieces[pieces.length - 1] += text.slice(end);
  return { pieces, ids, clock: clock.join() };
}
