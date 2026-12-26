import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  LibrarySkeuoIcon,
  PlaybookSkeuoIcon,
  SkillSkeuoIcon,
} from "@/app/components/shared/AppSidebarSkeuoIcons";
import { ClosedProjectSvgIcon } from "@/app/components/shared/FolderSvgIcon";
import {
  AccountSkeuoIcon,
  KeysSkeuoIcon,
  MemorySkeuoIcon,
} from "@/app/components/shared/SettingsSkeuoIcons";
import type { AuditEvent } from "@/app/lib/mikeApi";
import { HistorySubjectIcon } from "./HistorySubjectIcon";

function event(action: string, detail: Record<string, unknown> = {}) {
  return {
    action,
    title: "NDA Playbook",
    status: "completed",
    detail,
  } as unknown as AuditEvent;
}

const playbookIcon = render(
  <PlaybookSkeuoIcon className="h-4 w-4 shrink-0" />,
).container.innerHTML;

describe("HistorySubjectIcon", () => {
  it.each([
    ["a playbook", event("playbook.created")],
    ["a playbook run", event("playbook.run")],
    ["a deleted run", event("playbook.run.deleted")],
    ["a departed member's playbook", event("org.departure.item.reassigned", { kind: "playbook" })],
    ["a departed member's run", event("org.departure.item.reassigned", { kind: "playbook_run" })],
    ["a playbooks export", event("export.playbooks")],
  ])("draws %s with the sidebar's Playbooks icon", (_, subject) => {
    const { container } = render(<HistorySubjectIcon event={subject} />);
    expect(container.innerHTML).toBe(playbookIcon);
  });

  it.each([
    ["an account export", "export.account", AccountSkeuoIcon],
    ["a provider key", "org.api_key.created", KeysSkeuoIcon],
    ["a memory export", "export.memory", MemorySkeuoIcon],
  ])("draws %s with its settings page's icon", (_, action, Icon) => {
    const { container } = render(<HistorySubjectIcon event={event(action)} />);
    expect(container.innerHTML).toBe(
      render(<Icon className="h-4 w-4 shrink-0" />).container.innerHTML,
    );
  });

  it.each([
    ["a projects export", "export.projects", ClosedProjectSvgIcon],
    ["a library export", "export.library", LibrarySkeuoIcon],
    ["a skills export", "export.skills", SkillSkeuoIcon],
  ])("draws %s with the sidebar's icon for that feature", (_, action, Icon) => {
    const { container } = render(<HistorySubjectIcon event={event(action)} />);
    expect(container.innerHTML).toBe(
      render(<Icon className="h-4 w-4 shrink-0" />).container.innerHTML,
    );
  });

  it("keeps the generic icon for subjects it has no icon for", () => {
    const { container } = render(
      <HistorySubjectIcon event={event("export.unknown")} />,
    );
    expect(container.innerHTML).not.toBe(playbookIcon);
    expect(container.querySelector("svg.lucide-file-text")).not.toBeNull();
  });
});
