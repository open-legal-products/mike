// Stands in for the assistant in e2e/folder.e2e.mjs: makes a Word document,
// and proposes tracked changes to one the way the chat's edit tool does,
// through the backend's own code and database, without a model. It runs with
// the environment the backend was started with.
//
//   node e2e/propose-edit.cjs make <file.docx> <paragraph>...
//   node e2e/propose-edit.cjs propose <documentId> '<edits as JSON>'

const fs = require("node:fs");
const path = require("node:path");

const backend = path.resolve(__dirname, "../../backend");
const built = (file) => require(path.join(backend, "dist", file));

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "make") {
    const [file, ...paragraphs] = rest;
    const { Document, Packer, Paragraph } = require(require.resolve("docx", { paths: [backend] }));
    const document = new Document({
      sections: [{ children: paragraphs.map((text) => new Paragraph(text)) }],
    });
    fs.writeFileSync(file, await Packer.toBuffer(document));
    return;
  }
  if (mode === "propose") {
    const [documentId, edits] = rest;
    const { createServerSupabase } = built("lib/supabase.js");
    const { applyTrackedEditsToDocument } = built("modules/documents/documents.service.js");
    const db = createServerSupabase();
    const { data } = await db.from("documents").select("user_id").eq("id", documentId).single();
    const result = await applyTrackedEditsToDocument({
      documentId,
      userId: data.user_id,
      edits: JSON.parse(edits),
      db,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error(`unknown mode: ${mode}`);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
