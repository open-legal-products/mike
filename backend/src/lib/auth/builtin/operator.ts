import { randomUUID } from "node:crypto";
import type { SqlClient } from "../../db/postgres";

/**
 * What the operator does to an account by its address (npm run auth:admin), on
 * the connection of the database's owner. No login of the running backend may do
 * all of this. The triggers of backend/scripts/builtin-auth.sql see to the rest: a
 * new password ends the account's sessions, and a new address its links.
 */
export type ListedAccount = { id: string; email: string; confirmed: boolean; pending: boolean; authenticators: number };

// An ES module, and this backend is compiled to CommonJS.
export const hashPassword = async (password: string) => (await import("better-auth/crypto")).hashPassword(password);

async function inTransaction<T>(owner: SqlClient, work: () => Promise<T>): Promise<T> {
  await owner.query("begin");
  try {
    const done = await work();
    await owner.query("commit");
    return done;
  } catch (error) {
    await owner.query("rollback").catch(() => {});
    throw error;
  }
}

/** Every one of these resolves with the account's id, or null when there is none. */
const changed = async (owner: SqlClient, text: string, values: unknown[]): Promise<string | null> =>
  (await owner.query<{ id: string }>(text, values)).rows[0]?.id ?? null;

const PUT_PASSWORD = `insert into auth.accounts (user_id, account_id, provider_id, password) values ($1::uuid, $1::uuid::text, 'credential', $2)
  on conflict (provider_id, account_id) do update set password = excluded.password, updated_at = now()`;

export async function createAccount(
  owner: SqlClient, account: { email: string; password: string; confirmed: boolean; name?: string; metadata?: object },
): Promise<string> {
  const hash = await hashPassword(account.password);
  return inTransaction(owner, async () => {
    const id = randomUUID();
    await owner.query("select public.builtin_auth_release_address($1)", [account.email]);
    await owner.query(
      "insert into auth.users (id, email, name, email_verified, raw_user_meta_data) values ($1, lower(btrim($2)), $3, $4, $5)",
      [id, account.email, account.name ?? "", account.confirmed, account.metadata ?? {}]);
    await owner.query(PUT_PASSWORD, [id, hash]);
    return id;
  });
}

export async function setPassword(owner: SqlClient, email: string, password: string): Promise<string | null> {
  const hash = await hashPassword(password);
  return inTransaction(owner, async () => {
    // Given a password by somebody other than its mailbox's reader, it is no sign-up any more.
    const id = await changed(owner, "update auth.users set pending_sign_up = false, updated_at = now() where email = lower($1) returning id", [email]);
    if (id) await owner.query(PUT_PASSWORD, [id, hash]);
    return id;
  });
}

export const setConfirmed = (owner: SqlClient, email: string, confirmed: boolean) => changed(
  owner,
  "update auth.users set email_verified = $2, pending_sign_up = pending_sign_up and not $2, updated_at = now() where email = lower($1) returning id",
  [email, confirmed]);

export const setEmail = (owner: SqlClient, email: string, next: string, confirmed: boolean) => inTransaction(owner, async () => {
  if (next.toLowerCase() !== email.toLowerCase()) await owner.query("select public.builtin_auth_release_address($1)", [next]);
  return changed(
    owner,
    `update auth.users set email = lower($2), email_verified = $3, pending_sign_up = pending_sign_up and not $3, updated_at = now()
     where email = lower($1) returning id`,
    [email, next, confirmed]);
});

export const signOut = (owner: SqlClient, email: string) => changed(
  owner,
  `with account as (select id from auth.users where email = lower($1)),
     ended as (delete from auth.sessions where user_id in (select id from account))
   select id from account`,
  [email]);

export const resetMfa = (owner: SqlClient, email: string) => inTransaction(owner, async () => {
  await owner.query("delete from auth.two_factors where user_id in (select id from auth.users where email = lower($1))", [email]);
  return signOut(owner, email);
});

export const listAccounts = async (owner: SqlClient): Promise<ListedAccount[]> => (await owner.query<ListedAccount>(
  `select u.id, u.email, u.email_verified as confirmed, u.pending_sign_up as pending,
     (select count(*)::int from auth.two_factors f where f.user_id = u.id and f.verified) as authenticators
   from auth.users u order by u.created_at desc, u.id`)).rows;

/** A company's own login (SAML), and the domains whose people it signs in. */
export type CompanyLogin = { id: string; domains: string[] };

/** What is wrong with what the company's administrator gave, in the operator's words. */
export class MetadataProblem extends Error {}

/**
 * Take a company's word for who has an address at its domains. Its name is made
 * from the first of them, and giving that again replaces it: for a new
 * certificate, say. `base` is where browsers reach Mike's sign-in; the
 * company's side is set up with the two addresses under it.
 */
export async function putCompanyLogin(
  owner: SqlClient, { domains, metadata, emailAttribute, base }: { domains: string[]; metadata: string; emailAttribute?: string; base: string },
): Promise<{ id: string; entityId: string; acsUrl: string }> {
  const id = domains[0].replace(/\./g, "-");
  const entityId = `${base}/sso/saml2/sp/metadata?providerId=${id}`;
  const acsUrl = `${base}/sso/saml2/sp/acs/${id}`;
  if (!/<(?:\w+:)?X509Certificate[\s>]/.test(metadata)) throw new MetadataProblem("The metadata has no signing certificate");
  if (!/bindings:HTTP-Redirect/.test(metadata) || !/<(?:\w+:)?SingleSignOnService[\s>]/.test(metadata)) {
    throw new MetadataProblem("The metadata has no sign-in address that takes a redirect (SingleSignOnService, HTTP-Redirect)");
  }
  const config = {
    issuer: entityId,
    entryPoint: "",
    cert: "",
    callbackUrl: "",
    // Mike does not sign its requests. The library would not send one to a login
    // that prefers them signed, as Keycloak always says it does. Whether it
    // takes this one is for the login to say.
    idpMetadata: { metadata: metadata.replace(/\bWantAuthnRequestsSigned\s*=\s*(["'])(?:true|1)\1/g, 'WantAuthnRequestsSigned="false"') },
    spMetadata: {},
    // Without this an answer that nobody signed would do.
    wantAssertionsSigned: true,
    identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
    ...(emailAttribute && { mapping: { email: emailAttribute } }),
  };
  try {
    const { deriveSAMLIdentityProviderEntityID } = await import("@better-auth/sso");
    if (!deriveSAMLIdentityProviderEntityID(config as unknown as Parameters<typeof deriveSAMLIdentityProviderEntityID>[0])) throw new Error("no entity ID");
  } catch {
    throw new MetadataProblem("This is not the metadata of a SAML identity provider");
  }
  return inTransaction(owner, async () => {
    await owner.query("lock table auth.sso_providers in share row exclusive mode");
    const others = (await listCompanyLogins(owner)).filter((other) => other.domains[0] !== domains[0]);
    const taken = others.find((other) => other.domains.some((domain) => domains.includes(domain)));
    if (taken) throw new MetadataProblem(`${taken.id} already signs people in at one of these domains`);
    // east.firm.example and east-firm.example make the same name.
    const namesake = others.find((other) => other.id === id);
    if (namesake) throw new MetadataProblem(`The company login for ${namesake.domains[0]} has the name ${id} already. Put another of this company's domains first`);
    await owner.query(
      `insert into auth.sso_providers (provider_id, issuer, domain, saml_config) values ($1, $2, $3, $4)
       on conflict (provider_id) do update set issuer = excluded.issuer, domain = excluded.domain, saml_config = excluded.saml_config, updated_at = now()`,
      [id, entityId, domains.join(","), JSON.stringify(config)]);
    return { id, entityId, acsUrl };
  });
}

export const listCompanyLogins = async (owner: SqlClient): Promise<CompanyLogin[]> =>
  (await owner.query<{ id: string; domain: string }>("select provider_id as id, domain from auth.sso_providers order by provider_id")).rows
    .map(({ id, domain }) => ({ id, domains: domain.split(",") }));

/** Its accounts stay, and its people can no longer log in that way. Their sessions end. How many people that is, or null when there is no such login. */
export const removeCompanyLogin = (owner: SqlClient, id: string): Promise<number | null> => inTransaction(owner, async () => {
  if (!(await changed(owner, "delete from auth.sso_providers where provider_id = $1 returning id", [id]))) return null;
  await owner.query("delete from auth.sessions where user_id in (select user_id from auth.accounts where provider_id = $1)", [id]);
  return (await owner.query<{ id: string }>("delete from auth.accounts where provider_id = $1 returning id", [id])).rows.length;
});
