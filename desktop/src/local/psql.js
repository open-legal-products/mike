// Runs a psql script through the pure-JS `pg` client.
//
// The database is prepared by the same scripts Docker Compose runs
// (backend/scripts/plain-postgres-prelude.sql and builtin-auth.sql), which
// are written for psql: they take their passwords as psql variables and
// branch on them. The bundled Postgres ships no psql, so this reads the part
// of psql's language those scripts use:
//
//   \set name value          :name  :'name'  :"name"  :{?name}
//   \if  \elif  \else  \endif
//   \gset   (the row's columns become variables)
//   \gexec  (each value of the result is run as a statement)
//
// Anything else that starts with a backslash is an error, so a script that
// starts using more of psql fails in the tests, not on someone's computer.
// Like psql with ON_ERROR_STOP, the first failing statement ends the run.

const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*/;

const quoteLiteral = (value) => `'${String(value).replace(/'/g, "''")}'`;
const quoteIdentifier = (value) => `"${String(value).replace(/"/g, '""')}"`;

// psql's reading of a boolean: any unambiguous prefix of these words.
function parseBoolean(text) {
  const value = text.trim().toLowerCase();
  if (!value) throw new Error("\\if needs a value");
  for (const [word, result] of [["true", true], ["false", false], ["yes", true], ["no", false]]) {
    if (word.startsWith(value)) return result;
  }
  if (value === "on" || value === "1") return true;
  if (value === "off" || value === "0" || value === "of") return false;
  throw new Error(`\\if: "${text.trim()}" is not true or false`);
}

// One argument of a backslash command: bare, or in single quotes with ''
// for a quote. Arguments written next to each other are one value.
function parseArguments(text) {
  const values = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) { i += 1; continue; }
    let value = "";
    while (i < text.length && !/\s/.test(text[i])) {
      if (text[i] === "'") {
        i += 1;
        for (;;) {
          if (i >= text.length) throw new Error("unterminated quoted string");
          if (text[i] === "'" && text[i + 1] === "'") { value += "'"; i += 2; continue; }
          if (text[i] === "'") { i += 1; break; }
          value += text[i];
          i += 1;
        }
      } else {
        value += text[i];
        i += 1;
      }
    }
    values.push(value);
  }
  return values;
}

/**
 * @param {{ query: (config: { text: string, rowMode: "array" }) => Promise<{ rows: unknown[][], fields: { name: string }[] }> }} client
 * @param {string} script
 * @param {Record<string, string>} [initial] variables set before the script runs
 */
async function runPsqlScript(client, script, initial = {}) {
  const variables = new Map(Object.entries(initial));
  // One frame per open \if: whether its current branch runs, and whether any
  // branch of it has run (so a later \elif or \else does not).
  const conditions = [];
  const active = () => conditions.every((frame) => frame.running);
  const run = (text) => client.query({ text, rowMode: "array" });

  // :name and its quoted forms, in SQL and in a command's arguments. A name
  // that is not a variable is left as written, as psql does.
  function variableAt(text, i) {
    const next = text[i + 1];
    if (next === "'" || next === '"') {
      const match = IDENTIFIER.exec(text.slice(i + 2));
      if (!match || text[i + 2 + match[0].length] !== next || !variables.has(match[0])) return null;
      const value = variables.get(match[0]);
      return { length: match[0].length + 3, text: next === "'" ? quoteLiteral(value) : quoteIdentifier(value) };
    }
    if (next === "{" && text[i + 2] === "?") {
      const match = IDENTIFIER.exec(text.slice(i + 3));
      if (!match || text[i + 3 + match[0].length] !== "}") return null;
      return { length: match[0].length + 4, text: variables.has(match[0]) ? "TRUE" : "FALSE" };
    }
    if (next !== undefined && IDENTIFIER_START.test(next)) {
      const match = IDENTIFIER.exec(text.slice(i + 1));
      if (!variables.has(match[0])) return null;
      return { length: match[0].length + 1, text: variables.get(match[0]) };
    }
    return null;
  }
  function substitute(text) {
    let out = "";
    for (let i = 0; i < text.length; i += 1) {
      const found = text[i] === ":" && text[i - 1] !== ":" ? variableAt(text, i) : null;
      if (found) {
        out += found.text;
        i += found.length - 1;
      } else out += text[i];
    }
    return out;
  }

  async function command(line, pending) {
    const match = /^\\([A-Za-z]+)(.*)$/s.exec(line);
    if (!match) throw new Error(`cannot read the psql command: ${line.trim()}`);
    const [, name, rest] = match;
    switch (name) {
      case "if": {
        const running = active() && parseBoolean(substitute(rest));
        conditions.push({ running, taken: running, parent: active() });
        return;
      }
      case "elif": {
        const frame = conditions.at(-1);
        if (!frame) throw new Error("\\elif without \\if");
        frame.running = frame.parent && !frame.taken && parseBoolean(substitute(rest));
        frame.taken ||= frame.running;
        return;
      }
      case "else": {
        const frame = conditions.at(-1);
        if (!frame) throw new Error("\\else without \\if");
        frame.running = frame.parent && !frame.taken;
        frame.taken = true;
        return;
      }
      case "endif":
        if (!conditions.pop()) throw new Error("\\endif without \\if");
        return;
      default:
        break;
    }
    if (!active()) return;
    if (name === "set") {
      const [variable, ...values] = parseArguments(substitute(rest));
      if (!variable) throw new Error("\\set needs a name");
      variables.set(variable, values.join(""));
      return;
    }
    if (name === "gset" || name === "gexec") {
      if (!pending.trim()) throw new Error(`\\${name} with no query before it`);
      const result = await run(pending);
      if (name === "gset") {
        if (result.rows.length !== 1) throw new Error(`\\gset expects one row, got ${result.rows.length}`);
        result.fields.forEach((field, column) => {
          const value = result.rows[0][column];
          if (value === null || value === undefined) variables.delete(field.name);
          else variables.set(field.name, typeof value === "boolean" ? (value ? "t" : "f") : String(value));
        });
      } else {
        for (const row of result.rows) {
          for (const value of row) {
            if (value !== null && value !== undefined) await run(String(value));
          }
        }
      }
      return;
    }
    throw new Error(`this script uses \\${name}, which Mike's psql reader does not know`);
  }

  // Walk the script once. Text inside quotes, dollar quotes and comments is
  // copied as it is; outside them a variable is replaced, a semicolon ends a
  // statement and a backslash starts a command that runs to the end of its
  // line.
  let statement = "";
  let i = 0;
  const copyUntil = (end) => {
    const stop = script.indexOf(end, i);
    const to = stop === -1 ? script.length : stop + end.length;
    statement += script.slice(i, to);
    i = to;
  };
  while (i < script.length) {
    const ch = script[i];
    const next = script[i + 1];
    if (ch === "-" && next === "-") {
      copyUntil("\n");
    } else if (ch === "/" && next === "*") {
      let depth = 0;
      const from = i;
      do {
        if (script.startsWith("/*", i)) { depth += 1; i += 2; }
        else if (script.startsWith("*/", i)) { depth -= 1; i += 2; }
        else i += 1;
      } while (depth > 0 && i < script.length);
      statement += script.slice(from, i);
    } else if (ch === "'" || ch === '"') {
      const from = i;
      i += 1;
      while (i < script.length) {
        if (script[i] === ch && script[i + 1] === ch) i += 2;
        else if (script[i] === ch) { i += 1; break; }
        else i += 1;
      }
      statement += script.slice(from, i);
    } else if (ch === "$" && /^\$[A-Za-z_]*\$/.test(script.slice(i, i + 64))) {
      const tag = /^\$[A-Za-z_]*\$/.exec(script.slice(i, i + 64))[0];
      statement += tag;
      i += tag.length;
      copyUntil(tag);
    } else if (ch === "\\") {
      const end = script.indexOf("\n", i);
      const line = script.slice(i, end === -1 ? script.length : end);
      i = end === -1 ? script.length : end + 1;
      const pending = statement;
      // \gset and \gexec take the statement written before them; every
      // other command leaves it to be finished after it.
      if (/^\\g(set|exec)\b/.test(line)) statement = "";
      await command(line, pending);
    } else if (ch === ";") {
      const text = statement;
      statement = "";
      i += 1;
      if (active() && text.replace(/--[^\n]*/g, "").trim()) await run(`${text};`);
    } else if (ch === ":" && script[i - 1] !== ":") {
      const found = active() ? variableAt(script, i) : null;
      if (found) {
        statement += found.text;
        i += found.length;
      } else {
        statement += ch;
        i += 1;
      }
    } else {
      statement += ch;
      i += 1;
    }
  }
  if (conditions.length > 0) throw new Error("\\if without \\endif");
  if (active() && statement.replace(/--[^\n]*/g, "").trim()) await run(statement);
  return Object.fromEntries(variables);
}

module.exports = { runPsqlScript, parseArguments, parseBoolean };
