// Run on stdin in a fresh backend image with MIKE_TEST_SECRET set: as the
// image's user, which starts the parser through the setuid helper, and as
// root (user "0"), which starts it itself. See
// .github/workflows/docker-images.yml.
//
// A Google Drive PDF or DOCX is parsed by the parser user, which cannot read
// the backend's environment (its secrets) from /proc.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const JSZip = require("jszip");
const { extractGoogleDriveBinary } = require("./dist/lib/integrations/googleDriveExtract.js");
const { stopExtractionProcess } = require("./dist/lib/extraction/isolated.js");

const PARSER = 10001;
const SECRET = process.env.MIKE_TEST_SECRET;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function pdf(text) {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.7\n";
  const offsets = [];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += "xref\n0 6\n0000000000 65535 f \n";
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return Buffer.from(`${out}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

function docx(text) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

/** The processes this one started: pid and real/effective/saved/filesystem ids. */
function children() {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      if (Number(/^PPid:\s+(\d+)/m.exec(status)[1]) !== process.pid) return [];
      const ids = (field) => new RegExp(`^${field}:[ \\t]*(.*)$`, "m").exec(status)[1].trim().split(/\s+/).filter(Boolean).map(Number);
      return [{ pid, uids: ids("Uid"), gids: ids("Gid"), groups: ids("Groups") }];
    } catch { return []; }
  });
}

/** Read a process's environment as `user`. */
function readEnvironAs(user, pid) {
  return spawnSync(process.execPath, ["-e", `process.stdout.write(require("node:fs").readFileSync("/proc/${pid}/environ"))`],
    { uid: user, gid: user, env: {}, encoding: "utf8" });
}
const readBackendEnvironAs = (user) => readEnvironAs(user, process.pid);

// An idle parser does not keep the process alive, so hold it open until the
// last check, and pass only by reaching it.
process.exitCode = 1;
const alive = setInterval(() => {}, 1000);

// Only root can start a process as another user to look from its side.
const root = process.getuid() === 0;

(async () => {
  if (!root) {
    assert.notEqual(process.getuid(), PARSER, "the backend runs as the parser user");
    assert.ok(process.getgroups().includes(PARSER), "the backend is not in the parser user's group");
    assert.ok(process.env.MIKE_PARSER_HELPER, "no helper to start the parser with");
  }
  assert.equal(process.env.EXTRACTION_USER_ID, String(PARSER));
  assert.ok(SECRET && SECRET.length >= 16, "pass -e MIKE_TEST_SECRET");
  // The secret is there to be read: by this process and by any other root one.
  assert.ok(readFileSync(`/proc/${process.pid}/environ`, "utf8").includes(SECRET));
  if (root) {
    const asRoot = readBackendEnvironAs(0);
    assert.equal(asRoot.status, 0, asRoot.stderr);
    assert.ok(asRoot.stdout.includes(SECRET));
  }

  // Only root can read the downloaded file, as in production: the bytes reach
  // the parser over its channel, not by path.
  const directory = mkdtempSync(join(tmpdir(), "drive-user-test-"));
  const files = [
    ["file.pdf", pdf("MIKE339 payment 17 days"), "application/pdf", "payment 17 days"],
    ["file.docx", await docx("MIKE339 liability cap"), DOCX, "liability cap"],
  ];
  for (const [name, bytes, mimeType, expected] of files) {
    const filename = join(directory, name);
    writeFileSync(filename, bytes, { mode: 0o600 });
    assert.equal(children().length, name === "file.pdf" ? 0 : 1);
    const text = await extractGoogleDriveBinary(filename, mimeType, 60_000);
    assert.ok(text.includes(expected), text);

    // The parser that just read it stays warm: look at what it is.
    const started = children();
    assert.equal(started.length, 1, JSON.stringify(started.map(({ pid, uids }) => ({ pid, uids }))));
    const [parser] = started;
    assert.deepEqual(parser.uids, [PARSER, PARSER, PARSER, PARSER]);
    assert.deepEqual(parser.gids, [PARSER, PARSER, PARSER, PARSER]);
    assert.deepEqual(parser.groups.filter((group) => group !== PARSER), []);
    if (root) {
      // Its own environment, read as its own user (root lacks CAP_SYS_PTRACE here).
      const environ = readEnvironAs(PARSER, parser.pid);
      assert.equal(environ.status, 0, environ.stderr);
      assert.ok(environ.stdout.includes("TMPDIR="), environ.stdout);
      assert.ok(!environ.stdout.includes(SECRET), "the parser was started with the secret");
    } else {
      // Another user's: the backend cannot read it either.
      assert.throws(() => readFileSync(`/proc/${parser.pid}/environ`), { code: "EACCES" });
    }
  }

  if (root) {
    // What a file that took over the parser could do: nothing, as that user.
    const asParser = readBackendEnvironAs(PARSER);
    assert.notEqual(asParser.status, 0);
    assert.match(asParser.stderr, /EACCES/);
    assert.ok(!asParser.stdout.includes(SECRET));
  }

  await stopExtractionProcess();
  assert.equal(children().length, 0);
  console.log("drive extraction as uid", process.getuid(), "- parser user", PARSER, root ? "cannot read the backend environment" : "is another user, out of the backend's reach");
  process.exitCode = 0;
})().catch((error) => console.error(error)).finally(() => clearInterval(alive));
