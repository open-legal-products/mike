import { describe, expect, it } from "vitest";
import {
  documentTypeOf,
  freeName,
  freeNameAmong,
  isInside,
  isLeftOut,
  isPackage,
  safeName,
} from "./localFiles.paths";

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
  });
});
