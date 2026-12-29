// Manage the accounts of a deployment that uses the built-in sign-in
// (AUTH_DRIVER=builtin; docs/plain-postgres.md, "Accounts"):
//
//   DATABASE_URL=postgres://owner@host/db npm run auth:admin -- <command>
//
// It connects as the database's owner. The backend's own logins cannot do any of
// this (scripts/builtin-auth.sql). A password is asked for, or read from stdin
// when that is not a terminal; it is never an argument, which other users of
// the machine could see. Not Sentry-instrumented: everything it has to say is
// for the person running it.
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { Writable } from "node:stream";
import * as operator from "../lib/auth/builtin/operator";
import { openPostgresDb, type SqlClient } from "../lib/db/postgres";
import { providerBaseUrl } from "../lib/runtimeConfig";
import { ssoDomainSchema } from "../lib/ssoConfig";
import { emailSchema, passwordSchema } from "../modules/auth/auth.service";

const USAGE = `usage: npm run auth:admin -- <command>

  create EMAIL --confirmed|--unconfirmed [--name NAME]
                          Create an account. Asks for its password.
  list [--unconfirmed]    Show every account, or those whose address nobody has
                          confirmed.
  confirm EMAIL           Record that EMAIL is known to belong to the account.
  unconfirm EMAIL         Take that back. What was shared with EMAIL closes, for
                          every request from then on; it says what that leaves.
  set-password EMAIL      Asks for the new password. Ends the account's sessions.
  set-email EMAIL NEW_EMAIL --confirmed|--unconfirmed
                          A confirmed address is only replaced by a confirmed one.
  reset-mfa EMAIL         Remove its authenticator. Ends its sessions.
  sign-out EMAIL          End its sessions.

  sso-add DOMAIN[,DOMAIN...] --metadata FILE|URL|- [--email-attribute NAME]
                          Let a company's own login (SAML) sign in the people at
                          these domains, by its metadata, from a file, an https
                          address or stdin. Prints what its administrator needs.
                          The same first domain again replaces it.
  sso-list                Show every company login.
  sso-remove NAME         Take one away. Ends its people's sessions.

Confirm an address only when you know the person reads its mail: projects and
invitations shared with a confirmed address open for that account. With mail,
an account you left unconfirmed cannot log in, and no link confirms it: whoever
reads mail at the address may not be who uses the account.

A company login is believed about everybody at its domains: whoever runs it can
sign in to any confirmed account there. It also needs SSO_ENABLED=true.

DATABASE_URL must connect as the role that owns the schema. sso-add also needs
API_PUBLIC_URL, as the backend has it.`;

/**
 * Background work carries the address it was asked for with, and nothing here
 * could call back what has been made with it already.
 */
const UNCONFIRM_LEAVES = `
What was shared with the address is closed to the account from its next request.
This does not undo what it had already asked for: an export, playbook review or
import that is waiting or running still opens what is shared with the address, as
it is by then, and a finished export can be downloaded for 24 hours. The account
also stays in the organizations it has joined, and signed in. To end its sessions:
sign-out EMAIL.
Where Mike sends mail, nobody can log in to the account again or reset its
password until you confirm it, or until somebody who is still signed in, and knows
the password, moves it to another address and confirms that.`;

/** What the operator got wrong. Its message is all there is to print. */
class UsageError extends Error {}

function read<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown, problem: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UsageError(problem);
  return parsed.data;
}

/** Metadata is a page or two of XML. */
const METADATA_LIMIT = 100_000;
async function readMetadata(from: string | undefined): Promise<string> {
  if (!from) throw new UsageError("Say where the company login's metadata is: --metadata FILE, an https address, or - for stdin");
  let metadata: string;
  if (from === "-") metadata = await text(process.stdin);
  else if (/^https?:/i.test(from)) {
    // What is read here says whom to believe, so nobody on the way may change it.
    if (!/^https:/i.test(from)) throw new UsageError("The metadata's address must begin with https");
    const response = await fetch(from, { signal: AbortSignal.timeout(15_000), redirect: "error" }).catch(() => null);
    if (!response?.ok) throw new UsageError(`Could not read ${from}${response ? ` (${response.status})` : ""}`);
    metadata = await response.text();
  } else metadata = await readFile(from, "utf8").catch(() => { throw new UsageError(`Could not read ${from}`); });
  if (metadata.length > METADATA_LIMIT) throw new UsageError("That is too long to be metadata");
  return metadata.trim();
}

async function companyLogins(owner: SqlClient, command: string, given: string | undefined, values: { metadata?: string; "email-attribute"?: string }) {
  if (command === "sso-list") {
    for (const { id, domains } of await operator.listCompanyLogins(owner)) console.log(`${id}\t${domains.join(", ")}`);
    return;
  }
  if (!given) throw new UsageError(USAGE);
  if (command === "sso-remove") {
    const people = await operator.removeCompanyLogin(owner, given);
    if (people === null) throw new UsageError(`There is no company login ${given}`);
    return console.log(`${given} is gone. ${people} accounts signed in with it. They are kept, and have no sessions. One without a password can get one: set-password EMAIL`);
  }
  if (!process.env.API_PUBLIC_URL?.trim()) throw new UsageError("API_PUBLIC_URL is required: where browsers reach the API, as the backend has it");
  const domains = given.split(",").map((domain) => read(ssoDomainSchema, domain, `${domain} is not a domain`));
  const { id, entityId, acsUrl } = await operator.putCompanyLogin(owner, {
    domains, metadata: await readMetadata(values.metadata), emailAttribute: values["email-attribute"], base: providerBaseUrl(),
  });
  console.log(`${id} signs in people at ${domains.join(", ")}.

For the company's administrator:
  Entity ID (audience):           ${entityId}
  Assertion consumer (ACS) URL:   ${acsUrl}
  Name ID:                        the person's email address
  The assertion itself must be signed, with SHA-256 or better. No encryption.`);
}

const address = (value: string | undefined) => read(emailSchema, value, `${value ?? "The email"} is not an email address`);

function confirmation(flags: { confirmed?: boolean; unconfirmed?: boolean }): boolean {
  if (flags.confirmed === flags.unconfirmed) throw new UsageError("Say --confirmed or --unconfirmed");
  return flags.confirmed === true;
}

async function askPassword(): Promise<string> {
  let password: string;
  if (process.stdin.isTTY) {
    // A terminal echoes through readline's output, which here goes nowhere.
    const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
    const prompt = createInterface({ input: process.stdin, output: silent, terminal: true });
    const ask = async (question: string) => {
      process.stderr.write(question);
      const answer = await prompt.question("");
      process.stderr.write("\n");
      return answer;
    };
    password = await ask("Password: ");
    const again = await ask("Again: ");
    prompt.close();
    if (password !== again) throw new UsageError("The two passwords differ");
  } else {
    password = (await text(process.stdin)).replace(/\r?\n$/, "");
  }
  return read(passwordSchema, { password }, "A password needs at least 10 characters and at most 72 UTF-8 bytes").password;
}

/** What the database refused, in the operator's words. */
function refusal(error: unknown): unknown {
  if (error instanceof operator.MetadataProblem) return new UsageError(error.message);
  switch ((error as { code?: string }).code) {
    case "23505": return new UsageError("An account with this email already exists");
    case "42P01": case "3F000": case "42883": return new UsageError("This database was not prepared with backend/scripts/builtin-auth.sql");
    case "42501": return new UsageError("DATABASE_URL must connect as the role that owns the schema");
    case "55000": return new UsageError(
      "This account's address is confirmed, and what is shared with it moves to the new one. Nothing was changed: make sure the person reads mail at the new address, then say --confirmed");
    case "55006": return new UsageError("This account has asked to be deleted. Its address stays as it is until it is gone");
    default: return error;
  }
}

async function changed(email: string, change: Promise<string | null>, done: string) {
  if (!(await change)) throw new UsageError(`There is no account ${email}`);
  console.log(`${email} ${done}`);
}

const standing = ({ confirmed, pending }: operator.ListedAccount) => (confirmed ? "confirmed" : pending ? "signing up" : "unconfirmed");

async function run(owner: SqlClient, args: string[]) {
  const { values, positionals: [command, given, givenNext, ...rest] } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      confirmed: { type: "boolean" }, unconfirmed: { type: "boolean" }, name: { type: "string" },
      metadata: { type: "string" }, "email-attribute": { type: "string" },
    },
  });
  if (command?.startsWith("sso-")) {
    if (givenNext || !["sso-add", "sso-list", "sso-remove"].includes(command)) throw new UsageError(USAGE);
    return companyLogins(owner, command, given, values);
  }
  if (rest.length > 0 || (givenNext && command !== "set-email") || (given && command === "list")) throw new UsageError(USAGE);
  if (command === "list") {
    if (values.confirmed) throw new UsageError(USAGE);
    for (const account of await operator.listAccounts(owner)) {
      if (values.unconfirmed && standing(account) !== "unconfirmed") continue;
      console.log([account.id, account.email, standing(account), `${account.authenticators} authenticators`].join("\t"));
    }
    return;
  }
  if (!["create", "confirm", "unconfirm", "set-password", "set-email", "reset-mfa", "sign-out"].includes(command ?? "")) throw new UsageError(USAGE);
  const email = address(given);
  switch (command) {
    case "create": {
      const confirmed = confirmation(values);
      const id = await operator.createAccount(owner, { email, confirmed, name: values.name, password: await askPassword() });
      return console.log(`${email} created, ${confirmed ? "confirmed" : "unconfirmed"}\t${id}`);
    }
    case "confirm":
      return changed(email, operator.setConfirmed(owner, email, true), "is now confirmed");
    case "unconfirm":
      await changed(email, operator.setConfirmed(owner, email, false), "is now unconfirmed");
      return console.log(UNCONFIRM_LEAVES);
    case "set-password":
      return changed(email, operator.setPassword(owner, email, await askPassword()), "has a new password and no sessions");
    case "set-email": {
      const next = address(givenNext);
      return changed(email, operator.setEmail(owner, email, next, confirmation(values)), `is now ${next}`);
    }
    case "reset-mfa":
      return changed(email, operator.resetMfa(owner, email), "has no authenticators and no sessions");
    case "sign-out":
      return changed(email, operator.signOut(owner, email), "has no sessions");
  }
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new UsageError("DATABASE_URL is required: the database owner's connection");
  const { lend, close } = openPostgresDb({ connectionString, poolMax: 1 }, "unchecked");
  try {
    const owner = await lend();
    try {
      await run(owner, process.argv.slice(2)).catch((error) => {
        throw refusal(error);
      });
    } finally {
      owner.release();
    }
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  const parse = String((error as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS");
  if (error instanceof UsageError) console.error(error.message);
  else if (parse) console.error(`${(error as Error).message}\n\n${USAGE}`);
  // A driver's error may quote what it was sent; its code does not.
  else console.error(`auth:admin failed (${(error as { code?: string }).code ?? (error as Error).name})`);
  process.exitCode = 1;
});
