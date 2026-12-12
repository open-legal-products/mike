// Stable public API. Keep implementations in the topic files below.
export {
  type SkillRecord,
  type SkillMetadata,
  SKILL_CONTRIBUTIONS_ENABLED,
} from "./skills.types";
export {
  withSystemSkillAccess,
  withDatabaseSkill,
} from "./skills.serialization";
export {
  findSystemSkill,
  listSystemSkills,
  ensureDefaultsInstalled,
} from "./skills.catalog";
export {
  listSkills,
  listSkillsPage,
  getSkillFilterOptions,
  listSkillIds,
} from "./skills.listing";
export {
  createSkill,
  updateSkill,
  deleteSkill,
  getSkillDetail,
} from "./skills.crud";
export {
  submitOpenSourceSkill,
} from "./skills.submissions";
export {
  type SkillAssetFailure,
  parseAssetDocumentIds,
  listSkillAssets,
  copyDocumentsToSkillAssets,
  deleteSkillAsset,
} from "./skills.assets";
export {
  listSkillPeople,
  listSkillShares,
  deleteSkillShare,
  shareSkill,
} from "./skills.sharing";
export { type Db } from "../../lib/supabase";
export {
  listSkillAddons,
  loadSkillAddonAssetDisplay,
  getSkillAddon,
  importSkillAddon,
  type SkillAddonImportFailure,
} from "./skills.addons";
