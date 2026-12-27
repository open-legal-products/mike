import { describe, expect, it } from "vitest";
import type { Skill } from "../shared/types";
import {
    exactSlashSkill,
    matchingSlashSkills,
    slashCommandQuery,
    withoutSlashCommand,
    skillSlashCommand,
} from "./skillSlashCommands";

const skill = {
    id: "skill-1",
    metadata: {
        name: "ignored-machine-name",
        title: "Contract Intake",
    },
} as Skill;

describe("skill slash commands", () => {
    it("derives the command from the skill title", () => {
        expect(skillSlashCommand(skill)).toBe("/contract-intake");
    });

    it("strips punctuation and replaces whitespace with hyphens", () => {
        const titledSkill = {
            ...skill,
            metadata: {
                ...skill.metadata,
                title: "  Contract & Intake   2026!  ",
            },
        } as Skill;

        expect(skillSlashCommand(titledSkill)).toBe(
            "/contract-intake-2026",
        );
    });

    it("preserves and normalizes hyphens in the skill title", () => {
        const titledSkill = {
            ...skill,
            metadata: {
                ...skill.metadata,
                title: "Pre-Merger - Review",
            },
        } as Skill;

        expect(skillSlashCommand(titledSkill)).toBe(
            "/pre-merger-review",
        );
    });

    it("supports alphabetical and numeric characters outside ASCII", () => {
        const titledSkill = {
            ...skill,
            metadata: {
                ...skill.metadata,
                title: "Révision 合同 2",
            },
        } as Skill;

        expect(skillSlashCommand(titledSkill)).toBe("/révision-合同-2");
    });

    it("does not create a command when the title has no letters or numbers", () => {
        const titledSkill = {
            ...skill,
            metadata: { ...skill.metadata, title: " --- !!! " },
        } as Skill;

        expect(skillSlashCommand(titledSkill)).toBeNull();
    });

    it("recognizes a command being typed anywhere in the draft", () => {
        expect(slashCommandQuery("/contract")).toBe("/contract");
        // A command can start mid-message, as long as it starts a word.
        expect(slashCommandQuery("please run /contract")).toBe("/contract");
        expect(slashCommandQuery("please run\n/contract")).toBe("/contract");
        // Not a command: mid-word, already finished, or followed by prose.
        expect(slashCommandQuery("and/or")).toBeNull();
        expect(slashCommandQuery("/contract ")).toBeNull();
        expect(slashCommandQuery("/contract run this")).toBeNull();
    });

    it("removes only the command when a skill is chosen", () => {
        expect(withoutSlashCommand("/contract")).toBe("");
        expect(withoutSlashCommand("please run /contract")).toBe("please run ");
        expect(withoutSlashCommand("nothing to strip")).toBe(
            "nothing to strip",
        );
    });

    it("matches skills by trigger prefix", () => {
        expect(matchingSlashSkills([skill], "/cont")).toEqual([skill]);
        expect(matchingSlashSkills([skill], "/other")).toEqual([]);
    });

    it("resolves an exact trigger", () => {
        expect(exactSlashSkill([skill], "/CONTRACT-INTAKE")).toBe(
            skill,
        );
    });
});
