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

/**
 * Validates `xml` with `XMLValidator.validate` and strips ignored `<?...?>`
 * processing instructions and `<!--...-->` comments in a single O(N) pass
 * matching `XMLValidator`'s exact boundaries before `docxXmlParser.parse` runs:
 * - Valid PIs such as `<?p don't?><?p don't?>` or `<?app note="<!ENTITY x>"?>`
 *   and comments such as `<!-- <!ENTITY x> -->` are preserved as valid package
 *   XML while never reaching `OrderedObjParser`'s quote-skipping PI reader.
 * - CDATA sections (`<![CDATA[ ... ]]>`) remain intact.
 * - Every other `<!` markup declaration (`<!DOCTYPE`, `<!ENTITY`, `<!ATTLIST`,
 *   `<!ELEMENT`, conditional `<![...`, or non-space delimiter variants like
 *   `<!DOCTYPE/x>` / `<!ENTITY/x>`) and any raw `<` inside tag attributes are
 *   rejected.
 */
function sanitizeDocxXmlForParse(xml: string): string {
  if (XMLValidator.validate(xml) !== true) {
    throw new InvalidDocxPackageError();
  }

  const length = xml.length;
  let index = 0;
  let keepStart = 0;
  const segments: string[] = [];

  while (index < length) {
    const lt = xml.indexOf("<", index);
    if (lt === -1) break;
    if (lt + 1 >= length) throw new InvalidDocxPackageError();
    const next = xml.charCodeAt(lt + 1);

    if (next === 0x3f /* ? */) {
      const endPi = xml.indexOf("?>", lt + 2);
      if (endPi === -1) throw new InvalidDocxPackageError();
      if (lt > keepStart) segments.push(xml.slice(keepStart, lt));
      index = endPi + 2;
      keepStart = index;
      continue;
    }

    if (next === 0x21 /* ! */) {
      if (xml.startsWith("<!--", lt)) {
        const endComment = xml.indexOf("-->", lt + 4);
        if (endComment === -1) throw new InvalidDocxPackageError();
        if (lt > keepStart) segments.push(xml.slice(keepStart, lt));
        index = endComment + 3;
        keepStart = index;
        continue;
      }
      if (xml.startsWith("<![CDATA[", lt)) {
        const endCdata = xml.indexOf("]]>", lt + 9);
        if (endCdata === -1) throw new InvalidDocxPackageError();
        index = endCdata + 3;
        continue;
      }
      throw new InvalidDocxPackageError();
    }

    let cursor = lt + 1;
    let quote = 0;
    while (cursor < length) {
      const ch = xml.charCodeAt(cursor);
      if (quote !== 0) {
        if (ch === 0x3c /* < */) throw new InvalidDocxPackageError();
        if (ch === quote) quote = 0;
      } else if (ch === 0x22 /* " */ || ch === 0x27 /* ' */) {
        quote = ch;
      } else if (ch === 0x3e /* > */) {
        break;
      } else if (ch === 0x3c /* < */) {
        throw new InvalidDocxPackageError();
      }
      cursor += 1;
    }
    if (cursor >= length) throw new InvalidDocxPackageError();
    index = cursor + 1;
  }

  if (segments.length === 0 && keepStart === 0) return xml;
  if (keepStart < length) segments.push(xml.slice(keepStart));
  return segments.join("");
}

function parseDocxXml(xml: string): XmlElement {
  return docxXmlParser.parse(sanitizeDocxXmlForParse(xml)) as XmlElement;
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

function lastIndexOfZipSignature(view: DataView, signature: number): number {
  for (let pos = view.byteLength - 4; pos >= 0; pos -= 1) {
    if (view.getUint32(pos, true) === signature) {
      return pos;
    }
  }
  return -1;
}

/**
 * Counts the exact raw central-directory file records `JSZip.loadAsync` will
 * parse — matching JSZip 3.10.x's `lastIndexOfSignature` EOCD lookup (even when
 * trailing bytes follow EOCD), ZIP64 EOCD resolution, and `reader.zero`
 * archive-origin adjustment when bytes precede the archive — before `JSZip`
 * allocates entry objects or collapses duplicate filenames into `zip.files`.
 * Returns `false` when no valid EOCD exists so `JSZip.loadAsync` classifies
 * malformed/mocked inputs as before.
 */
function exceedsZipCentralDirectoryRecordLimit(
  bytes: ArrayBuffer,
  maxRecords: number,
): boolean {
  const totalLength = bytes.byteLength;
  if (totalLength < ZIP_EOCD_MIN_BYTES) return false;
  const view = new DataView(bytes);

  const eocdOffset = lastIndexOfZipSignature(view, ZIP_EOCD_SIGNATURE);
  if (eocdOffset === -1 || eocdOffset + ZIP_EOCD_MIN_BYTES > totalLength) {
    return false;
  }
  const zipCommentLength = view.getUint16(eocdOffset + 20, true);
  if (eocdOffset + ZIP_EOCD_MIN_BYTES + zipCommentLength > totalLength) {
    return false;
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const diskWithCentralDirStart = view.getUint16(eocdOffset + 6, true);
  let recordsOnDisk = view.getUint16(eocdOffset + 8, true);
  let declaredEntries = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  let zip64EndOfCentralSize = 0;

  const isZip64 =
    diskNumber === 0xffff ||
    diskWithCentralDirStart === 0xffff ||
    recordsOnDisk === 0xffff ||
    declaredEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff;

  if (isZip64) {
    const locatorOffset = lastIndexOfZipSignature(
      view,
      ZIP64_EOCD_LOCATOR_SIGNATURE,
    );
    if (locatorOffset === -1 || locatorOffset + 20 > totalLength) {
      return false;
    }
    const locatorDisksCount = view.getUint32(locatorOffset + 16, true);
    if (locatorDisksCount > 1) return true;
    const relOffsetBig = view.getBigUint64(locatorOffset + 8, true);
    // JSZip 3.10.x reads 8-byte fields with bitwise 32-bit shifts, discarding
    // the upper 32 bits; reject any locator offset outside the archive buffer
    // before fallback so a 2^32-wrapped locator cannot steer JSZip and this
    // precheck to different ZIP64 EOCD records.
    if (relOffsetBig + 4n > BigInt(totalLength)) {
      return true;
    }
    let zip64Offset = -1;
    if (view.getUint32(Number(relOffsetBig), true) === ZIP64_EOCD_SIGNATURE) {
      zip64Offset = Number(relOffsetBig);
    } else {
      zip64Offset = lastIndexOfZipSignature(view, ZIP64_EOCD_SIGNATURE);
    }
    if (zip64Offset === -1 || zip64Offset + 56 > totalLength) {
      return false;
    }

    const zip64SizeBig = view.getBigUint64(zip64Offset + 4, true);
    const recordsOnDiskBig = view.getBigUint64(zip64Offset + 24, true);
    const entriesBig = view.getBigUint64(zip64Offset + 32, true);
    const cdSizeBig = view.getBigUint64(zip64Offset + 40, true);
    const cdOffsetBig = view.getBigUint64(zip64Offset + 48, true);
    if (
      entriesBig > BigInt(maxRecords) ||
      recordsOnDiskBig > BigInt(maxRecords) ||
      zip64SizeBig > BigInt(totalLength) ||
      cdSizeBig > BigInt(totalLength) ||
      cdOffsetBig > BigInt(totalLength)
    ) {
      return true;
    }
    zip64EndOfCentralSize = Number(zip64SizeBig);
    recordsOnDisk = Number(recordsOnDiskBig);
    declaredEntries = Number(entriesBig);
    cdSize = Number(cdSizeBig);
    cdOffset = Number(cdOffsetBig);
  }

  if (declaredEntries > maxRecords || recordsOnDisk > maxRecords) return true;
  if (!isZip64 && (cdSize > totalLength || cdOffset > totalLength)) {
    return true;
  }

  let expectedEocdOffset = cdOffset + cdSize;
  if (isZip64) {
    expectedEocdOffset += 20 + 12 + zip64EndOfCentralSize;
  }
  const extraBytes = eocdOffset - expectedEocdOffset;
  if (extraBytes < 0) return false;
  const zero =
    extraBytes > 0 &&
    view.getUint32(eocdOffset, true) !== ZIP_CENTRAL_DIR_FILE_SIGNATURE
      ? extraBytes
      : 0;

  let cursor = zero + cdOffset;
  if (cursor < 0 || cursor > totalLength) return false;

  let walkedRecords = 0;
  while (cursor + 46 <= totalLength) {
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
