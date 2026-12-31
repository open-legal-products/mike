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
  while (Buffer.byteLength(cleaned) > 240) {
    const extension = path.extname(cleaned);
    const base = cleaned.slice(0, cleaned.length - extension.length);
    cleaned = base.slice(0, -1) + extension;
  }
  return cleaned;
}

/** A file name with its document extension kept whole: "Lease.final", ".docx". */
function splitName(name: string): [string, string] {
  const extension = path.extname(name);
  return [name.slice(0, name.length - extension.length), extension];
}

/**
 * `name` if nothing else in the folder has it, else "name (2)", "name (3)"…
 * `taken` answers for a name in any letter case: both systems' usual disks
 * treat "lease.pdf" and "Lease.pdf" as one file.
 */
export function freeName(name: string, taken: (candidate: string) => boolean): string {
  if (!taken(name)) return name;
  const [base, extension] = splitName(name);
  // "Lease (2).pdf" taken as well gives "Lease (3).pdf", not "Lease (2) (2).pdf".
  const numbered = /^(.*) \((\d+)\)$/.exec(base);
  const stem = numbered ? numbered[1] : base;
  for (let n = numbered ? Number(numbered[2]) + 1 : 2; ; n += 1) {
    const candidate = `${stem} (${n})${extension}`;
    if (!taken(candidate)) return candidate;
  }
}

/** Lowercase key for comparing names the way the usual disks do. */
export function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

