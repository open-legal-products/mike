import { readFile } from "fs/promises";
import { contentTypeForDocumentType } from "./documentTypes";
import { storageEnabled, uploadFile } from "./storage";
import {
  prepareSkillCatalog,
  removePreparedSkillCatalog,
  validateSkillCatalogDocument,
  type SkillCatalogSourceOptions,
  type SkillCatalogSourceSkill,
} from "./skillCatalogSource";
import type { Db } from "./supabase";

export type SkillCatalogSyncResult = {
  skills: number;
  assets: number;
  sourceCommit: string;
};

function metadataWithoutTemporaryAssets(
  skill: SkillCatalogSourceSkill,
  assets: Array<{
    filename: string;
    file_type: string;
    storage_path: string;
    size_bytes: number;
    content_hash: string;
  }>,
) {
  const { assets: _assets, ...metadata } = skill;
  return { ...metadata, assets };
}

export async function syncSkillCatalog(
  db: Db,
  options: SkillCatalogSourceOptions = {},
): Promise<SkillCatalogSyncResult> {
  const prepared = await prepareSkillCatalog(options);
  try {
    const document = validateSkillCatalogDocument(
      JSON.parse(await readFile(prepared.catalogPath, "utf8")) as unknown,
    );
    let assetCount = 0;
    const databaseSkills = [];
    const hasAssets = document.skills.some(
      (skill) => skill.assets.length > 0,
    );
    if (hasAssets && !storageEnabled) {
      throw new Error(
        "Skill assets require configured S3-compatible storage",
      );
    }

    for (const skill of document.skills) {
      const databaseAssets = [];
      for (const asset of skill.assets) {
        if (storageEnabled) {
          const storagePath =
            `mike-workflows/${skill.skill_key}/` +
            `${asset.content_hash}/${asset.filename}`;
          const bytes = await readFile(asset.temporary_path);
          await uploadFile(
            storagePath,
            bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer,
            contentTypeForDocumentType(asset.file_type),
          );
          databaseAssets.push({
            filename: asset.filename,
            file_type: asset.file_type,
            storage_path: storagePath,
            size_bytes: asset.size_bytes,
            content_hash: asset.content_hash,
          });
          assetCount += 1;
        }
      }
      databaseSkills.push(
        metadataWithoutTemporaryAssets(skill, databaseAssets),
      );
    }

    const { error } = await db.rpc("replace_mike_skills", {
      p_source_commit: document.source_commit,
      p_skills: databaseSkills,
    });
    if (error) throw error;

    return {
      skills: databaseSkills.length,
      assets: assetCount,
      sourceCommit: document.source_commit,
    };
  } finally {
    await removePreparedSkillCatalog(prepared);
  }
}
