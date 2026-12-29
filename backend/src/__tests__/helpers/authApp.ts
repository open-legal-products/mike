import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "pg";
import { authDriver } from "../../lib/auth/driver";
import { stackAccounts, useStackForSignIn } from "./stack";

/**
 * The application itself, listening, on a running stack, for suites that check
 * how signing in behaves whichever driver does it (AUTH_DRIVER). What only the
 * drivers know, how a session is stored, is behind the helpers at the end.
 */
export type AuthApp = {
  url: string;
  sql: (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>;
  close: () => Promise<void>;
};

const ORIGIN = "http://localhost:3000";
const builtin = () => authDriver() === "builtin";

export async function startAuthApp(settings: Record<string, string> = {}): Promise<AuthApp> {
  useStackForSignIn();
  Object.assign(process.env, {
    FRONTEND_URL: ORIGIN,
    SENTRY_DISABLED: "true",
    // One address signs in here more often than any person would.
    RATE_LIMIT_GENERAL_MAX: "10000",
    RATE_LIMIT_AUTH_LOGIN_MAX: "1000",
    RATE_LIMIT_AUTH_FLOW_MAX: "1000",
    RATE_LIMIT_AUTH_MFA_MAX: "1000",
    RATE_LIMIT_AUTH_EMAIL_MAX: "1000",
    ...settings,
  });
  // Read when it loads, so only now.
  const { app } = await import("../../app.js");
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const owner = new Client({ connectionString: process.env.SUPABASE_TEST_DB_URL });
  await owner.connect();
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sql: async (text, values) => (await owner.query(text, values)).rows,
    close: async () => {
      await owner.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

type Answer = { status: number; body: any; headers: Headers };

/** A browser: it keeps the cookies it is given and sends its page's origin. */
export class Browser {
  constructor(private readonly url: string, readonly cookies = new Map<string, string>()) {}

  /** Another tab, or a thief: the same cookies, kept apart from now on. */
  copy = () => new Browser(this.url, new Map(this.cookies));

  async request(method: string, path: string, json?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const response = await fetch(this.url + path, {
      method,
      headers: {
        Origin: ORIGIN,
        ...(json === undefined ? {} : { "Content-Type": "application/json" }),
        ...(this.cookies.size ? { Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
        ...headers,
      },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (/max-age=0/i.test(line)) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
  }

  /** Follow a link, or send a form from another site's page, and stop at where it says to go next. */
  async visit(path: string, form?: Record<string, string>): Promise<{ status: number; location: string | null }> {
    const response = await fetch(this.url + path, {
      method: form ? "POST" : "GET", redirect: "manual", body: form && new URLSearchParams(form),
      headers: {
        ...(form ? { Origin: "https://idp.example.test" } : {}),
        ...(this.cookies.size ? { Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
      },
    });
    await response.arrayBuffer();
    return { status: response.status, location: response.headers.get("location") };
  }

  get = (path: string) => this.request("GET", path);
  post = (path: string, json: unknown = {}) => this.request("POST", path, json);
  patch = (path: string, json: unknown) => this.request("PATCH", path, json);
  delete = (path: string) => this.request("DELETE", path);

  /** From the machine the tests run on, or from another `network`, as the proxy in front of the API reports it. */
  signIn = (email: string, password: string, network?: string) =>
    this.request("POST", "/auth/login", { email, password }, network ? { "X-Forwarded-For": network } : {});
  /** Whether it holds a session at all, whatever that is worth. */
  hasSession = () => [...this.cookies.keys()].some((name) => name.startsWith("mike-session"));
  /** Whether the API still takes this browser for someone. */
  signedIn = async () => (await this.get("/auth/session")).status === 200;
}

export async function createAccount(email: string, password: string, confirmed = true): Promise<string> {
  const { data, error } = await stackAccounts().createUser({ email, password, email_confirm: confirmed });
  if (error || !data.user) throw error ?? new Error("No account was created");
  return data.user.id;
}

// --- What each driver keeps in the cookie and the database -------------------

/** GoTrue's session as @supabase/ssr stores it: base64 of its JSON, in as many cookies as it takes. */
function gotrueSession(cookies: Map<string, string>): { name: string; session: Record<string, unknown> } {
  const chunks = [...cookies].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }));
  const value = chunks.map(([, chunk]) => chunk).join("").replace(/^base64-/, "");
  return { name: chunks[0][0].replace(/\.\d+$/, ""), session: JSON.parse(Buffer.from(value, "base64url").toString("utf8")) };
}

/** The built-in driver's: the cookie that counts, of the latest login. */
export function builtinSession(browser: Browser): { name: string; login: number; token: string } {
  const [session] = [...browser.cookies]
    .flatMap(([name, token]) => {
      const login = /^mike-session-(\d+)$/.exec(name)?.[1];
      return login ? [{ name, login: Number(login), token }] : [];
    })
    .sort((a, b) => b.login - a.login);
  return session;
}

/** The access token in a browser's cookie, as an older Word add-in would send it. */
export function accessTokenOf(browser: Browser): string {
  if (builtin()) return builtinSession(browser).token;
  return gotrueSession(browser.cookies).session.access_token as string;
}

/** GoTrue only: leave the browser with an access token that is over, so that its next request refreshes. */
export function expireAccessToken(browser: Browser): void {
  const { name, session } = gotrueSession(browser.cookies);
  const past = Math.floor(Date.now() / 1000) - 60;
  const value = `base64-${Buffer.from(JSON.stringify({ ...session, expires_at: past })).toString("base64url")}`;
  browser.cookies.clear();
  const chunks = value.match(/.{1,3000}/g) ?? [];
  chunks.forEach((chunk, i) => browser.cookies.set(chunks.length === 1 ? name : `${name}.${i}`, chunk));
}

/** GoTrue only: make every used refresh token of an account look as though it was used an hour ago. */
export function ageRefreshTokens(app: AuthApp, userId: string) {
  return app.sql("update auth.refresh_tokens set updated_at = updated_at - interval '1 hour' where user_id = $1::text and revoked", [userId]);
}
