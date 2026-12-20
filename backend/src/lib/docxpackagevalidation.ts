import JSZip from "jszip";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { isAllocationFailure } from "./extraction/limits";

// Same 100 MiB upload ceiling; parser-only code must not import uploads.
const DOCX_MAX_BYTES = 100 * 1024 * 1024;
const DOCX_MAX_ZIP_RECORDS = 2_500;
class InvalidDocxPackageError extends Error {}

const DOCX_MAIN_DOCUMENT_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const DOCX_CONTENT_TYPES_MAX_BYTES = 256 * 1024;
const docxXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  trimValues: false,
  // Preserve namespace identity while retaining prior text/attribute trimming.
  tagValueProcessor: (_name, value) => value.trim(),
  attributeValueProcessor: (name, value) =>
    name === "xmlns" || name.startsWith("xmlns:") ? value : value.trim(),
  processEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

type XmlElement = Record<string, unknown>;

function hasXmlDoctypeOrEntityDeclaration(xml: string): boolean {
  let index = 0;
  const length = xml.length;
  while (index < length) {
    const lt = xml.indexOf("<", index);
    if (lt === -1 || lt + 2 >= length) return false;
    if (xml.charCodeAt(lt + 1) !== 0x21 /* ! */) {
      index = lt + 1;
      continue;
    }
    if (xml.startsWith("<!--", lt)) {
      const endComment = xml.indexOf("-->", lt + 4);
      if (endComment === -1) return true;
      index = endComment + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const endCdata = xml.indexOf("]]>", lt + 9);
      if (endCdata === -1) return true;
      index = endCdata + 3;
      continue;
    }
    const candidate = xml.slice(lt + 2, lt + 10);
    if (/^(?:DOCTYPE|ENTITY)(?:[\s[>]|$)/i.test(candidate)) {
      return true;
    }
    index = lt + 2;
  }
  return false;
}

function parseDocxXml(xml: string): XmlElement {
  // Package XML must not define entities or depend on an external DTD;
  // literal text inside XML comments or CDATA sections is ignored.
  if (
    hasXmlDoctypeOrEntityDeclaration(xml) ||
    XMLValidator.validate(xml) !== true
  ) {
    throw new InvalidDocxPackageError();
  }
  return docxXmlParser.parse(xml) as XmlElement;
}

function xmlChildren(
  parent: XmlElement,
  localName: string,
  namespace: string,
): XmlElement[] {
  return Object.entries(parent).flatMap(([name, values]) => {
    if (name.startsWith("@_") || name.startsWith("#")) return [];
    // XMLValidator accepts XML Names with extra colons, not just QNames.
    const parts = name.split(":");
    if (parts.length > 2 || parts.some((part) => !part)) {
      throw new InvalidDocxPackageError();
    }
    const [prefix, local] = parts.length === 2 ? parts : ["", name];
    if (local !== localName) return [];
    const namespaceAttribute = prefix ? `@_xmlns:${prefix}` : "@_xmlns";
    return (Array.isArray(values) ? values : [values]).flatMap((value) => {
      const element = value !== null && typeof value === "object"
        ? value as XmlElement
        : {};
      return (element[namespaceAttribute] ?? parent[namespaceAttribute]) === namespace
        ? [element]
        : [];
    });
  });
}

function hasDocxMainRelationship(xml: string): boolean {
  const parsed = parseDocxXml(xml);
  const namespace = "http://schemas.openxmlformats.org/package/2006/relationships";
  const roots = xmlChildren(parsed, "Relationships", namespace);
  if (Object.keys(parsed).length !== 1 || roots.length !== 1) return false;
  const root = roots[0]!;
  const relationships = xmlChildren(root, "Relationship", namespace).filter(
    (relationship) => [
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
      "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument",
    ].includes(String(relationship["@_Type"])),
  );
  if (relationships.length !== 1) return false;
  const relationship = relationships[0]!;
  if (
    relationship["@_TargetMode"] !== undefined &&
    relationship["@_TargetMode"] !== "Internal"
  ) return false;
  const target = relationship["@_Target"];
  if (
    typeof target !== "string" || !target ||
    target.startsWith("//") || /[\\:?#]/.test(target)
  ) return false;
  // Resolve a package-relative URI only; this never opens a URL.
  const resolved = new URL(target, "https://docx.invalid/");
  return resolved.origin === "https://docx.invalid" &&
    resolved.pathname === "/word/document.xml";
}

function hasDocxMainDocument(xml: string): boolean {
  const parsed = parseDocxXml(xml);
  if (Object.keys(parsed).length !== 1) return false;
  return [
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
  ].some((namespace) => {
    const documents = xmlChildren(parsed, "document", namespace);
    return documents.length === 1 &&
      xmlChildren(documents[0]!, "body", namespace).length === 1;
  });
}

function zipEntryUncompressedSize(entry: JSZip.JSZipObject): number | null {
  const data = (entry as JSZip.JSZipObject & {
    _data?: { uncompressedSize?: unknown };
  })._data;
  const size = data?.uncompressedSize;
  return typeof size === "number" && Number.isFinite(size) ? size : null;
}

type BoundedZipEntryStream = {
  on(event: "data", listener: (chunk: Buffer) => void): BoundedZipEntryStream;
  on(event: "error", listener: (error: unknown) => void): BoundedZipEntryStream;
  on(event: "end", listener: () => void): BoundedZipEntryStream;
  pause(): void;
  resume(): void;
};

async function readZipEntryBounded(
  entry: JSZip.JSZipObject,
  maxBytes: number,
): Promise<string> {
  const declaredSize = zipEntryUncompressedSize(entry);
  if (
    declaredSize === null ||
    declaredSize < 0 ||
    declaredSize > maxBytes
  ) {
    throw new InvalidDocxPackageError();
  }

  const chunks: Buffer[] = [];
  let actualSize = 0;
  const stream = (entry as JSZip.JSZipObject & {
    internalStream(type: "nodebuffer"): BoundedZipEntryStream;
  }).internalStream("nodebuffer");

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    stream.on("data", (chunk) => {
      if (settled) return;
      actualSize += chunk.byteLength;
      if (actualSize > maxBytes) {
        settled = true;
        stream.pause();
        reject(new InvalidDocxPackageError());
        return;
      }
      chunks.push(chunk);
    });
    stream.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    stream.resume();
  });

  if (actualSize !== declaredSize) {
    throw new InvalidDocxPackageError();
  }
  const bytes = Buffer.concat(chunks, actualSize);
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe
    ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff
      ? "utf-16be"
      : "utf-8";
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

function hasDocxMainDocumentOverride(contentTypes: string): boolean {
  const parsed = parseDocxXml(contentTypes);
  const namespace = "http://schemas.openxmlformats.org/package/2006/content-types";
  const roots = xmlChildren(parsed, "Types", namespace);
  if (Object.keys(parsed).length !== 1 || roots.length !== 1) return false;
  return xmlChildren(roots[0]!, "Override", namespace).some(
    (override) =>
      override["@_PartName"] === "/word/document.xml" &&
      override["@_ContentType"] === DOCX_MAIN_DOCUMENT_CONTENT_TYPE,
  );
}

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP_CENTRAL_DIR_FILE_SIGNATURE = 0x02014b50;
const ZIP_EOCD_MIN_BYTES = 22;
const ZIP_MAX_COMMENT_BYTES = 0xffff;

/**
 * Counts raw central-directory file records directly from the ZIP / ZIP64
 * directory before `JSZip.loadAsync` allocates entry objects or collapses
 * duplicate filenames into `zip.files`. Returns `false` when no valid EOCD is
 * present so `JSZip.loadAsync` classifies malformed/mocked inputs as before.
 */
function exceedsZipCentralDirectoryRecordLimit(
  bytes: ArrayBuffer,
  maxRecords: number,
): boolean {
  const totalLength = bytes.byteLength;
  if (totalLength < ZIP_EOCD_MIN_BYTES) return false;
  const view = new DataView(bytes);
  const minEocdOffset = Math.max(
    0,
    totalLength - ZIP_EOCD_MIN_BYTES - ZIP_MAX_COMMENT_BYTES,
  );

  let eocdOffset = -1;
  for (
    let pos = totalLength - ZIP_EOCD_MIN_BYTES;
    pos >= minEocdOffset;
    pos -= 1
  ) {
    if (view.getUint32(pos, true) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + ZIP_EOCD_MIN_BYTES + commentLength === totalLength) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) return false;

  let declaredEntries = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  if (
    eocdOffset >= 20 &&
    view.getUint32(eocdOffset - 20, true) === ZIP64_EOCD_LOCATOR_SIGNATURE
  ) {
    const zip64EocdOffsetBig = view.getBigUint64(eocdOffset - 12, true);
    if (zip64EocdOffsetBig > BigInt(totalLength - 56)) return false;
    const zip64Offset = Number(zip64EocdOffsetBig);
    if (view.getUint32(zip64Offset, true) === ZIP64_EOCD_SIGNATURE) {
      const entriesBig = view.getBigUint64(zip64Offset + 32, true);
      if (entriesBig > BigInt(maxRecords)) return true;
      declaredEntries = Number(entriesBig);
      const cdSizeBig = view.getBigUint64(zip64Offset + 40, true);
      const cdOffsetBig = view.getBigUint64(zip64Offset + 48, true);
      if (
        cdOffsetBig > BigInt(totalLength) ||
        cdSizeBig > BigInt(totalLength) - cdOffsetBig
      ) {
        return false;
      }
      cdSize = Number(cdSizeBig);
      cdOffset = Number(cdOffsetBig);
    }
  }

  if (declaredEntries > maxRecords) return true;
  if (cdOffset > totalLength || cdSize > totalLength - cdOffset) return false;

  let walkedRecords = 0;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (cursor + 46 <= cdEnd) {
    if (view.getUint32(cursor, true) !== ZIP_CENTRAL_DIR_FILE_SIGNATURE) {
      break;
    }
    walkedRecords += 1;
    if (walkedRecords > maxRecords) return true;
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return false;
}

/** Full-tree validation belongs in the existing parser process, not uploads.
 * Off-mode callers deliberately retain in-process behavior without containment.
 */
export async function validateDocxPackage(bytes: ArrayBuffer): Promise<boolean> {
  if (bytes.byteLength > DOCX_MAX_BYTES) return false;
  if (exceedsZipCentralDirectoryRecordLimit(bytes, DOCX_MAX_ZIP_RECORDS)) {
    return false;
  }
  try {
    const zip = await JSZip.loadAsync(bytes);
    if (zip.files && Object.keys(zip.files).length > DOCX_MAX_ZIP_RECORDS) {
      throw new InvalidDocxPackageError();
    }
    // Older Windows writers store "\" separators; accept them as "/" the way
    // normalizeDocxZipPaths (lib/convert.ts) does before conversion.
    const part = (name: string) => zip.file(name) ?? zip.file(name.replaceAll("/", "\\"));
    const contentTypesPart = part("[Content_Types].xml");
    const relationshipsPart = part("_rels/.rels");
    const documentPart = part("word/document.xml");

    if (!contentTypesPart || !relationshipsPart || !documentPart) {
      throw new InvalidDocxPackageError();
    }

    const contentTypes = await readZipEntryBounded(
      contentTypesPart,
      DOCX_CONTENT_TYPES_MAX_BYTES,
    );
    if (!hasDocxMainDocumentOverride(contentTypes)) {
      throw new InvalidDocxPackageError();
    }
    const relationships = await readZipEntryBounded(
      relationshipsPart,
      DOCX_CONTENT_TYPES_MAX_BYTES,
    );
    if (!hasDocxMainRelationship(relationships)) {
      throw new InvalidDocxPackageError();
    }
    // Main document XML can be much larger than package metadata. Reuse the
    // upload ceiling instead of imposing the small metadata limit on it.
    const document = await readZipEntryBounded(documentPart, DOCX_MAX_BYTES);
    if (!hasDocxMainDocument(document)) {
      throw new InvalidDocxPackageError();
    }
    return true;
  } catch (error) {
    // Do not turn allocation failures or unexpected parser bugs into a claim
    // that the document is malformed. The existing process classifies resources.
    if (isAllocationFailure(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const invalidEncoding = error instanceof TypeError &&
      (error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA";
    // JSZip/pako report malformed or unsupported archives with ordinary errors.
    const invalidZip = /corrupted zip|end of data reached|can't find end of central directory|multi-volumes zip|encrypted zip|uncompressed data size mismatch|^invalid (?:block|stored|code|bit|literal|distance)|^incorrect (?:data|length)|^too many length/i.test(message);
    if (error instanceof InvalidDocxPackageError || invalidEncoding || invalidZip) return false;
    throw error;
  }
}
