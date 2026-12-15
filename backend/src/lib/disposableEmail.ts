import { DISPOSABLE_EMAIL_DOMAINS } from "./disposableEmailDomains";

/**
 * Whether an address belongs to a disposable (throwaway) email service, by
 * its domain, from the community blocklist in disposableEmailDomains.ts
 * (scripts/update-disposable-email-domains.mjs refreshes it).
 *
 * A subdomain of a listed domain counts as listed: anything@x.mailinator.com
 * is mailinator.com. A list never catches every such service, since new ones
 * appear daily, so this stops the easy cases, not a determined person.
 */
export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const domain = withoutTrailingDots(email.slice(at + 1).trim().toLowerCase());
  // No domain name is longer (RFC 1035), and the walk below is quadratic in
  // the length, so a longer one is answered here rather than walked.
  if (domain.length > MAX_DOMAIN_LENGTH) return false;
  const listed = blocklist();
  // Stop before the bare top-level domain: no list entry is one.
  for (let candidate = domain; candidate.includes("."); ) {
    if (listed.has(candidate)) return true;
    candidate = candidate.slice(candidate.indexOf(".") + 1);
  }
  return false;
}

/** The sentence a would-be user sees when sign-up refuses their address. */
export const DISPOSABLE_EMAIL_DETAIL =
  "Temporary or disposable email addresses can't be used to create an " +
  "account. Sign up with an address you'll keep.";

const MAX_DOMAIN_LENGTH = 253;

// A loop, not /\.+$/: that pattern backtracks polynomially on long runs of dots.
function withoutTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === ".") end -= 1;
  return value.slice(0, end);
}

let domains: ReadonlySet<string> | undefined;

// Built on first use, so processes that never sign anyone up never pay for
// the ~12,000-entry set.
function blocklist(): ReadonlySet<string> {
  domains ??= new Set(DISPOSABLE_EMAIL_DOMAINS.split("\n").filter(Boolean));
  return domains;
}
