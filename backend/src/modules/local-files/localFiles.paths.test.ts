import { describe, expect, it } from "vitest";
import {
  documentTypeOf,
  folderRefusal,
  freeName,
  freeNameAmong,
  isInside,
  isLeftOut,
  isPackage,
  safeName,
} from "./localFiles.paths";

/** Half of a character that takes two units is written to disk as another character. */
const wholeCharacters = (name: string) => Buffer.from(name, "utf8").toString("utf8") === name;

describe("names", () => {
  it("keeps an ordinary name as it is", () => {
    expect(safeName("Lease – 12 High St (signed).pdf")).toBe("Lease – 12 High St (signed).pdf");
  });

  it("takes out what Windows refuses", () => {
    expect(safeName('Smith v. Jones: "final"?.docx')).toBe("Smith v. Jones - final.docx");
    expect(safeName("a/b\\c.pdf")).toBe("a - b - c.pdf");
    expect(safeName("Smith / Jones: lease")).toBe("Smith - Jones - lease");
    expect(safeName("Lease:.pdf")).toBe("Lease.pdf");
    expect(safeName("/Lease/")).toBe("Lease");
    expect(safeName("notes.  ")).toBe("notes");
    expect(safeName("CON.docx")).toBe("_CON.docx");
    expect(safeName("   ")).toBe("Untitled");
    expect(safeName("..")).toBe("Untitled");
  });

  it("keeps a long name inside the limit and keeps its extension", () => {
    const name = safeName(`${"x".repeat(400)}.docx`);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(240);
    expect(name.endsWith(".docx")).toBe(true);
  });

  // Shortened to nothing but dots and spaces, which no name on Windows can
  // end in: it is called what a name with nothing in it is called.
  it("does not shorten a name to dots and spaces", () => {
    const dots = `.${" .".repeat(200)} x y`;
    expect(safeName(dots)).toBe("Untitled");
    expect(safeName(dots, "Untitled project")).toBe("Untitled project");
  });

  // Half an emoji is not a character: the disk writes something else in its
  // place, and the file would not have the name it was given.
  it("shortens a long name by whole characters", () => {
    const name = safeName(`${"🙂".repeat(80)}.docx`);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(240);
    expect(wholeCharacters(name)).toBe(true);
    expect(name).toBe(`${"🙂".repeat(58)}.docx`);
  });

  // " (Mike's edits)" and " (2)" are added to a name that was already as
  // long as safeName lets one be.
  // "Smith v. Jones" has no extension, whatever comes after its last dot: a
  // long one used to be kept whole as if it were one, and the folder could
  // not be made.
  it("keeps a name with a dot in it inside what a disk takes", () => {
    const long = "Smith v. " + "案".repeat(85);
    const safe = safeName(long, "Untitled project");
    expect(Buffer.byteLength(safe)).toBeLessThanOrEqual(240);
    expect(safe.startsWith("Smith v. 案")).toBe(true);
    const numbered = freeName(safe, (candidate) => candidate === safe);
    expect(Buffer.byteLength(numbered)).toBeLessThanOrEqual(255);
    expect(numbered.endsWith(" (2)")).toBe(true);

    const dotted = safeName("x." + "a".repeat(260));
    expect(Buffer.byteLength(dotted)).toBeLessThanOrEqual(240);
    // And a name that is taken is numbered at its end, not in its middle.
    expect(freeName("Smith v. Jones", (candidate) => candidate === "Smith v. Jones")).toBe("Smith v. Jones (2)");
    // A name cut at a space or a dot does not end in one.
    expect(safeName("a".repeat(239) + " b c")).toBe("a".repeat(239));
  });

  it("keeps a name that was added to inside what a disk takes", () => {
    const long = `${"L".repeat(250)}.docx`;
    const copy = freeName(`${"L".repeat(250)} (Mike's edits).docx`, () => false);
    expect(Buffer.byteLength(copy)).toBe(255);
    expect(copy.endsWith(" (Mike's edits).docx")).toBe(true);
    const second = freeName(long, (candidate) => candidate === long);
    expect(Buffer.byteLength(second)).toBe(255);
    expect(second.endsWith("L (2).docx")).toBe(true);
    const emoji = freeName(`${"🙂".repeat(62)}.docx`, (candidate) => !candidate.includes("(2)"));
    expect(Buffer.byteLength(emoji)).toBeLessThanOrEqual(255);
    expect(wholeCharacters(emoji)).toBe(true);
  });

  it("numbers a name that is taken", () => {
    const taken = new Set(["lease.pdf", "lease (2).pdf"]);
    const has = (candidate: string) => taken.has(candidate.toLowerCase());
    expect(freeName("Memo.pdf", has)).toBe("Memo.pdf");
    expect(freeName("Lease.pdf", has)).toBe("Lease (3).pdf");
    expect(freeName("Lease (2).pdf", has)).toBe("Lease (3).pdf");
    expect(freeName("Contracts", (name) => name === "Contracts")).toBe("Contracts (2)");
  });

  // Past what a number holds exactly, adding one gives the same number: a
  // name that ends in one is a name, and is numbered like any other.
  // On a disk that tells capitals apart these are three folders. Taking its
  // own name out of the way must not free the other one's as well.
  it("takes only its own entry out of the way, not another that differs in capitals", () => {
    const names = ["Lease", "Lease (2)", "lease (2)"];
    expect(freeNameAmong("Lease", names, "lease (2)")).toBe("Lease (3)");
    expect(freeNameAmong("Lease", ["Lease", "Lease (2)"], "Lease (2)")).toBe("Lease (2)");
    expect(freeNameAmong("Lease", ["Lease", "LEASE (2)"], "Lease (2)")).toBe("Lease (2)");
  });

  it("does not count on from a number too long to count with", () => {
    const huge = "Lease (9007199254740992).pdf";
    expect(freeName(huge, (candidate) => candidate === huge)).toBe("Lease (9007199254740992) (2).pdf");
    const year = "Accounts (2026).pdf";
    expect(freeName(year, (candidate) => candidate === year)).toBe("Accounts (2027).pdf");
  });

  // Two projects called "Lease": the second one's folder is "Lease (2)". It
  // must be told that name again every time, or it is renamed on every look.
  it("gives a folder that was numbered the same name again", () => {
    const beside = ["Lease", "Lease (2)", "Memo"];
    expect(freeNameAmong("Lease", beside, "Lease (2)")).toBe("Lease (2)");
    expect(freeNameAmong("Lease", beside, "lease (2)")).toBe("Lease (2)");
    expect(freeNameAmong("Lease", beside)).toBe("Lease (3)");
    expect(freeNameAmong("Lease", ["Lease (2)", "Memo"], "Lease (2)")).toBe("Lease");
    expect(freeNameAmong("Memo", beside, "Lease (2)")).toBe("Memo (2)");
  });

  it("leaves out hidden files and what Office keeps while a document is open", () => {
    expect(isLeftOut(".DS_Store")).toBe(true);
    expect(isLeftOut("~$Lease.docx")).toBe(true);
    expect(isLeftOut("~WRL0001.tmp")).toBe(true);
    expect(isLeftOut("Thumbs.db")).toBe(true);
    expect(isLeftOut("Lease.docx")).toBe(false);
  });

  it("treats an application or a Pages document as one thing", () => {
    expect(isPackage("Mike.app")).toBe(true);
    expect(isPackage("Draft.pages")).toBe(true);
    expect(isPackage("Contracts")).toBe(false);
    expect(isPackage("v1.2")).toBe(false);
  });

  it("reads only PDF, Word, Excel and PowerPoint", () => {
    expect(documentTypeOf("Lease.PDF")).toBe("pdf");
    expect(documentTypeOf("Lease.docx")).toBe("docx");
    expect(documentTypeOf("Rent roll.xlsx")).toBe("xlsx");
    expect(documentTypeOf("Pitch.pptx")).toBe("pptx");
    expect(documentTypeOf("photo.jpg")).toBeNull();
    expect(documentTypeOf("README")).toBeNull();
  });

  it("knows what is inside a folder", () => {
    expect(isInside("/a/b/c", "/a/b")).toBe(true);
    expect(isInside("/a/b", "/a/b")).toBe(true);
    expect(isInside("/a/bc", "/a/b")).toBe(false);
    expect(isInside("/a", "/a/b")).toBe(false);
    // Two dots at the start of a name are part of the name.
    expect(isInside("/a/b/..notes", "/a/b")).toBe(true);
    expect(isInside("/a/b/..", "/a/b")).toBe(false);
    expect(isInside("/a/..b", "/a/b")).toBe(false);
  });
});

describe("folders that cannot become a project", () => {
  const mac = {
    home: "/Users/sam",
    mikeFolder: "/Users/sam/Mike",
    projects: [{ id: "p1", name: "Acme", folder: "/Users/sam/Documents/Acme" }],
    platform: "darwin" as const,
  };

  it("accepts an ordinary folder", () => {
    expect(folderRefusal("/Users/sam/Documents/Matters/Globex", mac)).toBeNull();
    expect(folderRefusal("/Volumes/Work/Matters/Globex", mac)).toBeNull();
  });

  it("refuses the home folder, a whole disk and system folders", () => {
    expect(folderRefusal("/Users/sam", mac)).toEqual({ reason: "home" });
    expect(folderRefusal("/Users/sam/", mac)).toEqual({ reason: "home" });
    expect(folderRefusal("/Users", mac)).toEqual({ reason: "home" });
    expect(folderRefusal("/", mac)).toEqual({ reason: "disk" });
    expect(folderRefusal("/Volumes/Work", mac)).toEqual({ reason: "disk" });
    expect(folderRefusal("/Applications/Mike.app", mac)).toEqual({ reason: "system" });
    expect(folderRefusal("/System/Library", mac)).toEqual({ reason: "system" });
    // The person's own Library is theirs, not the system's.
    expect(folderRefusal("/Users/sam/Library/Mobile Documents/Work", mac)).toBeNull();
  });

  // A Mac's disk calls "/var/folders/…" "/private/var/folders/…". The folder
  // is judged the same under both names, the one asked for and the one the
  // disk gives.
  it("judges a folder by its usual name and by the disk's name alike", () => {
    const temp = "/var/folders/q5/x0000gn/T/Lease papers";
    expect(folderRefusal(temp, mac)).toBeNull();
    expect(folderRefusal(`/private${temp}`, mac)).toBeNull();
    expect(folderRefusal("/private/tmp/Lease papers", mac)).toBeNull();
    expect(folderRefusal("/private/varnish", mac)).toEqual({ reason: "system" });
    expect(folderRefusal("/private", mac)).toEqual({ reason: "system" });
    expect(folderRefusal("/usr/local/share", mac)).toEqual({ reason: "system" });
  });

  it("knows a folder whose name begins with two dots for what it is inside", () => {
    expect(folderRefusal("/Users/sam/Documents/Acme/..drafts", mac)).toEqual({
      reason: "inside_project",
      projectId: "p1",
      projectName: "Acme",
    });
    expect(folderRefusal("/Users/sam/Mike/..old", mac)).toEqual({ reason: "mike_folder" });
    expect(folderRefusal("C:\\Users\\sam\\Mike\\..old", {
      home: "C:\\Users\\sam",
      mikeFolder: "C:\\Users\\sam\\Mike",
      projects: [],
      platform: "win32",
    })).toEqual({ reason: "mike_folder" });
  });

  it("refuses the Mike folder, anything in it and anything holding it", () => {
    expect(folderRefusal("/Users/sam/Mike", mac)).toEqual({ reason: "mike_folder" });
    expect(folderRefusal("/Users/sam/Mike/Library/Leases", mac)).toEqual({ reason: "mike_folder" });
    expect(folderRefusal("/Users/sam/mike", mac)).toEqual({ reason: "mike_folder" });
  });

  it("refuses a folder inside another project's, or holding one, and names the project", () => {
    expect(folderRefusal("/Users/sam/Documents/Acme/Leases", mac)).toEqual({
      reason: "inside_project",
      projectId: "p1",
      projectName: "Acme",
    });
    expect(folderRefusal("/Users/sam/Documents", mac)).toEqual({
      reason: "contains_project",
      projectId: "p1",
      projectName: "Acme",
    });
    expect(folderRefusal("/Users/sam/Documents/Acme 2", mac)).toBeNull();
  });

  it("applies the same rules on Windows", () => {
    const windows = {
      home: "C:\\Users\\sam",
      mikeFolder: "C:\\Users\\sam\\Mike",
      projects: [{ id: "p1", name: "Acme", folder: "D:\\Matters\\Acme" }],
      platform: "win32" as const,
    };
    expect(folderRefusal("D:\\Matters\\Globex", windows)).toBeNull();
    expect(folderRefusal("C:\\", windows)).toEqual({ reason: "disk" });
    expect(folderRefusal("D:\\", windows)).toEqual({ reason: "disk" });
    expect(folderRefusal("C:\\Users\\sam", windows)).toEqual({ reason: "home" });
    expect(folderRefusal("C:\\Windows\\System32", windows)).toEqual({ reason: "system" });
    expect(folderRefusal("C:\\Program Files\\Mike", windows)).toEqual({ reason: "system" });
    expect(folderRefusal("c:\\users\\sam\\mike\\Library", windows)).toEqual({ reason: "mike_folder" });
    expect(folderRefusal("d:\\matters\\acme\\Leases", windows)).toMatchObject({ reason: "inside_project" });
    expect(folderRefusal("D:\\Matters", windows)).toMatchObject({ reason: "contains_project" });
  });
});
