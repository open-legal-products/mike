// Runs inside the backend image, as the image's own user (the docker-images
// workflow mounts it like docker/storage-cors.mjs). Checks that the backend
// is not root, that a real DOCX converts to PDF and is parsed, and that
// LibreOffice and the parser run as the parser user, which the backend can
// neither signal nor inspect, and that LibreOffice runs under the Office
// launcher's seccomp filter.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Document, Packer, Paragraph } = require("/app/node_modules/docx");
const { docxToPdf } = require("/app/dist/lib/convert.js");
const { runIsolatedExtraction, stopExtractionProcess } = require("/app/dist/lib/extraction/isolated.js");

const PARSER_ID = Number(process.env.EXTRACTION_USER_ID);
const seen = new Map();

function status(pid) {
  const text = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const field = (name) => text.match(new RegExp(`^${name}:[ \\t]*(.*)$`, "m"))?.[1].trim();
  return { uid: field("Uid"), gid: field("Gid"), groups: field("Groups"), noNewPrivs: field("NoNewPrivs"), filters: Number(field("Seccomp_filters")) };
}

// What runs while a conversion or parse is under way.
function watch() {
  const timer = setInterval(() => {
    for (const pid of fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      try {
        const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        // argv[0]: the launcher names soffice.bin as an argument before it
        // applies its limits and becomes it.
        const name = command[0].endsWith("soffice.bin") ? "soffice.bin"
          : command.some((arg) => arg.endsWith("extraction/process.js")) ? "parser" : null;
        if (name && !seen.has(pid)) seen.set(pid, { name, ...status(pid) });
      } catch {
        // Gone already.
      }
    }
  }, 10);
  return () => clearInterval(timer);
}

async function main() {
  assert.notEqual(process.getuid(), 0, "the backend runs as root");
  assert.notEqual(process.getuid(), PARSER_ID, "the backend runs as the parser user");
  assert.ok(process.getgroups().includes(PARSER_ID), "the backend is not in the parser user's group");

  const docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("Mike conversion test")] }] }));
  const stop = watch();
  try {
    const pdf = await docxToPdf(docx);
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-", "the conversion did not produce a PDF");

    const text = await runIsolatedExtraction("documentText", async () => Uint8Array.from(docx).buffer, { fileType: "docx" });
    assert.match(text.text, /Mike conversion test/);
    // Converted by the backend in the jail, then read by the parser.
    const legacy = await runIsolatedExtraction("legacyOfficeText", async () => Uint8Array.from(Buffer.from("{\\rtf1 Mike legacy test}")).buffer);
    assert.match(legacy, /Mike legacy test/);

    // The warm parser: the backend may neither signal nor inspect it.
    const parser = [...seen].find(([, process]) => process.name === "parser");
    assert.ok(parser, "no parser process was seen");
    assert.throws(() => process.kill(Number(parser[0]), 0), { code: "EPERM" });
    assert.throws(() => fs.readFileSync(`/proc/${parser[0]}/environ`), { code: "EACCES" });
  } finally {
    stop();
    // The idle parser no longer holds the event loop open; this does until it is gone.
    const alive = setInterval(() => {}, 1_000);
    await stopExtractionProcess();
    clearInterval(alive);
  }

  const names = [...seen.values()].map(({ name }) => name);
  assert.ok(names.includes("soffice.bin"), "no LibreOffice process was seen");
  for (const [pid, child] of seen) {
    const ids = `${PARSER_ID}\t${PARSER_ID}\t${PARSER_ID}\t${PARSER_ID}`;
    assert.deepEqual([child.uid, child.gid, child.groups, child.noNewPrivs], [ids, ids, "", "1"], `${child.name} (${pid})`);
    // The container runtime may install a filter of its own; the launcher adds one more.
    if (child.name === "soffice.bin") assert.ok(child.filters > status(process.pid).filters, `soffice.bin (${pid}) has no seccomp filter of the launcher's`);
  }
  assert.deepEqual(fs.readdirSync(require("node:os").tmpdir()).filter((name) => name.startsWith("mike-")), [], "a workspace was left behind");
  console.log(`The backend ran as uid ${process.getuid()}; ${[...new Set(names)].join(" and ")} as uid ${PARSER_ID}.`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
