import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Skill } from "../shared/types";
import { SkillPickerContent } from "./SkillPickerContent";

const skill: Skill = {
    id: "skill-1",
    user_id: "user-1",
    metadata: {
        title: "Review agreement",
        description: null,
        type: "assistant",
        contributors: [],
        language: "English",
        version: null,
        practice: "Commercial",
        jurisdictions: null,
    },
    skill_md: "Review the agreement.",
    columns_config: null,
    is_system: true,
    created_at: "2026-08-18T00:00:00Z",
};

const commonProps = {
    skills: [skill],
    onSelect: vi.fn(),
    search: "",
    onSearchChange: vi.fn(),
};

describe("SkillPickerContent row labels", () => {
    it("shows practice instead of the legacy system/custom label", () => {
        render(<SkillPickerContent {...commonProps} selected={null} />);

        expect(
            screen.getByRole("button", { name: /Review agreement/ }),
        ).toHaveClass("liquid-glass-modal-row-hover");
        expect(
            document.querySelector('[data-slot="skill-picker-list"]'),
        ).toHaveClass("overflow-x-hidden");
        expect(screen.getByText("Commercial")).toBeInTheDocument();
        expect(screen.queryByText("System")).not.toBeInTheDocument();
        expect(screen.queryByText("Custom")).not.toBeInTheDocument();
    });

    it("hides practice while the skill details panel is shown", () => {
        Element.prototype.scrollIntoView = vi.fn();
        render(<SkillPickerContent {...commonProps} selected={skill} />);

        expect(screen.queryByText("Commercial")).not.toBeInTheDocument();
    });

    it("shows a prompt skeleton instead of an empty-prompt message while loading", () => {
        Element.prototype.scrollIntoView = vi.fn();
        render(
            <SkillPickerContent
                {...commonProps}
                selected={{ ...skill, skill_md: null }}
                previewLoading
            />,
        );

        expect(
            screen.getByRole("status", { name: "Loading skill prompt" }),
        ).toBeInTheDocument();
        expect(screen.queryByText("No prompt defined.")).not.toBeInTheDocument();
    });
});
