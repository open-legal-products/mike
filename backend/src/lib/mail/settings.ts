import { isIP } from "node:net";
import { sendsAuthMail } from "../auth/driver";
import { configurationError } from "../runtimeConfig";

/**
 * How the backend sends mail: only for the built-in sign-in, whose links it
 * mails itself (../auth/builtin/links.ts). Supabase Auth has its own SMTP
 * settings and none of this is read for it.
 *
 * Kept out of runtimeConfig.ts, which the worker loads: SMTP_PASSWORD is the
 * API's alone (../roleSecrets.ts), and so is this file.
 */
const TLS_MODES = {
  /** The connection must be upgraded before anything is said on it; a server that cannot is refused. */
  starttls: { port: 587, secure: false, requireTLS: true },
  /** TLS from the first byte. */
  implicit: { port: 465, secure: true },
  /** For a mail server on the same machine or private network. Never with a password. */
  none: { port: 25, secure: false, ignoreTLS: true },
} as const;
type TlsMode = keyof typeof TLS_MODES;

export type MailSettings = {
  smtp: { host: string; port: number; secure: boolean; requireTLS?: true; ignoreTLS?: true; auth?: { user: string; pass: string } };
  from: { name: string; address: string };
  /** Where mailed links open: configuration only, never what a request says its host is. */
  webUrl: string;
};

const HOST_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/;
const ADDRESS = /^[^\s<>@,;:"()[\]\\]+@[^\s<>@,;:"()[\]\\]+$/;

/** `address`, or `name <address>`. */
function sender(value: string): MailSettings["from"] | null {
  if (/[\r\n]/.test(value)) return null;
  const named = /^(?:"([^"\\]*)"|([^"<>]*?))\s*<([^<>]*)>$/.exec(value);
  const [name, address] = named ? [(named[1] ?? named[2]).trim(), named[3].trim()] : ["", value];
  return ADDRESS.test(address) ? { name: name || "Mike", address } : null;
}

function webUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** The settings, or everything that is wrong with them; `null` where the backend sends no mail and none was asked for. */
function read(env: NodeJS.ProcessEnv): { settings: MailSettings | null; errors: string[] } {
  const value = (name: string) => env[name]?.trim() ?? "";
  const [host, port, user, from] = [value("SMTP_HOST"), value("SMTP_PORT"), value("SMTP_USER"), value("SMTP_FROM")];
  const password = env.SMTP_PASSWORD?.trim() ? env.SMTP_PASSWORD : "";
  const tls = value("SMTP_TLS").toLowerCase() || "starttls";
  if (!host) {
    const given = ["SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "SMTP_TLS"].filter((name) => value(name));
    return { settings: null, errors: given.length ? [`SMTP_HOST is required when ${given.join(" or ")} is set; leave all of them out for a deployment that sends no mail`] : [] };
  }

  const errors: string[] = [];
  if (!HOST_NAME.test(host) && !isIP(host)) errors.push("SMTP_HOST must be a host name or an address, without a scheme or a port");
  if (port && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) errors.push("SMTP_PORT must be a port number");
  if (!Object.hasOwn(TLS_MODES, tls)) errors.push('SMTP_TLS must be "starttls" (the default), "implicit" or "none"');
  if (user && !password) errors.push("SMTP_PASSWORD is required when SMTP_USER is set");
  if (password && !user) errors.push("SMTP_USER is required when SMTP_PASSWORD is set");
  if (tls === "none" && (user || password)) {
    errors.push("SMTP_TLS must not be none when SMTP_USER is set: the password would cross the network in the clear");
  }
  const parsedFrom = sender(from);
  if (!from) errors.push("SMTP_FROM is required when SMTP_HOST is set: the address Mike's mail comes from");
  else if (!parsedFrom) errors.push('SMTP_FROM must be an address, or a name and an address such as "Mike <mike@example.com>"');
  const web = webUrl(value("FRONTEND_URL"));
  if (!value("FRONTEND_URL")) errors.push("FRONTEND_URL is required when SMTP_HOST is set: mailed links open there");
  else if (!web) errors.push("FRONTEND_URL must be an absolute URL");
  if (errors.length > 0 || !parsedFrom || !web) return { settings: null, errors };

  const { port: usualPort, ...security } = TLS_MODES[tls as TlsMode];
  return {
    settings: {
      smtp: { host, port: port ? Number(port) : usualPort, ...security, ...(user ? { auth: { user, pass: password } } : {}) },
      from: parsedFrom,
      webUrl: web,
    },
    errors,
  };
}

/** Boot check. Half a setting would leave people waiting for mail that never comes, so it is refused by name. */
export function validateMailConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  // Whatever SMTP_* means to something else on this machine is not ours to judge.
  if (env.AUTH_DRIVER?.trim().toLowerCase() !== "builtin") return;
  const { errors } = read(env);
  if (errors.length > 0) throw configurationError("The mail configuration is invalid", errors);
}

export function mailSettings(env: NodeJS.ProcessEnv = process.env): MailSettings {
  const { settings, errors } = read(env);
  if (!sendsAuthMail(env) || !settings) {
    throw configurationError("This deployment cannot send mail", errors.length ? errors : ["SMTP_HOST is required"]);
  }
  return settings;
}
