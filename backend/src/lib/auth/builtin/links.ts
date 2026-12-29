import { randomBytes } from "node:crypto";
import { AppError } from "../../appError";
import { logEvent } from "../../log";
import { sendMail, type Message } from "../../mail/mailer";
import { mailSettings } from "../../mail/settings";
import { reportError } from "../../observability/sentry";
import { library, releaseAddress, RESET_SECONDS } from "./betterAuth";
import { result } from "./errors";
import * as messages from "./messages";
import { onlyCompanyLogin } from "./users";

/**
 * The links the built-in sign-in mails, where the operator gave it a mail
 * server (sendsAuthMail). A link carries 256 random bits. Better Auth keeps an
 * HMAC of them, for whom and until when, and takes each once.
 *
 * How often one may be asked for is limited in app.ts, as with Supabase Auth.
 */
type LinkPurpose = "sign_up" | "reset" | "email_change";

export const LINK_SECONDS: Record<LinkPurpose, number> = {
  sign_up: 24 * 60 * 60,
  reset: RESET_SECONDS,
  email_change: 60 * 60,
};

/** The pages of the web app they open. */
const PAGES: Record<LinkPurpose, string> = {
  sign_up: "/signup/password",
  reset: "/reset-password",
  email_change: "/auth/confirm-email",
};

const page = (path: string) => `${mailSettings().webUrl}${path}`;

/**
 * What a link is for. A sign-up's is Better Auth's own for a password reset:
 * both prove the mailbox, and whoever opens it chooses the password.
 */
const identifier = {
  password: (token: string) => `reset-password:${token}`,
  email: (token: string) => `email-change:${token}`,
};
/** Whom a link is for: the account, and for a change of address that address. The database deletes an account's links by how this begins. */
const emailChange = (userId: string, email: string) => `${userId}:${email}`;

/**
 * Record a link. The token is in the fragment, which browsers send to nobody: it
 * is in no server's log and no Referer. Opening the page uses nothing up, so
 * neither does a scanner that opens every link in a message: the page posts
 * the token when the person there has answered it.
 */
async function newLink(purpose: LinkPurpose, value: string) {
  const { internalAdapter } = await library();
  const token = randomBytes(32).toString("base64url");
  const seconds = LINK_SECONDS[purpose];
  const recorded = await internalAdapter.createVerificationValue({
    identifier: purpose === "email_change" ? identifier.email(token) : identifier.password(token),
    value,
    expiresAt: new Date(Date.now() + seconds * 1000),
  });
  if (!recorded) throw new Error("Better Auth did not record the link");
  return { id: recorded.id, value, url: `${page(PAGES[purpose])}#token=${token}`, seconds };
}

/** The account a link to choose a password is for, if it is good. */
export async function passwordLinkFor(token: string): Promise<string | null> {
  const link = await (await library()).internalAdapter.findVerificationValue(identifier.password(token));
  return link && link.expiresAt > new Date() ? link.value : null;
}

/** Use up the link of a change of address, if it is this account's. The address, or null. */
export async function useEmailLink(token: string, userId: string): Promise<string | null> {
  const { internalAdapter } = await library();
  const mine = (link: { value: string; expiresAt: Date } | null) =>
    link && link.expiresAt > new Date() && link.value.startsWith(emailChange(userId, ""));
  // Looked at first: in another account's session it is not used up.
  if (!mine(await internalAdapter.findVerificationValue(identifier.email(token)))) return null;
  const link = await internalAdapter.consumeVerificationValue(identifier.email(token));
  return link && mine(link) ? link.value.slice(emailChange(userId, "").length) : null;
}

const underway = new Set<Promise<void>>();

/**
 * Do this once the request has its answer. What it does depends on whether the
 * address has an account, and so would how long it took. Nobody is left to tell
 * of a failure but the operator.
 */
function afterAnswering(work: () => Promise<void>): void {
  const done = new Promise<void>((resolve) => setImmediate(resolve))
    .then(work)
    .catch((error: unknown) => {
      reportError(new AppError("auth.mail_failed", "a message of the sign-in was not sent", { cause: error }), {
        level: "warning",
        tags: { component: "mail" },
      });
      // Not the error: a mail server's answer often names the address.
      const { code, responseCode, status } = (error ?? {}) as { code?: string; responseCode?: number; status?: number };
      logEvent("warn", "auth", "a message was not sent", { code, server_answered: responseCode, status });
    })
    .finally(() => underway.delete(done));
  underway.add(done);
}

/** Resolves once every message asked for so far has been sent or has failed. */
export async function outstandingMail(): Promise<void> {
  while (underway.size > 0) await Promise.all(underway);
}

/**
 * How long shutdown waits for that. It has fifteen seconds in all (createShutdown),
 * of which the workers may take ten after this, and the database is closed last. A
 * mail server that stopped answering would use them up (lib/mail/mailer.ts).
 */
const SHUTDOWN_MS = 3_000;

/** Resolves once that mail is on its way, or cannot be waited for any longer. */
export async function finishMail(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<true>((resolve) => (timer = setTimeout(resolve, SHUTDOWN_MS, true)));
  if (await Promise.race([outstandingMail(), late])) {
    logEvent("warn", "auth", "stopped while the mail server had yet to take some messages", { messages: underway.size });
  }
  clearTimeout(timer);
}

/**
 * Mail a link, and only then end the ones before it: a mail server that refuses
 * the last message somebody may ask for would otherwise leave them with none that works.
 */
async function sendLink(to: string, message: Message, link: Awaited<ReturnType<typeof newLink>>): Promise<void> {
  await sendMail(to, message);
  const { kysely } = await library();
  await kysely.deleteFrom("verifications").where("value", "=", link.value).where("id", "!=", link.id)
    .where("created_at", "<=", kysely.selectFrom("verifications").select("created_at").where("id", "=", link.id)).execute();
}

const accountOf = async (email: string) => {
  const { kysely } = await library();
  return kysely.selectFrom("users").select(["id", "email", "email_verified", "pending_sign_up"]).where("email", "=", email.toLowerCase()).executeTakeFirst();
};

/** Whether its company's login is the only way in, which a password would get around. */
async function companySignsIn(userId: string): Promise<boolean> {
  const { kysely } = await library();
  const ways = await kysely.selectFrom("accounts").select("provider_id").where("user_id", "=", userId).execute();
  return onlyCompanyLogin(ways.map(({ provider_id }) => provider_id));
}

/** Make the unconfirmed account of a sign-up. Two at once make one. */
async function signUpAccount(email: string) {
  const { adapter } = await library();
  try {
    // Not by Better Auth's createUser: it asks validateUserInfo, which it can
    // do only for one of its endpoints.
    await adapter.create({ model: "user", data: { email: email.toLowerCase(), name: "", emailVerified: false, pendingSignUp: true } });
  } catch (error) {
    if (!(await accountOf(email))) throw error;
  }
  return accountOf(email);
}

export function mailSignUp(email: string): void {
  afterAnswering(async () => {
    const account = (await accountOf(email)) ?? (await signUpAccount(email));
    if (!account) return;
    if (account.pending_sign_up) {
      const link = await newLink("sign_up", account.id);
      await sendLink(account.email, messages.confirmSignUp(link.url, link.seconds), link);
    } else if (account.email_verified) {
      await sendMail(account.email, messages.alreadyRegistered(page("/login"), page("/forgot-password")));
    } else await sendMail(account.email, messages.awaitingOperator());
  });
}

export function mailReset(email: string): void {
  afterAnswering(async () => {
    const account = await accountOf(email);
    if (!account) return;
    if (!account.email_verified && !account.pending_sign_up) return sendMail(account.email, messages.awaitingOperator());
    if (await companySignsIn(account.id)) return sendMail(account.email, messages.companyLogin(page("/login/sso")));
    const link = await newLink("reset", account.id);
    await sendLink(account.email, messages.resetPassword(link.url, link.seconds), link);
  });
}

/** Record the change and mail both addresses: the new one a link, and the one the account has a warning. */
export async function requestEmailChange(user: { id: string; email: string; confirmed: boolean }, next: string): Promise<void> {
  const { internalAdapter, kysely } = await library();
  // The last one asked for is the one that counts, so the links to others end now.
  await kysely.deleteFrom("verifications").where("value", "like", `${emailChange(user.id, "")}%`)
    .where("value", "!=", emailChange(user.id, next)).execute();
  await internalAdapter.updateUser(user.id, { pendingEmail: next });
  // Whether another account has it is for that mailbox to hear, not for the caller.
  const holder = await accountOf(next);
  const link = holder && !holder.pending_sign_up ? null : await newLink("email_change", emailChange(user.id, next));
  afterAnswering(() => link ? sendLink(next, messages.confirmNewAddress(link.url, link.seconds), link) : sendMail(next, messages.addressTaken()));
  // An address nobody has confirmed may be a stranger's.
  if (user.confirmed) afterAnswering(() => sendMail(user.email, messages.addressChangeRequested(next)));
}

/** Give the account the address it has proved. */
export async function changeAddress(userId: string, email: string): Promise<void> {
  await result(releaseAddress(email));
  await (await library()).internalAdapter.updateUser(userId, { email, emailVerified: true, pendingEmail: null });
}

export function mailAddressChanged(previous: string, next: string): void {
  afterAnswering(() => sendMail(previous, messages.addressChanged(next)));
}

/** How many accounts wait for the operator to say whose their address is. */
export async function unconfirmedAccounts(): Promise<number> {
  const { kysely } = await library();
  const { waiting } = await kysely.selectFrom("users").select((q) => q.fn.countAll<string>().as("waiting"))
    .where("email_verified", "=", false).where("pending_sign_up", "=", false).executeTakeFirstOrThrow();
  return Number(waiting);
}
