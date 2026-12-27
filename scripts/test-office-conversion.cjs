// Run on stdin in a fresh backend image. See .github/workflows/docker-images.yml.
const assert = require("node:assert/strict");
const { chmod, mkdtemp, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const JSZip = require("jszip");
const { docxToPdf, officeFileToPdf } = require("./dist/lib/convert.js");
const { runIsolatedExtraction, stopExtractionProcess } = require("./dist/lib/extraction/isolated.js");
const { extractPdfText } = require("./dist/lib/pdfText.js");

function checkPdf(pdf) {
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(pdf.subarray(-32).toString().trimEnd().endsWith("%%EOF"));
}

// A presentation can link a file instead of embedding it. LibreOffice 7.4
// rendered linked OLE objects and linked picture fills into its output. Link files the converter's user can read, outside
// its working directory, and check that none of them reaches the output.
const CANARY = "MIKELINKEDCANARY";
const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
const XFRM = '<a:off x="457200" y="1371600"/><a:ext cx="3657600" cy="2286000"/>';

function rels(...targets) {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    targets.map(([type, target, external], i) =>
      `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${target}"${external ? ' TargetMode="External"' : ""}/>`).join("") +
    "</Relationships>";
}

// The markup PowerPoint writes for Insert > Object > Link to file, without a
// preview picture, and for a shape filled with a linked picture.
function linkedObject(id, rel) {
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Object ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm>${XFRM}</p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole">` +
    `<p:oleObj name="Document" r:id="${rel}" progId="Word.Document.12"><p:link updateAutomatic="1"/></p:oleObj>` +
    "</a:graphicData></a:graphic></p:graphicFrame>";
}

function linkingPresentation(canary) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    [["presentation", "presentation.main"], ["slideMasters/slideMaster1", "slideMaster"],
      ["slideLayouts/slideLayout1", "slideLayout"], ["slides/slide1", "slide"]]
      .map(([part, type]) => `<Override PartName="/ppt/${part}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.${type}+xml"/>`).join("") +
    "</Types>");
  zip.file("_rels/.rels", rels(["officeDocument", "ppt/presentation.xml"]));
  zip.file("ppt/presentation.xml", `<p:presentation ${P}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>');
  zip.file("ppt/_rels/presentation.xml.rels", rels(["slideMaster", "slideMasters/slideMaster1.xml"], ["slide", "slides/slide1.xml"]));
  zip.file("ppt/slideMasters/slideMaster1.xml", `<p:sldMaster ${P}><p:cSld><p:spTree>${TREE}</p:spTree></p:cSld>` +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>');
  zip.file("ppt/slideMasters/_rels/slideMaster1.xml.rels", rels(["slideLayout", "../slideLayouts/slideLayout1.xml"]));
  zip.file("ppt/slideLayouts/slideLayout1.xml", `<p:sldLayout ${P} type="blank"><p:cSld><p:spTree>${TREE}</p:spTree></p:cSld></p:sldLayout>`);
  zip.file("ppt/slideLayouts/_rels/slideLayout1.xml.rels", rels(["slideMaster", "../slideMasters/slideMaster1.xml"]));
  zip.file("ppt/slides/slide1.xml", `<p:sld ${P}><p:cSld><p:spTree>${TREE}` +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="457200" y="228600"/><a:ext cx="8229600" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    "<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Linked content check</a:t></a:r></a:p></p:txBody></p:sp>" +
    linkedObject(3, "rId2") + linkedObject(4, "rId3") +
    '<p:sp><p:nvSpPr><p:cNvPr id="5" name="Linked fill"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    `<p:spPr><a:xfrm>${XFRM.replace('x="457200"', 'x="4572000"')}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
    '<a:blipFill><a:blip r:link="rId4"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:spPr></p:sp>' +
    "</p:spTree></p:cSld></p:sld>");
  zip.file("ppt/slides/_rels/slide1.xml.rels", rels(
    ["slideLayout", "../slideLayouts/slideLayout1.xml"],
    ["oleObject", `file://${canary}/canary.txt`, true],
    ["oleObject", "file:///etc/passwd", true],
    ["image", `file://${canary}/canary.svg`, true],
  ));
  return zip.generateAsync({ type: "nodebuffer" });
}

async function checkLinkedFilesStayOut() {
  // Readable by the parser user, so only the converter's own policy keeps it out.
  const canary = await mkdtemp(join(tmpdir(), "mike-office-linked-"));
  try {
    await chmod(canary, 0o755);
    await writeFile(join(canary, "canary.txt"), `${CANARY}\n`, { mode: 0o644 });
    await writeFile(join(canary, "canary.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="80">' +
      `<text x="10" y="50" font-size="30">${CANARY}</text></svg>`, { mode: 0o644 });

    const source = join(canary, "linked.pptx");
    await writeFile(source, await linkingPresentation(canary));
    const pdf = await readFile(await officeFileToPdf(source, canary));
    checkPdf(pdf);
    const text = (await extractPdfText(Uint8Array.from(pdf).buffer)).replace(/\s+/g, "");
    assert.match(text, /Linkedcontentcheck/, "The presentation did not render");
    assert.doesNotMatch(text, new RegExp(CANARY), "A linked file's text reached the PDF");
    assert.doesNotMatch(text, /root:x?:?0:0/, "/etc/passwd reached the PDF");

  } finally {
    await rm(canary, { recursive: true, force: true });
  }
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "mike-office-test-"));
  try {
    const sample = new TextEncoder().encode("{\\rtf1\\ansi Mike conversion test}");
    const readsBack = async pdf => {
      checkPdf(pdf);
      const text = await extractPdfText(Uint8Array.from(pdf).buffer);
      assert.match(text.replace(/\s+/g, " "), /Mike conversion test/);
    };

    await readsBack(await docxToPdf(Buffer.from(sample)));
    const source = join(directory, "sample.doc");
    await writeFile(source, sample);
    const output = await officeFileToPdf(source, directory);
    assert.equal(output, join(directory, "sample.pdf"));
    await readsBack(await readFile(output));
    await checkLinkedFilesStayOut();

    // Exercise the real parent-to-parser transition and its memory limits.
    if (process.getuid() === 0) {
      try {
        const result = await runIsolatedExtraction("documentText", async () => sample.buffer, { fileType: "doc" });
        assert.match(result.text, /Mike conversion test/);
      } finally {
        await stopExtractionProcess();
      }
    }

    // A root backend converts in the image's jail, the parser outside it.
    // Only root can list the jail's directories.
    const jail = process.getuid() === 0 ? process.env.SOFFICE_JAIL_DIR : undefined;
    const scratchDirectories = [tmpdir(), ...(jail ? [join(jail, "var/tmp")] : [])];
    const socketDirectories = ["/tmp", ...(jail ? [join(jail, "tmp")] : [])];
    for (const scratch of scratchDirectories) {
      const leftovers = (await readdir(scratch)).filter(name => name.startsWith("mike-soffice-"));
      assert.deepEqual(leftovers, [], `Converter scratch directories remain in ${scratch} after conversion`);
    }
    for (const sockets of socketDirectories) {
      const left = (await readdir(sockets)).filter(name => name.startsWith("OSL_PIPE_"));
      assert.deepEqual(left, [], `Converter IPC sockets remain in ${sockets} after conversion`);
    }
    console.log(`Office conversion in memory, on disk and in the parser passed as uid ${process.getuid()}.`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// The idle parser unrefs its IPC channel. Keep Node alive until cleanup
// and the last assertions finish, and fail if shutdown never completes.
const deadline = setTimeout(() => {
  console.error("Timed out waiting for conversion and parser cleanup");
  process.exit(1);
}, 90_000);
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => clearTimeout(deadline));
