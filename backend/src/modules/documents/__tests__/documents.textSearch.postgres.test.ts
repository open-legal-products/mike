import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { shippedMigration } from "../../../__tests__/helpers/shippedMigration";
import { AUTH_SCHEMA_STUB } from "../../../__tests__/helpers/authSchemaStub";

// Uses the same disposable-database convention as organization lifecycle tests.
const container = process.env.MIKE_TEST_POSTGRES_CONTAINER;
const database = `mike_test_document_text_${process.pid}_${Date.now()}`;
function sql(query: string) {
  execFileSync("docker", ["exec", "-i", container!, "psql", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-Xq"], {
    input: query, encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"],
  });
}
describe.skipIf(!container)("document text lifecycle in PostgreSQL", () => {
  let created = false;
  beforeAll(() => {
    execFileSync("docker", ["exec", container!, "createdb", "-U", "postgres", database]);
    created = true;
    sql("create schema auth; create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}',created_at timestamptz default now());");
    sql(AUTH_SCHEMA_STUB);
    sql(readFileSync(resolve(process.cwd(), "schema.sql"), "utf8"));
  }, 60_000);
  afterAll(() => {
    if (created) execFileSync("docker", ["exec", container!, "dropdb", "-U", "postgres", "--force", database]);
  });
  it("keeps backfill, revision publication, scopes, and permissions correct after migration replay", () => {
    // psql reads the script from stdin inside the container, where a
    // relative \ir cannot reach the repository: inline what it names.
    const script = resolve(process.cwd(), "src/modules/documents/__tests__/documents.textSearch.sql");
    const assertions = readFileSync(script, "utf8").replace(
      /^\\ir (.+)$/gm,
      (_line, path: string) => readFileSync(resolve(dirname(script), path.trim()), "utf8"),
    );
    const migration = shippedMigration("20261015_01_document_text_search.sql");
    sql(assertions); sql(migration); sql(migration);
    // The replayed 2026-10-15 file closes the text table to signed-in users
    // again; the migration that opens it under the document's rule follows.
    sql(shippedMigration("20261216_13_rls_documents.sql"));
    sql(assertions);
  }, 60_000);
});
