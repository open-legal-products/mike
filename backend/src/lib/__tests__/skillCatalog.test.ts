import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  catalogKeyFromSkillId,
  catalogSkillId,
  catalogSkillToLegacy,
  ensureDefaultSkills,
  resetEnsuredDefaultUsersForTests,
  type SkillCatalogRow,
} from "../skillCatalog";

const CATALOG_ROW: SkillCatalogRow = {
  id: "catalog-1",
  skill_key: "proofread",
  distribution: "default",
  version: "1.0.0",
  title: "Proofread",
  description: "Proofread a document.",
  type: "assistant",
  prompt_md: "# Proofread\n\nCheck the document.",
  columns_config: null,
  contributors: [
    {
      name: "Mike",
      organisation: null,
      role: null,
      linkedin: null,
    },
  ],
  language: "English",
  practice: "General Transactions",
  jurisdictions: ["General"],
  pack_key: null,
  pack_title: null,
  pack_description: null,
  pack_version: null,
  source_commit: "a".repeat(40),
  content_hash: "b".repeat(64),
  active: true,
  created_at: "2026-08-23T00:00:00.000Z",
  updated_at: "2026-08-23T00:00:00.000Z",
};

describe("skill catalog identifiers", () => {
  it("maps stable catalog keys to legacy builtin ids and back", () => {
    expect(catalogSkillId("proofread")).toBe("builtin-proofread");
    expect(catalogKeyFromSkillId("builtin-proofread")).toBe("proofread");
    expect(catalogKeyFromSkillId("proofread")).toBeNull();
    expect(catalogKeyFromSkillId("builtin-../proofread")).toBeNull();
  });

  it("preserves the compatibility response without embedding asset bytes", () => {
    expect(catalogSkillToLegacy(CATALOG_ROW)).toEqual(
      expect.objectContaining({
        id: "builtin-proofread",
        user_id: null,
        is_system: true,
        metadata: expect.objectContaining({
          name: "proofread",
          title: "Proofread",
          type: "assistant",
        }),
        skill_md: CATALOG_ROW.prompt_md,
        assets: [],
      }),
    );
  });
});

describe("ensureDefaultSkills request-path cost", () => {
  beforeEach(() => resetEnsuredDefaultUsersForTests());

  it("asks Postgres to install catalog defaults once per user per process", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 5, error: null });
    const db = { rpc } as never;

    await expect(ensureDefaultSkills("user-1", db)).resolves.toBe(5);
    await expect(ensureDefaultSkills("user-1", db)).resolves.toBe(0);
    await expect(ensureDefaultSkills("user-2", db)).resolves.toBe(5);

    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenCalledWith("install_missing_default_skills", {
      p_user_id: "user-1",
    });
  });

  it("retries after a failed install instead of caching the failure", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: null, error: new Error("db down") })
      .mockResolvedValue({ data: 5, error: null });
    const db = { rpc } as never;

    await expect(ensureDefaultSkills("user-1", db)).rejects.toThrow(
      "db down",
    );
    await expect(ensureDefaultSkills("user-1", db)).resolves.toBe(5);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
