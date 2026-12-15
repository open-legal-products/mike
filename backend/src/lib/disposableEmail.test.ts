import { describe, expect, it } from "vitest";
import { isDisposableEmail } from "./disposableEmail";
import { DISPOSABLE_EMAIL_DOMAINS } from "./disposableEmailDomains";

describe("isDisposableEmail", () => {
  it("recognises listed domains", () => {
    expect(isDisposableEmail("someone@euploading.com")).toBe(true);
    expect(isDisposableEmail("someone@mailinator.com")).toBe(true);
  });

  it("ignores case, surrounding space and a trailing dot", () => {
    expect(isDisposableEmail("Someone@EUploading.COM")).toBe(true);
    expect(isDisposableEmail(" someone@mailinator.com. ")).toBe(true);
  });

  it("treats a subdomain of a listed domain as listed", () => {
    expect(isDisposableEmail("someone@inbox.mailinator.com")).toBe(true);
  });

  it("allows ordinary providers and company domains", () => {
    for (const email of [
      "someone@gmail.com",
      "someone@outlook.com",
      "someone@icloud.com",
      "someone@proton.me",
      "partner@lawfirm.co.uk",
    ]) {
      expect(isDisposableEmail(email), email).toBe(false);
    }
  });

  it("does not match a listed domain inside a longer one", () => {
    // Neither is on the list, though both contain a listed domain.
    expect(isDisposableEmail("someone@xmailinator.com")).toBe(false);
    expect(isDisposableEmail("someone@mailinator.com.example.org")).toBe(false);
  });

  it("answers quickly for an address full of dots", () => {
    const started = performance.now();
    expect(isDisposableEmail(`someone@${".".repeat(50_000)}x`)).toBe(false);
    expect(isDisposableEmail(`someone@x${".".repeat(50_000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("answers no for something that is not an address", () => {
    expect(isDisposableEmail("mailinator.com")).toBe(false);
    expect(isDisposableEmail("")).toBe(false);
  });

  it("ships a list of plain lowercase domains and no bare top-level domain", () => {
    const domains = DISPOSABLE_EMAIL_DOMAINS.split("\n").filter(Boolean);
    expect(domains.length).toBeGreaterThan(1000);
    for (const domain of domains) {
      expect(domain).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
    }
    for (const common of ["gmail.com", "outlook.com", "yahoo.com", "icloud.com"]) {
      expect(domains).not.toContain(common);
    }
  });
});
