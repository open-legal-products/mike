// Release-time network access only. The backend's existing importer validates
// the source archive; package its result and asset bytes for offline startup.
const fs = require("node:fs/promises");
const path = require("node:path");
const { writeBundledSkills } = require("../src/local/skills");

async function main() {
  const backend = path.resolve(__dirname, "../../backend");
  const { prepareSkillCatalog, removePreparedSkillCatalog, validateSkillCatalogDocument } =
    require(path.join(backend, "dist/lib/skillCatalogSource.js"));
  const prepared = await prepareSkillCatalog();
  try {
    const document = validateSkillCatalogDocument(JSON.parse(await fs.readFile(prepared.catalogPath, "utf8")));
    await writeBundledSkills(document, path.join(backend, "dist/skill-catalog"));
    console.log(`Bundled ${document.skills.length} skills at ${document.source_commit}`);
  } finally {
    await removePreparedSkillCatalog(prepared);
  }
}

main().catch((error) => {
  console.error("Could not bundle offline skills:", error.message);
  process.exitCode = 1;
});
