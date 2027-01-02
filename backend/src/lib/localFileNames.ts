/**
 * Names for files and folders the desktop app keeps on the person's disk.
 * Pure functions: what a name may hold on both macOS and Windows, and what
 * to call a file when its name is taken.
 */

import path from "node:path";

// Characters no Windows file name may hold (macOS refuses only "/" and ":",
// but a name is kept the same on both so a folder can move between them).
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/g;
// The ones that stand between two parts of a name: "Smith / Jones: lease"
// is kept readable as "Smith - Jones - lease".
const SEPARATOR = /\s*[/\\:|]+\s*(?=[^\s.])/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** The most bytes a name can have on either system's usual disks. */
const MAX_NAME_BYTES = 255;
/** What `safeName` keeps to, so that " (2)" still fits after it. */
const ROOMY_NAME_BYTES = 240;

/** A name for a file or folder that both macOS and Windows accept. */
export function safeName(name: string, fallback = "Untitled"): string {
  let cleaned = name
    .normalize("NFC")
    .trim()
    .replace(/^[/\\:|\s]+/, "")
    .replace(SEPARATOR, " - ")
    .replace(FORBIDDEN, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Windows drops trailing dots and spaces without saying so.
  cleaned = cleaned.replace(/[. ]+$/, "");
  // A character taken out just before the extension leaves a space there.
  cleaned = cleaned.replace(/ +(\.[A-Za-z0-9]{1,5})$/, "$1");
  if (!cleaned || cleaned === "." || cleaned === "..") cleaned = fallback;
  const stem = cleaned.includes(".") ? cleaned.slice(0, cleaned.indexOf(".")) : cleaned;
  if (RESERVED.test(stem)) cleaned = `_${cleaned}`;
  // 255 bytes is the limit of a name on both; leave room for " (2)".
  if (Buffer.byteLength(cleaned) > ROOMY_NAME_BYTES) {
    cleaned = fitted(...splitName(cleaned), ROOMY_NAME_BYTES, fallback);
  }
  return cleaned;
}

/**
 * `base + end` in at most `limit` bytes, by shortening `base`. Whole
 * characters are taken off, never half of one: half an emoji is written to
 * disk as a different character, and the name on disk would not be the name
 * given here.
 */
function fitted(base: string, end: string, limit: number, fallback = "Untitled"): string {
  if (Buffer.byteLength(base + end) <= limit) return base + end;
  const characters = Array.from(base);
  let bytes = Buffer.byteLength(base + end);
  while (characters.length > 1 && bytes > limit) bytes -= Buffer.byteLength(characters.pop()!);
  // A name may not end in a dot or a space (Windows drops them unasked).
  const kept = characters.join("");
  if (bytes <= limit) return end ? kept + end : kept.replace(/[. ]+$/, "") || fallback;
  // The ending alone is too long, which no document's extension is: it is
  // cut like the rest, from its own end, and what Windows would drop from
  // the end of a name without saying so is not left there.
  const whole = Array.from(kept + end);
  bytes = Buffer.byteLength(whole.join(""));
  while (whole.length > 1 && bytes > limit) bytes -= Buffer.byteLength(whole.pop()!);
  return whole.join("").replace(/[. ]+$/, "") || fallback;
}

/**
 * `base` and `end`, with a bracketed ending of `base` counted as part of the
 * end: of "Lease (Mike's edits)" it is "Lease" that gives way.
 */
function bracketed(base: string, end: string): [string, string] {
  const found = /^(.*\S)( \([^()]{1,40}\))$/.exec(base);
  return found ? [found[1], found[2] + end] : [base, end];
}

/**
 * A file name with its document extension kept whole: "Lease.final", ".docx".
 * Only what reads as an extension is one: a few characters with no space
 * among them. Of "Smith v. Jones", a project's name, nothing is: " Jones" is
 * part of the name, and is shortened and numbered with the rest of it.
 */
function splitName(name: string): [string, string] {
  const extension = path.extname(name);
  if (!/^\.[^\s.]{1,16}$/u.test(extension)) return [name, ""];
  return [name.slice(0, name.length - extension.length), extension];
}

/** The largest "(n)" that is read as a count and counted on from. */
const MAX_COUNTED = 1_000_000;

/**
 * `name` if nothing else in the folder has it, else "name (2)", "name (3)"…
 * `taken` answers for a name in any letter case: both systems' usual disks
 * treat "lease.pdf" and "Lease.pdf" as one file.
 */
export function freeName(name: string, taken: (candidate: string) => boolean): string {
  const [base, extension] = splitName(name);
  // A name with something added to it since it was made safe (" (Mike's
  // edits)", or the number below) can be longer than a name may be. The
  // front of it is shortened to make room; what was added, in brackets at
  // its end, is kept whole.
  const whole = fitted(...bracketed(base, extension), MAX_NAME_BYTES);
  if (!taken(whole)) return whole;
  // "Lease (2).pdf" taken as well gives "Lease (3).pdf", not "Lease (2) (2).pdf".
  // A number too long to count on from is part of the name, not a count:
  // past what a number holds exactly, adding one gives the same number, and
  // the same taken name would be tried for ever.
  const found = /^(.*) \((\d+)\)$/.exec(base);
  const numbered = found && Number(found[2]) < MAX_COUNTED ? found : null;
  const stem = numbered ? numbered[1] : base;
  for (let n = numbered ? Number(numbered[2]) + 1 : 2; ; n += 1) {
    const candidate = fitted(...bracketed(stem, ` (${n})${extension}`), MAX_NAME_BYTES);
    if (!taken(candidate)) return candidate;
  }
}

/**
 * The name something should have among `names`, which are what is beside it:
 * `wanted`, or the first numbered form of it that none of them has. Its own
 * present name (`own`) is not in its way. So a folder that was given
 * "Lease (2)" because "Lease" is taken is told "Lease (2)" again, and is left
 * alone, not numbered afresh each time it is looked at.
 */
export function freeNameAmong(wanted: string, names: Iterable<string>, own?: string | null): string {
  // Only its own entry is taken out, once and by its exact name: on a disk
  // that tells capitals apart, "Lease (2)" and "lease (2)" are two folders,
  // and the other one still has its name.
  const others = [...names];
  const at = own ? others.indexOf(own) : -1;
  if (at >= 0) others.splice(at, 1);
  else if (own) {
    const folded = others.findIndex((name) => nameKey(name) === nameKey(own));
    if (folded >= 0) others.splice(folded, 1);
  }
  const taken = new Set(others.map(nameKey));
  return freeName(wanted, (candidate) => taken.has(nameKey(candidate)));
}

/** Lowercase key for comparing names the way the usual disks do. */
export function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}
