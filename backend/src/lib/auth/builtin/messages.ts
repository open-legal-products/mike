import type { Message } from "../../mail/mailer";

/**
 * Every message the built-in sign-in mails, in one place. Each says what
 * happened, what to do about it, and what to do if it was not them.
 */

/** A paragraph, or a link with the words on it. */
type Part = string | { link: string; label: string };

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (value: string) => value.replace(/[&<>"']/g, (character) => ESCAPES[character]);

function compose(subject: string, parts: Part[]): Message {
  const html = parts.map((part) =>
    typeof part === "string"
      ? `<p>${escape(part)}</p>`
      : `<p><a href="${escape(part.link)}">${escape(part.label)}</a></p><p>If that does not open, copy this address into your browser:<br>${escape(part.link)}</p>`);
  return {
    subject,
    text: `${parts.map((part) => (typeof part === "string" ? part : `${part.label}:\n${part.link}`)).join("\n\n")}\n`,
    html: `<!doctype html><html><body style="font-family: sans-serif; line-height: 1.5; max-width: 34em">${html.join("")}</body></html>`,
  };
}

/** "1 hour", "24 hours", "30 minutes". */
function duration(seconds: number): string {
  const [amount, unit] = seconds % 3600 === 0 ? [seconds / 3600, "hour"] : [Math.round(seconds / 60), "minute"];
  return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}
const goodFor = (seconds: number) => `The link works once, for ${duration(seconds)}. A newer one replaces it.`;

export const confirmSignUp = (link: string, seconds: number) =>
  compose("Confirm your email address for Mike", [
    "Someone, hopefully you, is creating a Mike account with this email address. Open the link to confirm the address and choose a password.",
    { link, label: "Confirm and choose a password" },
    goodFor(seconds),
    "If this was not you, ignore this message. Without the link, nobody can use the account.",
  ]);

/** To a confirmed address that signs up again. Nothing was changed. */
export const alreadyRegistered = (loginLink: string, resetLink: string) =>
  compose("You already have a Mike account", [
    "Someone, hopefully you, tried to create a Mike account with this email address. It already has one, and nothing about it has changed.",
    { link: loginLink, label: "Log in" },
    { link: resetLink, label: "Choose a new password if you have forgotten yours" },
    "If this was not you, there is nothing you need to do.",
  ]);

/**
 * To an address whose account nobody has confirmed and yet is somebody's, for a
 * sign-up or a reset. No link: whoever reads this may not be who uses the account.
 */
export const awaitingOperator = () =>
  compose("Your Mike account is not confirmed yet", [
    "Someone, hopefully you, asked to sign up or to reset a password with this email address. It already has a Mike account, but nobody has confirmed that the address belongs to the person who uses it. Nothing about the account has changed.",
    "If the account is yours, ask the person who runs your Mike deployment to confirm it. You can then log in, or reset the password.",
    "If this was not you, there is nothing you need to do.",
  ]);

/** To an account that only its company's login signs in to, for a reset: a password would get around that. */
export const companyLogin = (link: string) =>
  compose("Log in to Mike with your company account", [
    "Someone, hopefully you, asked to reset the password of your Mike account. It has none: you log in through your company.",
    { link, label: "Log in with your company account" },
    "If this was not you, there is nothing you need to do.",
  ]);

export const resetPassword = (link: string, seconds: number) =>
  compose("Reset your Mike password", [
    "Someone, hopefully you, asked to reset the password of your Mike account. Open the link to choose a new one. You will be logged out everywhere. An authenticator app, if you have one, stays as it is.",
    { link, label: "Choose a new password" },
    goodFor(seconds),
    "If this was not you, ignore this message. Your password stays as it is.",
  ]);

/** To the address an account is to have. */
export const confirmNewAddress = (link: string, seconds: number) =>
  compose("Confirm your new email address for Mike", [
    "Someone, hopefully you, asked to use this email address for their Mike account. Open the link while logged in to that account to make the change.",
    { link, label: "Confirm this email address" },
    goodFor(seconds),
    "If this was not you, ignore this message. Nothing changes without the link.",
  ]);

/** To that address, when it belongs to another account. */
export const addressTaken = () =>
  compose("Your email address already has a Mike account", [
    "Someone asked to use this email address for another Mike account. It already belongs to yours, so nothing has changed.",
    "If this was you, log in with this address, or change that account's address to a different one first. If it was not, there is nothing you need to do.",
  ]);

/** To the address an account has, before anything changes. */
export const addressChangeRequested = (newAddress: string) =>
  compose("A change of your Mike email address was requested", [
    `Someone who is logged in to your Mike account asked to change its email address to ${newAddress}. The change is made when the link sent there is opened.`,
    "If this was you, there is nothing to do here. If it was not, change your password in Mike now: that cancels the change and logs every other session out.",
  ]);

/** To the address an account had. */
export const addressChanged = (newAddress: string) =>
  compose("Your Mike email address was changed", [
    `Your Mike account now uses ${newAddress}. This address no longer logs in to it.`,
    "If this was not you, contact the person who runs your Mike deployment.",
  ]);
