import { describe, expect, it } from "vitest";
import { sendsAuthMail } from "../../auth/driver";
import { mailSettings, validateMailConfiguration } from "../settings";

const BASE = { AUTH_DRIVER: "builtin", FRONTEND_URL: "https://mike.example.test/" };
const FULL = { ...BASE, SMTP_HOST: "smtp.example.test", SMTP_USER: "mike", SMTP_PASSWORD: "a secret of the operator's", SMTP_FROM: "mike@example.test" };
/** What startup says, or null when it goes on. */
function refusal(env: Record<string, string>): string | null {
  try {
    validateMailConfiguration(env);
    return null;
  } catch (error) {
    expect(error).toMatchObject({ code: "configuration_invalid" });
    const { message } = error as Error;
    if (env.SMTP_PASSWORD?.trim()) expect(message).not.toContain(env.SMTP_PASSWORD);
    return message;
  }
}

describe("the mail setting", () => {
  it("is off, or complete", () => {
    expect(refusal(BASE)).toBeNull();
    expect(sendsAuthMail(BASE)).toBe(false);
    // As Compose passes on what .env leaves out.
    const empty = { ...BASE, SMTP_HOST: "", SMTP_PORT: "", SMTP_USER: " ", SMTP_PASSWORD: "", SMTP_FROM: "", SMTP_TLS: "" };
    expect(refusal(empty)).toBeNull();
    expect(sendsAuthMail(empty)).toBe(false);
    expect(() => mailSettings(BASE)).toThrow(/cannot send mail/);

    expect(refusal(FULL)).toBeNull();
    expect(sendsAuthMail(FULL)).toBe(true);
    expect(mailSettings(FULL)).toEqual({
      smtp: { host: "smtp.example.test", port: 587, secure: false, requireTLS: true, auth: { user: "mike", pass: FULL.SMTP_PASSWORD } },
      from: { name: "Mike", address: "mike@example.test" },
      webUrl: "https://mike.example.test",
    });
  });

  it.each([
    ["starttls", { port: 587, secure: false, requireTLS: true }],
    ["IMPLICIT", { port: 465, secure: true }],
    ["none", { port: 25, secure: false, ignoreTLS: true }],
  ])("connects as SMTP_TLS=%s says", (SMTP_TLS, expected) => {
    const env = { ...BASE, SMTP_HOST: "127.0.0.1", SMTP_FROM: "mike@example.test", SMTP_TLS };
    expect(refusal(env)).toBeNull();
    expect(mailSettings(env).smtp).toEqual({ host: "127.0.0.1", ...expected });
    expect(mailSettings({ ...env, SMTP_PORT: "2525" }).smtp.port).toBe(2525);
  });

  // Every one of these is a setting somebody left half done.
  it.each<[string, Record<string, string>, RegExp]>([
    ["no host", { SMTP_HOST: "" }, /SMTP_HOST is required when SMTP_USER or SMTP_PASSWORD or SMTP_FROM is set/],
    ["only a sender", { SMTP_HOST: "", SMTP_USER: "", SMTP_PASSWORD: "" }, /SMTP_HOST is required when SMTP_FROM is set/],
    ["only a TLS mode", { SMTP_HOST: "", SMTP_USER: "", SMTP_PASSWORD: "", SMTP_FROM: "", SMTP_TLS: "none" }, /SMTP_HOST is required when SMTP_TLS is set/],
    ["no sender", { SMTP_FROM: "" }, /SMTP_FROM is required/],
    ["a user without a password", { SMTP_PASSWORD: "" }, /SMTP_PASSWORD is required when SMTP_USER is set/],
    ["a password without a user", { SMTP_USER: "" }, /SMTP_USER is required when SMTP_PASSWORD is set/],
    ["a password in the clear", { SMTP_TLS: "none" }, /SMTP_TLS must not be none when SMTP_USER is set/],
    ["another TLS mode", { SMTP_TLS: "toString" }, /SMTP_TLS must be/],
    ["a port that is none", { SMTP_PORT: "smtp" }, /SMTP_PORT must be a port number/],
    ["port 0", { SMTP_PORT: "0" }, /SMTP_PORT must be a port number/],
    ["port 65536", { SMTP_PORT: "65536" }, /SMTP_PORT must be a port number/],
    ["a URL for a host", { SMTP_HOST: "smtp://mail.example.test" }, /SMTP_HOST must be a host name/],
    ["a host with its port", { SMTP_HOST: "mail.example.test:587" }, /SMTP_HOST must be a host name/],
    ["a sender that is no address", { SMTP_FROM: "Mike" }, /SMTP_FROM must be an address/],
    ["two senders", { SMTP_FROM: "a@example.test, b@example.test" }, /SMTP_FROM must be an address/],
    ["a header in the sender", { SMTP_FROM: "Mike\r\nBcc: x@example.test <mike@example.test>" }, /SMTP_FROM must be an address/],
    ["nowhere for a link to open", { FRONTEND_URL: "" }, /FRONTEND_URL is required when SMTP_HOST is set/],
    ["a web app without a scheme", { FRONTEND_URL: "mike.example.test" }, /FRONTEND_URL must be an absolute URL/],
    ["a web app that is no page", { FRONTEND_URL: "javascript:alert(1)" }, /FRONTEND_URL must be an absolute URL/],
  ])("does not start with %s", (_what, changes, expected) => {
    expect(refusal({ ...FULL, ...changes })).toMatch(expected);
  });

  it("names everything that is wrong at once", () => {
    const message = refusal({ ...FULL, SMTP_PASSWORD: "", SMTP_PORT: "x", SMTP_FROM: "" });
    for (const name of ["SMTP_PASSWORD", "SMTP_PORT", "SMTP_FROM"]) expect(message).toContain(name);
  });

  it.each([
    ["mike@example.test", { name: "Mike", address: "mike@example.test" }],
    ["Mike at Example <mike@example.test>", { name: "Mike at Example", address: "mike@example.test" }],
    ['"Mike, of Example" <mike@example.test>', { name: "Mike, of Example", address: "mike@example.test" }],
    ["<mike@example.test>", { name: "Mike", address: "mike@example.test" }],
  ])("reads the sender %s", (SMTP_FROM, expected) => {
    expect(mailSettings({ ...FULL, SMTP_FROM }).from).toEqual(expected);
  });

  it("is nothing to a deployment that signs in through Supabase Auth", () => {
    for (const AUTH_DRIVER of ["", "supabase"]) {
      // Whatever those names mean to something else on that machine.
      expect(refusal({ ...FULL, AUTH_DRIVER, SMTP_PASSWORD: "", SMTP_PORT: "nonsense" })).toBeNull();
      expect(sendsAuthMail({ ...FULL, AUTH_DRIVER })).toBe(false);
      expect(() => mailSettings({ ...FULL, AUTH_DRIVER })).toThrow(/cannot send mail/);
    }
  });
});
