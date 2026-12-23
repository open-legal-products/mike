import type { AuthUser } from "./types";

/**
 * The address to match against grants and invitations, which are made out to
 * one: null until the account has proved it owns it. Otherwise signing up as
 * someone else's address, before they do, inherits whatever was shared with it.
 */
export function confirmedEmail(user: Pick<AuthUser, "email" | "email_confirmed_at"> | null): string | null {
  return user?.email && user.email_confirmed_at ? user.email.toLowerCase() : null;
}
