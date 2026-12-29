import { createHmac, hkdfSync } from "node:crypto";
import type { BetterAuthOptions } from "better-auth" with { "resolution-mode": "import" };
import type { DBAdapter, Where } from "better-auth/adapters" with { "resolution-mode": "import" };
import type { Generated, Kysely } from "kysely" with { "resolution-mode": "import" };
import { defineLogin } from "../../db";
import { databasePoolMax } from "../../db/driver";
import { authDatabaseUrl, authSessionSecret, googleSignIn, providerBaseUrl, signUpClosed } from "../../runtimeConfig";
import { ssoConfiguration } from "../../ssoConfig";
import { sendsAuthMail } from "../driver";
import { libraryFailure } from "./errors";
import { onlyCompanyLogin } from "./users";

/**
 * Better Auth (https://better-auth.com), which keeps the built-in sign-in's
 * accounts, passwords, sessions, links and authenticators in the tables of
 * backend/scripts/builtin-auth.sql. None of its HTTP endpoints is served: Mike's
 * own routes call it in this process (./session.ts), and its rate limits, which
 * apply only to those endpoints, are the ones in app.ts and modules/auth.
 *
 * Only the API has the database login and the secret this uses, so the worker
 * may not load it (roleSecrets.contract.test.ts).
 */
const login = defineLogin(
  { variable: "MIKE_AUTH_DATABASE_URL", login: "mike_auth", data: false, signIn: ["builtin_auth_release_address"], accountRows: true },
  () => ({ connectionString: authDatabaseUrl(), poolMax: databasePoolMax() }),
);

/** Boot check that the login can do that, and nothing else. */
export const verifySignInLogin = () => login.verify();

/** A session unused for this long is over. Using it starts that again, once a day. */
const IDLE_SECONDS = 30 * 24 * 60 * 60;
/** How long the link of a password reset works. */
export const RESET_SECONDS = 60 * 60;

/**
 * What the database holds in place of a session token or a link: useless to
 * whoever reads it, and nothing that somebody who can write there could make
 * up, because the key is only the API's. Better Auth would store the token itself.
 */
const sealed = (what: "session" | "link", token: string) =>
  createHmac("sha256", authSessionSecret()).update(`mike-${what}-v2:${token}`).digest("base64url");

/** Encrypts authenticator secrets. From the key that protects stored API keys, so that a new AUTH_SESSION_SECRET costs nobody theirs. */
function librarySecret(): string {
  const secret = process.env.USER_API_KEYS_ENCRYPTION_SECRET?.trim();
  if (!secret) throw new Error("USER_API_KEYS_ENCRYPTION_SECRET must be set");
  return Buffer.from(hkdfSync("sha256", secret, "", "mike-better-auth-v1", 32)).toString("hex");
}

/** A session's token as the database has it. */
export const sealedToken = (token: string) => sealed("session", token);

type Query = { model: string; where?: Where[]; data?: Record<string, unknown> };
/** What would sign somebody in, by the model that has it. */
const SECRETS: Record<string, { field: string; seal: (value: string) => string } | undefined> = {
  session: { field: "token", seal: sealedToken },
  verification: { field: "identifier", seal: (value) => sealed("link", value) },
};

/**
 * The adapter, with those sealed on their way in, and given back as they were
 * asked for. Better Auth can hash a link itself (`verification.storeIdentifier`),
 * but then also takes one that is stored as it is.
 */
function sealing(adapter: DBAdapter): DBAdapter {
  const query = <T extends Query>(given: T): T => {
    const secret = SECRETS[given.model];
    if (!secret) return given;
    const { field } = secret;
    const seal = (value: unknown) => (typeof value === "string" ? secret.seal(value) : value);
    return {
      ...given,
      ...(given.where && {
        where: given.where.map((clause) => clause.field === field
          ? { ...clause, value: Array.isArray(clause.value) ? clause.value.map(seal) : seal(clause.value) } as Where
          : clause),
      }),
      ...(given.data && field in given.data && { data: { ...given.data, [field]: seal(given.data[field]) } }),
    };
  };
  const back = <R>(given: Query, row: R): R => {
    const field = SECRETS[given.model]?.field;
    const value = field && (given.data?.[field] ?? given.where?.find((clause) => clause.field === field)?.value);
    return row && typeof value === "string" ? { ...row, [field!]: value } : row;
  };
  return {
    ...adapter,
    create: async (given) => back(given, await adapter.create(query(given) as typeof given)),
    findOne: async (given) => back(given, await adapter.findOne(query(given))),
    findMany: (given) => adapter.findMany(query(given)),
    count: (given) => adapter.count(query(given)),
    update: async (given) => back(given, await adapter.update(query(given))),
    updateMany: (given) => adapter.updateMany(query(given)),
    delete: (given) => adapter.delete(query(given)),
    deleteMany: (given) => adapter.deleteMany(query(given)),
    consumeOne: async (given) => back(given, await adapter.consumeOne(query(given))),
    incrementOne: async (given) => back(given, await adapter.incrementOne(query(given))),
    transaction: (work) => adapter.transaction((inside) => work(sealing(inside as DBAdapter))),
  };
}

/**
 * Passwords are hashed two at a time. Each takes 32 MiB and one of libuv's four
 * threads, which file and DNS work share; a flood of sign-ins must not take them all.
 */
const AT_ONCE = 2;
let running = 0;
const waiting: (() => void)[] = [];
async function fewAtOnce<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  else running += 1;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

const TIMES = { createdAt: "created_at", updatedAt: "updated_at" };
const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

/**
 * Somebody has proved to read the mailbox at `email`. A sign-up there that
 * nobody had confirmed was nobody's, and is theirs now, as it would be had they
 * opened the link in it. That link is over.
 */
async function claimSignUp(adapter: Pick<DBAdapter, "update" | "deleteMany">, email: string): Promise<void> {
  const claimed = await adapter.update<{ id: string }>({
    model: "user",
    where: [{ field: "email", value: email.toLowerCase() }, { field: "pendingSignUp", value: true }],
    update: { emailVerified: true, pendingSignUp: false },
  });
  if (claimed) await adapter.deleteMany({ model: "verification", where: [{ field: "value", value: claimed.id }] });
}

async function open() {
  const google = googleSignIn();
  // Better Auth and Kysely are ES modules, and this backend is compiled to CommonJS.
  const [{ betterAuth }, { kyselyAdapter }, { bearer }, { twoFactor }, { sso }, { Kysely, PostgresDialect }, crypto] = await Promise.all([
    import("better-auth"), import("@better-auth/kysely-adapter"), import("better-auth/plugins/bearer"),
    import("better-auth/plugins/two-factor"), import("@better-auth/sso"), import("kysely"), import("better-auth/crypto"),
  ]);
  // The connections are closed with the rest of the database's (lib/db closeDb).
  const kysely: Kysely<AuthTables> = new Kysely<AuthTables>({
    dialect: new PostgresDialect({ pool: { connect: () => login.lend(), end: async () => {}, options: {} } }),
  }).withSchema("auth");
  const auth = betterAuth({
    appName: "Mike",
    // Where providers send browsers back to: modules/auth serves those addresses.
    baseURL: providerBaseUrl(),
    secret: librarySecret(),
    telemetry: { enabled: false },
    // What fails is thrown, and reported by whoever called. Its log lines can hold addresses.
    logger: { disabled: true },
    rateLimit: { enabled: false },
    database: (options: BetterAuthOptions) => sealing(kyselyAdapter(kysely, { type: "postgres", transaction: true })(options)),
    advanced: { database: { generateId: "uuid" } },
    user: {
      modelName: "users",
      fields: { ...TIMES, emailVerified: "email_verified" },
      additionalFields: {
        pendingSignUp: { type: "boolean", defaultValue: false, input: false, fieldName: "pending_sign_up" },
        pendingEmail: { type: "string", required: false, input: false, fieldName: "pending_email" },
      },
      // What is shared with an address opens for whoever has it confirmed.
      validateUserInfo: async ({ user, source }): Promise<{ error: string } | undefined> => {
        if (source.method !== "oauth") return undefined;
        if (!user.emailVerified) return { error: "provider_email_needs_verification" };
        // Better Auth would confirm the address again, and let in an account that
        // the operator has suspended (auth:admin unconfirm).
        if (source.action === "sign-in") {
          const account = await (await auth.$context).internalAdapter.findUserById(user.id as string);
          return account?.emailVerified ? undefined : { error: "account_not_confirmed" };
        }
        // Its company alone says who signs in to such an account (./session.ts).
        if (source.action === "link-account" && source.oauth?.providerId === "google") {
          const ways = await (await auth.$context).internalAdapter.findAccounts(user.id as string);
          if (onlyCompanyLogin(ways.map(({ providerId }) => providerId))) return { error: "user_sso_managed" };
        }
        return source.action === "create-user" && signUpClosed() ? { error: "signup_disabled" } : undefined;
      },
    },
    session: {
      modelName: "sessions",
      fields: { ...TIMES, userId: "user_id", expiresAt: "expires_at", ipAddress: "ip_address", userAgent: "user_agent" },
      additionalFields: {
        aal: { type: "string", defaultValue: "aal1", input: false },
        previousToken: { type: "string", required: false, input: false, returned: false, fieldName: "previous_token" },
      },
      expiresIn: IDLE_SECONDS,
    },
    account: {
      modelName: "accounts",
      fields: {
        ...TIMES, userId: "user_id", accountId: "account_id", providerId: "provider_id", accessToken: "access_token",
        refreshToken: "refresh_token", idToken: "id_token", accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
      },
      updateAccountOnSignIn: false,
      // The cookie for this would be on the address providers send browsers back
      // to, and a sign-in may begin on another. ./providers.ts has its own.
      skipStateCookieCheck: true,
      // An account that has confirmed the address is signed in to. One whose
      // address nobody confirmed may be a stranger's, and is not.
      accountLinking: { enabled: true, requireLocalEmailVerified: true, trustedProviders: [] },
    },
    socialProviders: google
      ? {
        google: {
          ...google,
          mapProfileToUser: async (profile) => {
            if (profile.email_verified) await claimSignUp((await auth.$context).adapter, profile.email);
            return { image: undefined };
          },
        },
      }
      : {},
    verification: {
      modelName: "verifications",
      fields: { ...TIMES, expiresAt: "expires_at" },
    },
    emailAndPassword: {
      enabled: true,
      // modules/auth has checked it already, by the rules GoTrue has as well.
      minPasswordLength: 10,
      password: {
        hash: (password) => fewAtOnce(() => crypto.hashPassword(password)),
        verify: (attempt) => fewAtOnce(() => crypto.verifyPassword(attempt)),
      },
      // Where there is mail, an address is confirmed before it signs in. Without,
      // only the operator could, and the account goes without what is shared with
      // its address until then.
      requireEmailVerification: sendsAuthMail(),
      resetPasswordTokenExpiresIn: RESET_SECONDS,
      // The link went to the mailbox, so it proves that as well. Only for a
      // sign-up: no link is mailed for anybody else's unconfirmed account.
      onPasswordReset: async ({ user }) => {
        if ((user as { pendingSignUp?: boolean }).pendingSignUp !== true) return;
        await (await auth.$context).internalAdapter.updateUser(user.id, { emailVerified: true, pendingSignUp: false });
      },
    },
    databaseHooks: {
      // Mike asks Google who somebody is and nothing more, so it keeps no key to their account there.
      account: { create: { before: async (row) => ({ data: { ...row, accessToken: null, refreshToken: null, idToken: null } }) } },
      user: {
        create: {
          before: async (user, context) => ({
            data: {
              ...user,
              // Without a name, a company login gives the address again.
              name: user.name?.includes("@") ? "" : user.name,
              // The operator named the domain the address is in as this company's (resolveUser).
              ...(context?.path?.startsWith("/sso/saml2/") ? { emailVerified: true } : {}),
            },
          }),
        },
        update: {
          // Better Auth would withhold the session until a code is given. Mike
          // signs in at aal1 and decides itself what that may do, which depends
          // on the account's settings (middleware/auth.ts).
          before: async (changes) => ({ data: { ...changes, twoFactorEnabled: false } }),
        },
      },
    },
    plugins: [
      bearer(),
      sso({
        schema: {
          ssoProvider: {
            modelName: "sso_providers",
            fields: {
              oidcConfig: "oidc_config", samlConfig: "saml_config", userId: "user_id", providerId: "provider_id",
              organizationId: "organization_id", domainVerified: "domain_verified",
            },
          },
        },
        // The operator's word is what verifies one: only the database's owner adds them.
        domainVerification: { enabled: true },
        saml: { enableInResponseToValidation: true, allowIdpInitiated: false, requireTimestamps: true },
        // A company speaks for the addresses at exactly its own domains, and of
        // those for the ones that are allowed: who logs in there need not be who asked.
        resolveUser: async ({ providerId, providerUser: { email } }, { database }) => {
          const provider = await database.findOne<{ domain: string }>({ model: "ssoProvider", where: [{ field: "providerId", value: providerId }] });
          const { enabled, allowedDomains } = ssoConfiguration();
          const domain = domainOf(email);
          const allowed = enabled && (!allowedDomains || allowedDomains.includes(domain));
          if (!allowed || !provider?.domain.split(",").includes(domain)) return { action: "reject", code: "sso_address_not_allowed" };
          await claimSignUp(database, email);
          return { action: "continue" };
        },
      }),
      twoFactor({
        issuer: "Mike",
        // Asked for in ./session.ts, of an account that has one.
        allowPasswordless: true,
        schema: {
          user: { fields: { twoFactorEnabled: "two_factor_enabled" } },
          twoFactor: {
            modelName: "two_factors",
            fields: {
              userId: "user_id", backupCodes: "backup_codes", failedVerificationCount: "failed_verification_count", lockedUntil: "locked_until",
            },
          },
        },
      }),
    ],
  });
  return { auth, kysely, ...(await auth.$context) };
}

/** What this driver reads and writes itself, beside Better Auth. */
export type AuthTables = {
  users: { id: string; email: string; email_verified: boolean; pending_sign_up: boolean; pending_email: string | null };
  sessions: { id: string; user_id: string; aal: string; previous_token: string | null; expires_at: Date };
  accounts: { id: string; user_id: string; provider_id: string; password: string | null; created_at: Date };
  verifications: { id: string; identifier: string; value: string; expires_at: Date; created_at: Date };
  two_factors: { id: string; user_id: string; verified: boolean; friendly_name: string; created_at: Date };
  sso_providers: { id: string; provider_id: string; domain: string };
  used_totp_codes: { two_factor_id: string; code: string; used_at: Generated<Date> };
};

let opened: ReturnType<typeof open> | null = null;
export const library = () => (opened ??= open().catch((error) => {
  opened = null;
  throw error;
}));

/** Run a step of Better Auth's, with what it refuses or cannot do told apart. */
export const ask = async <T>(work: (library: Awaited<ReturnType<typeof open>>) => Promise<T>): Promise<T> => {
  try {
    return await work(await library());
  } catch (error) {
    throw libraryFailure(error);
  }
};

/** Let whoever has an address have it: a sign-up there that nobody confirmed ends. */
export const releaseAddress = (email: string) => login.db().rpc("builtin_auth_release_address", { p_email: email });
