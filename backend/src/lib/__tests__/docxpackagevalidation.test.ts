import { afterEach, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { Document, Packer, Paragraph } from "docx";
import { validateDocxPackage } from "../docxpackagevalidation";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["[Content_Types].xml", 256 * 1024],
  ["_rels/.rels", 256 * 1024],
  ["word/document.xml", 100 * 1024 * 1024],
] as const)("retains the declared %s ceiling without decompressing the entry", async (part, ceiling) => {
  const bytes = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("Ordinary file")] }] }));
  const zip = await JSZip.loadAsync(bytes);
  const entry = zip.file(part)!;
  const data = (entry as JSZip.JSZipObject & { _data: { uncompressedSize: number } })._data;
  data.uncompressedSize = ceiling + 1; // Metadata only; no large allocation or input.
  const stream = vi.spyOn(entry as JSZip.JSZipObject & { internalStream(type: string): unknown }, "internalStream").mockImplementation(() => { throw new Error("declared size was ignored"); });
  vi.spyOn(JSZip, "loadAsync").mockResolvedValueOnce(zip);
  await expect(validateDocxPackage(Uint8Array.from(bytes).buffer)).resolves.toBe(false);
  expect(stream).not.toHaveBeenCalled();
});

it.each(["", "not a ZIP", "PK\u0003\u0004truncated"])("returns false for known malformed archive bytes: %s", async (content) => {
  await expect(validateDocxPackage(new TextEncoder().encode(content).buffer)).resolves.toBe(false);
});

it.each([
  new RangeError("Array buffer allocation failed"),
  new Error("ENOMEM"),
  new Error("unexpected parser failure"),
])("does not classify infrastructure failures as malformed packages: %s", async (error) => {
  vi.spyOn(JSZip, "loadAsync").mockRejectedValueOnce(error);
  await expect(validateDocxPackage(new ArrayBuffer(0))).rejects.toBe(error);
});

it("preserves allocation failures emitted by a ZIP entry stream", async () => {
  const error = new RangeError("Invalid string length");
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  const stream = {
    on(name: string, listener: (...args: unknown[]) => void) { listeners[name] = listener; return stream; },
    resume() { listeners.error!(error); },
    pause() {},
  };
  vi.spyOn(JSZip, "loadAsync").mockResolvedValueOnce({
    file: () => ({ _data: { uncompressedSize: 1 }, internalStream: () => stream }),
  } as unknown as JSZip);
  await expect(validateDocxPackage(new ArrayBuffer(0))).rejects.toBe(error);
});

it("accepts a package whose entries use Windows backslash separators", async () => {
  const bytes = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("Old Word")] }] }));
  const source = await JSZip.loadAsync(bytes);
  const renamed = new JSZip();
  for (const entry of Object.values(source.files).filter((file) => !file.dir)) {
    renamed.file(entry.name.replaceAll("/", "\\"), await entry.async("nodebuffer"));
  }
  const archive = await renamed.generateAsync({ type: "uint8array" });
  expect(Object.keys((await JSZip.loadAsync(archive)).files)).toContain("word\\document.xml");
  await expect(validateDocxPackage(archive.slice().buffer)).resolves.toBe(true);
});

it("rejects <!DOCTYPE and <!ENTITY declarations (including non-space delimiters and PI-comment spoofing) while allowing literal text in comments, CDATA, and PIs", async () => {
  const baseBytes = await Packer.toBuffer(
    new Document({ sections: [{ children: [new Paragraph("Clause body")] }] }),
  );
  const baseZip = await JSZip.loadAsync(baseBytes);
  const originalDocXml = await baseZip.file("word/document.xml")!.async("string");
  expect(originalDocXml).toContain("<w:body>");

  for (const forbiddenPayload of [
    '<w:body><!ENTITY x "boom">',
    '<w:body><!ENTITY/x "boom">',
    '<w:body><!DOCTYPE/x>',
    '<w:body><?x <!-- ?><!DOCTYPE d><!-- -->',
    '<w:body><w:p note="<!--"><!DOCTYPE d><!-- --></w:p>',
  ]) {
    const mutatedZip = await JSZip.loadAsync(baseBytes);
    mutatedZip.file(
      "word/document.xml",
      originalDocXml.replace("<w:body>", forbiddenPayload),
    );
    const archive = await mutatedZip.generateAsync({ type: "uint8array" });
    await expect(validateDocxPackage(archive.slice().buffer)).resolves.toBe(
      false,
    );
  }

  // Literal <!ENTITY ...> inside an XML comment, CDATA section, or processing
  // instruction — as well as PIs with unmatched apostrophes like `don't` — remain valid.
  const literalZip = await JSZip.loadAsync(baseBytes);
  literalZip.file(
    "word/document.xml",
    originalDocXml
      .replace(
        "<w:body>",
        `<w:body><?p don't?><?p don't?><?app note="<!ENTITY x>"?>` +
          '<!-- <!ENTITY x "comment"> -->',
      )
      .replace("</w:t>", '<![CDATA[<!ENTITY x "cdata">]]></w:t>'),
  );
  const literalArchive = await literalZip.generateAsync({ type: "uint8array" });
  await expect(validateDocxPackage(literalArchive.slice().buffer)).resolves.toBe(
    true,
  );
});

function buildZipWithTotalRawRecords(
  validZipBytes: Uint8Array,
  targetTotalRecords: number,
  options?: { duplicateName?: string; zip64?: boolean },
): Uint8Array {
  const duplicateName = options?.duplicateName ?? "pad.bin";
  const view = new DataView(
    validZipBytes.buffer,
    validZipBytes.byteOffset,
    validZipBytes.byteLength,
  );
  let eocdOffset = -1;
  for (let pos = validZipBytes.byteLength - 22; pos >= 0; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("EOCD not found");

  const existingEntries = view.getUint16(eocdOffset + 10, true);
  const extraDuplicateRecords = Math.max(0, targetTotalRecords - existingEntries);
  const existingCdSize = view.getUint32(eocdOffset + 12, true);
  const existingCdOffset = view.getUint32(eocdOffset + 16, true);
  const nameBytes = Buffer.from(duplicateName, "utf8");

  // Local file header for an empty stored entry (30 + nameLen bytes) at offset existingCdOffset
  const localHeader = Buffer.alloc(30 + nameBytes.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(localHeader, 30);

  // One central-directory record template pointing to that local header
  const cdRecord = Buffer.alloc(46 + nameBytes.length);
  cdRecord.writeUInt32LE(0x02014b50, 0);
  cdRecord.writeUInt16LE(20, 4);
  cdRecord.writeUInt16LE(20, 6);
  cdRecord.writeUInt16LE(nameBytes.length, 28);
  cdRecord.writeUInt32LE(existingCdOffset, 42);
  nameBytes.copy(cdRecord, 46);

  const extraCd = Buffer.concat(
    Array.from({ length: extraDuplicateRecords }, () => cdRecord),
  );
  const newCdOffset = existingCdOffset + localHeader.length;
  const newCdSize = existingCdSize + extraCd.length;
  const totalEntries = existingEntries + extraDuplicateRecords;

  const zip64Trailers: Buffer[] = [];
  if (options?.zip64) {
    const zip64EocdOffset = newCdOffset + newCdSize;
    const zip64Eocd = Buffer.alloc(56);
    zip64Eocd.writeUInt32LE(0x06064b50, 0);
    zip64Eocd.writeBigUInt64LE(44n, 4);
    zip64Eocd.writeUInt16LE(45, 12);
    zip64Eocd.writeUInt16LE(45, 14);
    zip64Eocd.writeBigUInt64LE(BigInt(totalEntries), 24);
    zip64Eocd.writeBigUInt64LE(BigInt(totalEntries), 32);
    zip64Eocd.writeBigUInt64LE(BigInt(newCdSize), 40);
    zip64Eocd.writeBigUInt64LE(BigInt(newCdOffset), 48);

    const zip64Locator = Buffer.alloc(20);
    zip64Locator.writeUInt32LE(0x07064b50, 0);
    zip64Locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
    zip64Locator.writeUInt32LE(1, 16);
    zip64Trailers.push(zip64Eocd, zip64Locator);
  }

  const newEocd = Buffer.alloc(22);
  newEocd.writeUInt32LE(0x06054b50, 0);
  const eocdEntries = options?.zip64 ? 0xffff : Math.min(totalEntries, 0xffff);
  newEocd.writeUInt16LE(eocdEntries, 8);
  newEocd.writeUInt16LE(eocdEntries, 10);
  newEocd.writeUInt32LE(options?.zip64 ? 0xffffffff : newCdSize, 12);
  newEocd.writeUInt32LE(options?.zip64 ? 0xffffffff : newCdOffset, 16);

  return new Uint8Array(
    Buffer.concat([
      Buffer.from(validZipBytes.subarray(0, existingCdOffset)),
      localHeader,
      Buffer.from(
        validZipBytes.subarray(existingCdOffset, existingCdOffset + existingCdSize),
      ),
      extraCd,
      ...zip64Trailers,
      newEocd,
    ]),
  );
}

it("enforces the 2,500 raw central-directory record cap before JSZip.loadAsync, including duplicate names and ZIP64", async () => {
  const baseBytes = await Packer.toBuffer(
    new Document({ sections: [{ children: [new Paragraph("Entry cap check")] }] }),
  );
  const baseZip = await JSZip.loadAsync(baseBytes);
  const minimal = new JSZip();
  for (const required of ["[Content_Types].xml", "_rels/.rels", "word/document.xml"]) {
    minimal.file(required, await baseZip.file(required)!.async("nodebuffer"));
  }
  const minimalBytes = await minimal.generateAsync({ type: "uint8array" });

  // Exactly 2,500 raw central-directory records (duplicate "pad.bin" entries) -> accepted
  const atLimit = buildZipWithTotalRawRecords(minimalBytes, 2_500);
  await expect(validateDocxPackage(atLimit.slice().buffer)).resolves.toBe(true);

  // 2,501 raw central-directory records with duplicate "pad.bin" names
  // (collapses to only 6 unique keys in JSZip!) -> rejected BEFORE JSZip.loadAsync
  const overLimit = buildZipWithTotalRawRecords(minimalBytes, 2_501);
  const loadSpy = vi.spyOn(JSZip, "loadAsync");
  await expect(validateDocxPackage(overLimit.slice().buffer)).resolves.toBe(false);
  expect(loadSpy).not.toHaveBeenCalled();

  // ZIP64 EOCD declaring 2,501 raw records -> rejected BEFORE JSZip.loadAsync
  const zip64OverLimit = buildZipWithTotalRawRecords(minimalBytes, 2_501, {
    zip64: true,
  });
  await expect(validateDocxPackage(zip64OverLimit.slice().buffer)).resolves.toBe(
    false,
  );
  expect(loadSpy).not.toHaveBeenCalled();

  // Prepended byte before a valid 2,500-record ZIP64 archive -> locator fallback still accepts it,
  // while a 2,501-record prepended ZIP64 archive is still rejected BEFORE JSZip.loadAsync
  const zip64AtLimit = buildZipWithTotalRawRecords(minimalBytes, 2_500, {
    zip64: true,
  });
  const prependedZip64AtLimit = Buffer.concat([
    Buffer.from([0x58]),
    Buffer.from(zip64AtLimit),
  ]);
  await expect(
    validateDocxPackage(
      prependedZip64AtLimit.buffer.slice(
        prependedZip64AtLimit.byteOffset,
        prependedZip64AtLimit.byteOffset + prependedZip64AtLimit.byteLength,
      ),
    ),
  ).resolves.toBe(true);
  loadSpy.mockClear();

  // 2^32-wrapped ZIP64 locator + decoy ZIP64 EOCD in ZIP comment -> rejected BEFORE JSZip.loadAsync
  const realZip64Offset = zip64OverLimit.byteLength - 22 - 20 - 56;
  const decoyZip64Eocd = Buffer.alloc(56);
  decoyZip64Eocd.writeUInt32LE(0x06064b50, 0);
  decoyZip64Eocd.writeBigUInt64LE(44n, 4);
  decoyZip64Eocd.writeBigUInt64LE(1n, 24);
  decoyZip64Eocd.writeBigUInt64LE(1n, 32);
  decoyZip64Eocd.writeBigUInt64LE(0n, 40);
  decoyZip64Eocd.writeBigUInt64LE(0n, 48);

  const wrappedLocator = Buffer.alloc(20);
  wrappedLocator.writeUInt32LE(0x07064b50, 0);
  wrappedLocator.writeBigUInt64LE((1n << 32n) + BigInt(realZip64Offset), 8);
  wrappedLocator.writeUInt32LE(1, 16);

  const commentPayload = Buffer.concat([decoyZip64Eocd, wrappedLocator]);
  const wrappedArchive = Buffer.concat([
    Buffer.from(zip64OverLimit),
    commentPayload,
  ]);
  wrappedArchive.writeUInt16LE(
    commentPayload.length,
    zip64OverLimit.byteLength - 2,
  );
  await expect(
    validateDocxPackage(
      wrappedArchive.buffer.slice(
        wrappedArchive.byteOffset,
        wrappedArchive.byteOffset + wrappedArchive.byteLength,
      ),
    ),
  ).resolves.toBe(false);
  expect(loadSpy).not.toHaveBeenCalled();

  // ZIP64 locator disksCount values > 1 (including 0x80000000..0xFFFFFFFF, which JSZip reads as negative signed int32) -> rejected BEFORE JSZip.loadAsync
  for (const badDisksCount of [2, 0x80000000, 0xffffffff]) {
    const zip64BadDisks = Buffer.from(zip64OverLimit);
    const locatorPos = zip64BadDisks.length - 22 - 20;
    zip64BadDisks.writeUInt32LE(badDisksCount, locatorPos + 16);
    await expect(
      validateDocxPackage(
        zip64BadDisks.buffer.slice(
          zip64BadDisks.byteOffset,
          zip64BadDisks.byteOffset + zip64BadDisks.byteLength,
        ),
      ),
    ).resolves.toBe(false);
    expect(loadSpy).not.toHaveBeenCalled();
  }

  // Non-ZIP64 EOCD with signed-negative 32-bit cdSize (0xffffff00 -> -256 in JSZip) and 2,501 central-directory records placed after EOCD -> rejected BEFORE JSZip.loadAsync
  const overLimitBuf = Buffer.from(overLimit);
  const overEocdPos = overLimitBuf.length - 22;
  const overCdSize = overLimitBuf.readUInt32LE(overEocdPos + 12);
  const overCdOffset = overLimitBuf.readUInt32LE(overEocdPos + 16);
  const localSection = overLimitBuf.subarray(0, overCdOffset);
  const cdSection = overLimitBuf.subarray(overCdOffset, overCdOffset + overCdSize);
  const earlyEocdOffset = localSection.length;
  const postEocdCdOffset = earlyEocdOffset + 256; // postEocdCdOffset + (-256) === earlyEocdOffset in JSZip
  const postEocdArchive = Buffer.alloc(postEocdCdOffset + cdSection.length + 4);
  localSection.copy(postEocdArchive, 0);
  postEocdArchive.writeUInt32LE(0x06054b50, earlyEocdOffset);
  postEocdArchive.writeUInt16LE(1, earlyEocdOffset + 8);
  postEocdArchive.writeUInt16LE(1, earlyEocdOffset + 10);
  postEocdArchive.writeUInt32LE(0xffffff00, earlyEocdOffset + 12);
  postEocdArchive.writeUInt32LE(postEocdCdOffset, earlyEocdOffset + 16);
  cdSection.copy(postEocdArchive, postEocdCdOffset);
  await expect(
    validateDocxPackage(
      postEocdArchive.buffer.slice(
        postEocdArchive.byteOffset,
        postEocdArchive.byteOffset + postEocdArchive.byteLength,
      ),
    ),
  ).resolves.toBe(false);
  expect(loadSpy).not.toHaveBeenCalled();

  // Trailing byte appended after EOCD on a 2,501-record archive -> still rejected BEFORE JSZip.loadAsync
  const withTrailingByte = Buffer.concat([
    Buffer.from(overLimit),
    Buffer.from([0x00]),
  ]);
  await expect(
    validateDocxPackage(
      withTrailingByte.buffer.slice(
        withTrailingByte.byteOffset,
        withTrailingByte.byteOffset + withTrailingByte.byteLength,
      ),
    ),
  ).resolves.toBe(false);
  expect(loadSpy).not.toHaveBeenCalled();

  // Prepended byte before a 2,501-record archive whose EOCD count lies and claims 4 ->
  // origin-adjusted directory walk still counts all 2,501 records and rejects BEFORE JSZip.loadAsync
  const spoofedEocd = Buffer.from(overLimit);
  spoofedEocd.writeUInt16LE(4, spoofedEocd.length - 22 + 8);
  spoofedEocd.writeUInt16LE(4, spoofedEocd.length - 22 + 10);
  const withPrependedByte = Buffer.concat([Buffer.from([0x58]), spoofedEocd]);
  await expect(
    validateDocxPackage(
      withPrependedByte.buffer.slice(
        withPrependedByte.byteOffset,
        withPrependedByte.byteOffset + withPrependedByte.byteLength,
      ),
    ),
  ).resolves.toBe(false);
  expect(loadSpy).not.toHaveBeenCalled();
});
