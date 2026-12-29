import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSmtpSink, type SmtpSink } from "../../../__tests__/helpers/smtpSink";
import * as messages from "../../auth/builtin/messages";
import { sendMail } from "../mailer";

const LINK = "https://mike.example.test/reset-password#token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
let sink: SmtpSink;
beforeEach(async () => {
  sink = await startSmtpSink({ refuse: (address) => address.startsWith("nobody@") });
  for (const [name, value] of Object.entries({
    AUTH_DRIVER: "builtin", FRONTEND_URL: "https://mike.example.test", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(sink.port),
    SMTP_TLS: "none", SMTP_FROM: "Mike <mike@example.test>",
  })) vi.stubEnv(name, value);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await sink.close();
});

describe("sending mail", () => {
  it("hands one message to the server, as text and as HTML", async () => {
    await sendMail("ada@example.test", messages.resetPassword(LINK, 3600));
    expect(sink.messages).toHaveLength(1);
    const [message] = sink.messages;
    expect(message).toMatchObject({ from: "mike@example.test", to: ["ada@example.test"], subject: "Reset your Mike password", link: LINK });
    expect(message.headers).toMatchObject({ from: "Mike <mike@example.test>", "auto-submitted": "auto-generated" });
    expect(message.text).toContain("works once, for 1 hour.");
    expect(message.html).toContain(`<a href="${LINK}">Choose a new password</a>`);
  });

  it("does not take an address for several, or for a header", async () => {
    for (const address of ["a@example.test,b@example.test", "a@example.test\r\nBcc: b@example.test"]) {
      await sendMail(address, messages.addressTaken()).catch(() => {});
    }
    expect(sink.messages.flatMap(({ to }) => to)).not.toContain("b@example.test");
    for (const { headers } of sink.messages) expect(headers).not.toHaveProperty("bcc");
  });

  it("fails when the server does not take the message", async () => {
    await expect(sendMail("nobody@example.test", messages.addressTaken())).rejects.toMatchObject({ responseCode: 550 });
    expect(sink.messages).toEqual([]);
  });

  it("says nothing to a server that does not encrypt, unless told that is all right", async () => {
    // The default; the sink offers no STARTTLS, as somebody in between would have it.
    vi.stubEnv("SMTP_TLS", "");
    await expect(sendMail("ada@example.test", messages.resetPassword(LINK, 3600))).rejects.toMatchObject({ code: "ETLS" });
    vi.stubEnv("SMTP_TLS", "implicit");
    await expect(sendMail("ada@example.test", messages.resetPassword(LINK, 3600))).rejects.toThrow();
    expect(sink.messages).toEqual([]);
  });
});

describe("the messages", () => {
  it("escape what somebody else wrote, in the HTML", () => {
    const { text, html } = messages.addressChanged('"<img src=x onerror=1>"@example.test');
    expect(text).toContain("<img");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=1&gt;");
  });

  it("say how long a link works", () => {
    expect(messages.confirmSignUp(LINK, 24 * 3600).text).toContain("for 24 hours.");
    expect(messages.confirmNewAddress(LINK, 1800).text).toContain("for 30 minutes.");
  });

  it("carry no link where there is nothing to use", () => {
    for (const { text, html } of [messages.addressTaken(), messages.addressChangeRequested("b@example.test"), messages.addressChanged("b@example.test")]) {
      expect(text + html).not.toMatch(/https?:/);
    }
  });
});
