const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");

function verifiedAsset(bytes, asset) {
  if (bytes.length !== asset.size_bytes ||
      createHash("sha256").update(bytes).digest("hex") !== asset.content_hash) {
    throw new Error("A bundled skill asset failed its integrity check. Reinstall Mike.");
  }
}

// Input has passed the backend's canonical skill validation. Remove build
// machine paths so the artifact can be moved into any signed app bundle.
async function writeBundledSkills(document, destination) {
  await fs.rm(destination, { recursive: true, force: true });
  await fs.mkdir(path.join(destination, "assets"), { recursive: true });
  const skills = [];
  for (const skill of document.skills) {
    const assets = [];
    for (const asset of skill.assets) {
      const bytes = await fs.readFile(asset.temporary_path);
      verifiedAsset(bytes, asset);
      await fs.writeFile(path.join(destination, "assets", asset.content_hash), bytes);
      const { temporary_path, ...portable } = asset;
      assets.push(portable);
    }
    skills.push({ ...skill, assets });
  }
  await fs.writeFile(path.join(destination, "catalog.json"), JSON.stringify({
    format_version: 1,
    ...document,
    skills,
  }));
}

// Mirrors the backend skill sync's storage keys and atomic replacement RPC,
// using the app's own Postgres connection before any clients can access it.
// There are no network reads here, including on a fresh installation.
async function installBundledSkills({ client, backendDir, storageRoot }) {
  const directory = path.join(backendDir, "dist/skill-catalog");
  let document;
  try {
    document = JSON.parse(await fs.readFile(path.join(directory, "catalog.json"), "utf8"));
  } catch {
    throw new Error("The offline skill catalog is missing. Rebuild or reinstall Mike.");
  }
  if (document.format_version !== 1 || !/^[0-9a-f]{40}$/.test(document.source_commit) ||
      !Array.isArray(document.skills) || !document.skills.length) {
    throw new Error("The bundled skill catalog is invalid. Reinstall Mike.");
  }
  const installed = await client.query(
    "select count(*)::int as count from public.mike_skills where active and source_commit = $1",
    [document.source_commit],
  );
  if (installed.rows[0]?.count === document.skills.length) return;

  const skills = [];
  for (const skill of document.skills) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.skill_key) || !Array.isArray(skill.assets)) {
      throw new Error("The bundled skill entry is invalid. Reinstall Mike.");
    }
    const assets = [];
    for (const asset of skill.assets) {
      if (!/^[0-9a-f]{64}$/.test(asset.content_hash) || typeof asset.filename !== "string" ||
          !asset.filename || asset.filename.startsWith(".") || /[/\\\0]/.test(asset.filename)) {
        throw new Error("The bundled skill asset path is invalid. Reinstall Mike.");
      }
      const bytes = await fs.readFile(path.join(directory, "assets", asset.content_hash));
      verifiedAsset(bytes, asset);
      const storagePath = `mike-workflows/${skill.skill_key}/${asset.content_hash}/${asset.filename}`;
      const target = path.join(storageRoot, storagePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes);
      assets.push({ ...asset, storage_path: storagePath });
    }
    skills.push({ ...skill, assets });
  }
  await client.query("select public.replace_mike_skills($1::text, $2::jsonb)", [
    document.source_commit, JSON.stringify(skills),
  ]);
}

module.exports = { writeBundledSkills, installBundledSkills };
