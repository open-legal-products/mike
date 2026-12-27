import { describe, expect, it } from "vitest";
import {
  normalizeSkillName,
  skillNameFromSkillMd,
} from "../skills.name";

describe("normalizeSkillName", () => {
  it("accepts lowercase skill names", () => {
    expect(normalizeSkillName(" contract-intake ")).toBe(
      "contract-intake",
    );
  });

  it("rejects invalid skill names", () => {
    expect(normalizeSkillName("/contract-intake")).toBeNull();
    expect(normalizeSkillName("Contract Intake")).toBeNull();
  });
});

describe("skillNameFromSkillMd", () => {
  it("reads name from skill frontmatter", () => {
    expect(
      skillNameFromSkillMd(`---
name: contract-intake
metadata:
  mike-display-name: "Contract Intake"
---
# Contract Intake`),
    ).toBe("contract-intake");
  });

  it("ignores a name nested inside metadata", () => {
    expect(
      skillNameFromSkillMd(`---
metadata:
  name: contract-intake
  mike-display-name: "Contract Intake"
---`),
    ).toBeNull();
  });
});
