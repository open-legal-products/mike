const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runPsqlScript, parseArguments, parseBoolean } = require("./psql");

const SCRIPTS = path.resolve(__dirname, "..", "..", "..", "backend", "scripts");

// A database that records what it is sent and answers from a table.
function recorder(answers = {}) {
  const sent = [];
  const client = {
    query: async ({ text }) => {
      sent.push(text.trim());
      for (const [needle, result] of Object.entries(answers)) {
        if (text.includes(needle)) return result;
      }
      return { rows: [], fields: [] };
    },
  };
  return { client, sent };
}

test("statements are sent one at a time, whole", async () => {
  const { client, sent } = recorder();
  await runPsqlScript(client, `
    -- a comment; with a semicolon
    create table a (note text default 'x;y');
    do $$ begin perform 1; perform 2; end $$;
    select $tag$ a ; b $tag$ /* c ; d */ ;
    select 1
  `);
  assert.deepEqual(sent.map((text) => text.replace(/^-- a comment; with a semicolon\s*/, "")), [
    "create table a (note text default 'x;y');",
    "do $$ begin perform 1; perform 2; end $$;",
    "select $tag$ a ; b $tag$ /* c ; d */ ;",
    "select 1",
  ]);
});

test("variables are written in as values, literals and identifiers", async () => {
  const { client, sent } = recorder();
  await runPsqlScript(client, `
    \\set limit 5
    \\set name 'O''Brien'
    select :limit, :'name', :"name", :'missing', now()::text, ':limit', $$ :limit $$;
  `);
  assert.deepEqual(sent, [
    `select 5, 'O''Brien', "O'Brien", :'missing', now()::text, ':limit', $$ :limit $$;`,
  ]);
});

test("a value given from outside is quoted, never run", async () => {
  const { client, sent } = recorder();
  await runPsqlScript(client, "alter role mike_app password :'pw';", { pw: "x'; drop table users; --" });
  assert.deepEqual(sent, ["alter role mike_app password 'x''; drop table users; --';"]);
});

test("\\if chooses one branch, and skipped branches run nothing", async () => {
  const script = `
    \\if :{?mode}
    \\else
      \\set mode supabase
    \\endif
    select :'mode' = 'builtin' as builtin \\gset
    \\if :builtin
      select 'builtin';
      \\if :{?extra}
        select 'extra';
      \\endif
    \\elif :{?never}
      select 'never';
    \\else
      select 'supabase';
      \\set leaked 1
    \\endif
    select 'after';
  `;
  const builtin = recorder({ "as builtin": { rows: [[true]], fields: [{ name: "builtin" }] } });
  const variables = await runPsqlScript(builtin.client, script, { mode: "builtin" });
  assert.deepEqual(builtin.sent, ["select 'builtin' = 'builtin' as builtin", "select 'builtin';", "select 'after';"]);
  assert.equal(variables.leaked, undefined, "a \\set in a branch not taken does nothing");

  const other = recorder({ "as builtin": { rows: [[false]], fields: [{ name: "builtin" }] } });
  await runPsqlScript(other.client, script);
  assert.deepEqual(other.sent, ["select 'supabase' = 'builtin' as builtin", "select 'supabase';", "select 'after';"]);
});

test("\\gexec runs every value of the result", async () => {
  const { client, sent } = recorder({
    "from pg_database": { rows: [["grant connect on database a to r"], [null], ["grant connect on database b to r"]], fields: [{ name: "format" }] },
  });
  await runPsqlScript(client, "select format('...') from pg_database\n\\gexec\nselect 2;");
  assert.deepEqual(sent, [
    "select format('...') from pg_database",
    "grant connect on database a to r",
    "grant connect on database b to r",
    "select 2;",
  ]);
});

test("the first failing statement ends the run", async () => {
  const sent = [];
  const client = {
    query: async ({ text }) => {
      sent.push(text.trim());
      if (text.includes("boom")) throw new Error("syntax error");
      return { rows: [], fields: [] };
    },
  };
  await assert.rejects(runPsqlScript(client, "select 1; select boom; select 3;"), /syntax error/);
  assert.deepEqual(sent, ["select 1;", "select boom;"]);
});

test("a script that uses more of psql than this reads is refused, not half-run", async () => {
  const { client } = recorder();
  await assert.rejects(runPsqlScript(client, "\\copy t from 'file'"), /uses \\copy/);
  await assert.rejects(runPsqlScript(client, "\\if true\nselect 1;"), /without \\endif/);
  await assert.rejects(runPsqlScript(client, "\\endif"), /without \\if/);
  await assert.rejects(runPsqlScript(client, "\\gset"), /no query before it/);
  await assert.rejects(runPsqlScript(client, "\\if maybe\n\\endif"), /not true or false/);
});

test("arguments and booleans read as psql reads them", () => {
  assert.deepEqual(parseArguments(" name  'two words' "), ["name", "two words"]);
  assert.deepEqual(parseArguments("a 'it''s' b"), ["a", "it's", "b"]);
  assert.deepEqual(parseArguments("pre'fix'"), ["prefix"]);
  for (const yes of ["t", "true", "TRUE", "on", "1", "y", "yes"]) assert.equal(parseBoolean(yes), true, yes);
  for (const no of ["f", "false", "off", "0", "n", "no"]) assert.equal(parseBoolean(no), false, no);
});

// The scripts the app runs at every start. Any psql command they come to use
// beyond the ones above fails here, for each way through their branches.
test("the backend's own scripts use only what this reads", async () => {
  const answer = (value) => ({ rows: [[value]], fields: [{ name: "answer" }] });
  for (const name of ["plain-postgres-prelude.sql", "builtin-auth.sql", "direct-driver-grants.sql"]) {
    const script = fs.readFileSync(path.join(SCRIPTS, name), "utf8");
    for (const truth of [true, false]) {
      const sent = [];
      const client = {
        query: async ({ text }) => {
          sent.push(text);
          // What these scripts ask with \gset are yes-or-no questions; what
          // they build with format() for \gexec finds nothing to do here.
          if (text.includes("format(") || /^\s*select\s+'/i.test(text)) return answer(null);
          const columns = [...text.split(/\bfrom\b/i)[0].matchAll(/\bas\s+([a-z_]+)/gi)].map((match) => match[1]);
          return columns.length > 0
            ? { rows: [columns.map(() => truth)], fields: columns.map((name) => ({ name })) }
            : answer(null);
        },
      };
      await runPsqlScript(client, script, {
        auth_driver: "builtin",
        mike_app_password: "a",
        mike_auth_password: "b",
        mike_accounts_password: "c",
        mike_app_opens_later: "1",
      });
      assert.ok(sent.length > 3, `${name} ran`);
      for (const text of sent) assert.doesNotMatch(text, /^\s*\\/m, `${name}: a psql command reached the database`);
    }
  }
});
