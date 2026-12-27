import { useState } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SkillList } from "./SkillList";

const {
  activeTab,
  getSkillFilterOptions,
  importSkillAddon,
  listSkillAddons,
  retrySkills,
  routerPush,
  setActiveTab,
  usePaginatedSkillsSpy,
  skillRows,
} = vi.hoisted(() => ({
  activeTab: { current: "addons" },
  getSkillFilterOptions: vi.fn(),
  importSkillAddon: vi.fn(),
  setActiveTab: vi.fn(),
  listSkillAddons: vi.fn(),
  retrySkills: vi.fn(),
  routerPush: vi.fn(),
  usePaginatedSkillsSpy: vi.fn(),
  skillRows: { current: [] as Record<string, unknown>[] },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush }),
  useSearchParams: () => ({ get: () => null }),
}));

vi.mock("@/app/hooks/useQueryParamTab", () => ({
  useQueryParamTab: () => [activeTab.current, setActiveTab],
}));

vi.mock("@/app/hooks/usePaginatedSkills", () => ({
  usePaginatedSkills: (options: unknown) => {
    usePaginatedSkillsSpy(options);
    const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
    return {
      dbSkills: skillRows.current,
      setDbSkills: vi.fn(),
      loading: false,
      loadingMore: false,
      hasMore: false,
      error: null,
      loadMoreError: null,
      loadMore: vi.fn(),
      retry: retrySkills,
      selectedSkillIds,
      setSelectedSkillIds,
      selectAllMatching: vi.fn(),
      selectingAll: false,
    };
  },
}));

vi.mock("@/app/lib/mikeApi", () => ({
  deleteSkill: vi.fn(),
  getSkillFilterOptions,
  getSkillAddon: vi.fn(),
  importSkillAddon,
  listSkillAddons,
}));

vi.mock("./UseSkillModal", () => ({
  UseSkillModal: () => null,
}));

vi.mock("./NewSkillModal", () => ({
  NewSkillModal: ({
    open,
    onClose,
  }: {
    open: boolean;
    onClose: (createdWithoutHandoff?: boolean) => void;
  }) =>
    open ? (
      <div>
        <button type="button" onClick={() => onClose(true)}>
          Dismiss after partial create
        </button>
        <button type="button" onClick={() => onClose(false)}>
          Dismiss without creating
        </button>
      </div>
    ) : null,
}));

vi.mock("./SkillAddonPreviewModal", () => ({
  SkillAddonPreviewModal: () => null,
}));

const packAddons = [1, 2, 3].map((index) => ({
  id: `pack-addon-${index}`,
  addon_key: `skill-${index}`,
  pack_key: index === 3 ? "other-pack" : "starter-pack",
  pack_title: index === 3 ? "Other pack" : "Starter pack",
  pack_description: null,
  title: `Pack skill ${index}`,
  type: "assistant",
  description: "Test skill",
  language: "English",
  practice: "General",
  jurisdictions: ["General"],
}));

describe("SkillList pack toolbar", () => {
  beforeEach(() => {
    activeTab.current = "addons";
    skillRows.current = [];
    setActiveTab.mockReset();
    getSkillFilterOptions.mockReset();
    listSkillAddons.mockReset();
    importSkillAddon.mockReset();
    retrySkills.mockReset();
    routerPush.mockReset();
    usePaginatedSkillsSpy.mockReset();
    listSkillAddons.mockReturnValue(new Promise(() => {}));
    getSkillFilterOptions.mockReturnValue(new Promise(() => {}));
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockReturnValue({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    );
  });

  it.each([
    { count: 1, owner: true, allowEdit: undefined, expected: ["View", "Edit", "Delete"] },
    { count: 1, owner: true, allowEdit: false, expected: ["View", "Delete"] },
    { count: 1, owner: false, allowEdit: true, expected: ["View", "Edit"] },
    { count: 2, owner: true, allowEdit: true, expected: ["Delete 2 skills"] },
  ])("matches actions for $count skills with is_owner=$owner and allow_edit=$allowEdit", async ({ count, owner, allowEdit, expected }) => {
    const user = userEvent.setup();
    activeTab.current = "all";
    skillRows.current = [1, 2].map((index) => ({
      id: `skill-${index}`, user_id: "user-1", is_owner: owner, allow_edit: allowEdit,
      metadata: { title: `Skill ${index}`, type: "assistant" },
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    }));
    render(<SkillList />);
    const menuItems = () => screen.getAllByRole("menuitem").map((item) => item.textContent);
    if (count === 1) {
      await user.click(screen.getAllByRole("button", { name: "Open row actions" })[0]);
      expect(menuItems()).toEqual(expected);
      await user.keyboard("{Escape}");
    }
    const select = screen.getByRole("checkbox", { name: "Select Skill 1" });
    if (owner) {
      await user.click(select);
      if (count === 2) await user.click(screen.getByRole("checkbox", { name: "Select Skill 2" }));
      await user.click(screen.getByRole("button", { name: "Actions" }));
      expect(menuItems()).toEqual(expected);
      await user.keyboard("{Escape}");
    } else {
      expect(select).toBeDisabled();
    }
    fireEvent.contextMenu(screen.getByText("Skill 1"), { clientX: 40, clientY: 40 });
    expect(menuItems()).toEqual(expected);
  });

  it("replaces skill tabs with Back on the left inside a pack", async () => {
    const user = userEvent.setup();
    render(<SkillList initialTab="addons" packKey="legal-starter" />);

    const back = screen.getByText("Back").closest("button");
    expect(back).not.toBeNull();
    if (!back) throw new Error("Pack toolbar Back button was not rendered");
    const toolbar = back.closest(".h-10");

    expect(toolbar).not.toBeNull();
    expect(back.parentElement).toHaveClass("flex-1");
    expect(back.parentElement).not.toHaveClass("ml-auto");
    expect(
      within(toolbar as HTMLElement).queryByText("All"),
    ).not.toBeInTheDocument();
    expect(
      within(toolbar as HTMLElement).queryByText("Assistant"),
    ).not.toBeInTheDocument();
    expect(
      within(toolbar as HTMLElement).queryByText("Tabular"),
    ).not.toBeInTheDocument();
    expect(
      within(toolbar as HTMLElement).queryByText("Add-ons"),
    ).not.toBeInTheDocument();

    await user.click(back);
    expect(setActiveTab).toHaveBeenCalledWith("addons", "/skills/addons");
  });

  it("uses an icon row import action and keeps the bulk import pill", async () => {
    const user = userEvent.setup();
    listSkillAddons.mockResolvedValue([
      {
        id: "addon-1",
        addon_key: "draft-from-precedent",
        pack_key: null,
        pack_title: null,
        pack_description: null,
        pack_version: null,
        version: "1.0.0",
        title: "Draft from precedent",
        description: "Draft using a precedent.",
        type: "assistant",
        prompt_md: "Draft from the precedent.",
        contributors: [],
        language: "English",
        practice: "General Transactions",
        jurisdictions: ["General"],
        active: true,
        updated_at: "2026-08-28T00:00:00.000Z",
        assets: [],
      },
    ]);

    render(<SkillList initialTab="addons" />);

    const rowImport = await screen.findByRole("button", { name: "Import" });
    expect(rowImport).not.toHaveClass("bg-gray-950/88");
    expect(rowImport).toHaveTextContent("");
    expect(rowImport.querySelector("svg")).not.toBeNull();

    const checkboxes = screen.getAllByRole("checkbox");
    await user.click(checkboxes.at(-1)!);

    const importButtons = screen.getAllByRole("button", { name: "Import" });
    expect(importButtons).toHaveLength(2);
    // The bulk action is the toolbar's standard pill, not a black one.
    expect(
      importButtons.filter(
        (button) => button.dataset.slot === "tab-pill-button",
      ),
    ).toHaveLength(1);
    expect(
      importButtons.filter((button) =>
        button.classList.contains("bg-gray-950/88"),
      ),
    ).toHaveLength(0);
  });

  it("offers View and Import from an add-on row's right-click menu", async () => {
    const user = userEvent.setup();
    listSkillAddons.mockResolvedValue([
      {
        id: "addon-1",
        addon_key: "draft-from-precedent",
        pack_key: null,
        pack_title: null,
        pack_description: null,
        pack_version: null,
        version: "1.0.0",
        title: "Draft from precedent",
        description: "Draft using a precedent.",
        type: "assistant",
        prompt_md: "Draft from the precedent.",
        contributors: [],
        language: "English",
        practice: "General Transactions",
        jurisdictions: ["General"],
        active: true,
        updated_at: "2026-08-28T00:00:00.000Z",
        assets: [],
      },
    ]);
    importSkillAddon.mockResolvedValue({
      id: "skill-1",
      user_id: "user-1",
      metadata: {
        title: "Draft from precedent",
        type: "assistant",
        contributors: [],
        language: "English",
      },
      is_system: false,
    });

    render(<SkillList initialTab="addons" />);
    await user.pointer({
      keys: "[MouseRight]",
      target: await screen.findByText("Draft from precedent"),
    });

    expect(
      await screen.findByRole("menuitem", { name: "View" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "Import" }));

    expect(importSkillAddon).toHaveBeenCalledWith("addon-1");
    expect(
      await screen.findByRole("button", { name: "Imported" }),
    ).toBeInTheDocument();
  });

  it("shows Imported with a green tick and stays on Add-ons", async () => {
    const user = userEvent.setup();
    listSkillAddons.mockResolvedValue([
      {
        id: "addon-1",
        addon_key: "draft-from-precedent",
        pack_key: null,
        pack_title: null,
        pack_description: null,
        pack_version: null,
        version: "1.0.0",
        title: "Draft from precedent",
        description: "Draft using a precedent.",
        type: "assistant",
        prompt_md: "Draft from the precedent.",
        contributors: [],
        language: "English",
        practice: "General Transactions",
        jurisdictions: ["General"],
        active: true,
        updated_at: "2026-08-28T00:00:00.000Z",
        assets: [],
      },
    ]);
    importSkillAddon.mockResolvedValue({
      id: "skill-1",
      user_id: "user-1",
      metadata: {
        title: "Draft from precedent",
        type: "assistant",
        contributors: [],
        language: "English",
      },
      is_system: false,
    });

    render(<SkillList initialTab="addons" />);
    await user.click(await screen.findByRole("button", { name: "Import" }));

    const imported = await screen.findByRole("button", { name: "Imported" });
    expect(imported).toHaveClass("text-green-600");
    expect(imported.querySelector("svg")).not.toBeNull();
    expect(imported).toBeDisabled();
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("imports a folder from its plus button and shows progress without opening it", async () => {
    const user = userEvent.setup();
    listSkillAddons.mockResolvedValue(packAddons);
    let finish!: (value: unknown) => void;
    importSkillAddon
      .mockResolvedValueOnce({ id: "copy-1" })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<SkillList initialTab="addons" />);
    const folder = (await screen.findByText("Starter pack")).closest(".group") as HTMLElement;
    const otherFolder = screen.getByText("Other pack").closest(".group") as HTMLElement;
    const button = within(folder).getByRole("button", { name: "Import" });
    expect(button).toHaveClass("h-6", "w-6");
    expect(button.querySelector("svg")).toHaveClass("lucide-plus");
    await user.click(button);

    const pending = within(folder).getByRole("button", { name: "Importing…" });
    expect(pending).toBeDisabled();
    expect(pending).toHaveAttribute("aria-busy", "true");
    expect(pending.querySelector("svg")).toHaveClass("animate-spin");
    expect(within(otherFolder).getByRole("button", { name: "Import" })).toBeDisabled();
    expect(importSkillAddon.mock.calls.map(([id]) => id)).toEqual(["pack-addon-1", "pack-addon-2"]);
    expect(setActiveTab).not.toHaveBeenCalled();
    expect(routerPush).not.toHaveBeenCalled();
    expect(screen.queryByText("Pack skill 1")).not.toBeInTheDocument();

    await act(async () => finish({ id: "copy-2" }));
    const imported = within(folder).getByRole("button", { name: "Imported" });
    expect(imported).toHaveClass("text-green-600");
    expect(imported).toBeDisabled();
    expect(within(otherFolder).getByRole("button", { name: "Import" })).toBeEnabled();
  });

  it("retries a partially imported folder without copying successful skills again", async () => {
    const user = userEvent.setup();
    listSkillAddons.mockResolvedValue(packAddons);
    importSkillAddon
      .mockResolvedValueOnce({ id: "copy-1" })
      .mockRejectedValueOnce(new Error("Import failed"));
    render(<SkillList initialTab="addons" />);
    const folder = (await screen.findByText("Starter pack")).closest(".group") as HTMLElement;
    await user.click(within(folder).getByRole("button", { name: "Import" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Some selected add-ons could not be imported.");
    expect(within(folder).queryByRole("button", { name: "Imported" })).not.toBeInTheDocument();

    importSkillAddon.mockResolvedValueOnce({ id: "copy-2" });
    await user.click(within(folder).getByRole("button", { name: "Import" }));
    expect(await within(folder).findByRole("button", { name: "Imported" })).toBeDisabled();
    expect(importSkillAddon.mock.calls.map(([id]) => id)).toEqual(["pack-addon-1", "pack-addon-2", "pack-addon-2"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows resource access scopes in the skills table", () => {
    activeTab.current = "all";
    skillRows.current = [
      {
        id: "private-skill",
        user_id: "user-1",
        access_scope: "private",
        metadata: {
          title: "Private skill",
          type: "assistant",
          contributors: [],
          language: "English",
          practice: null,
          jurisdictions: null,
        },
        is_system: false,
      },
      {
        id: "shared-skill",
        user_id: "user-1",
        access_scope: "shared",
        direct_grant_count: 1,
        metadata: {
          title: "Shared skill",
          type: "assistant",
          contributors: [],
          language: "English",
          practice: null,
          jurisdictions: null,
        },
        is_system: false,
      },
      {
        id: "org-skill",
        user_id: "user-1",
        access_scope: "organization",
        organization_name: "Elite Law LLP",
        metadata: {
          title: "Firm skill",
          type: "assistant",
          contributors: [],
          language: "English",
          practice: null,
          jurisdictions: null,
        },
        is_system: false,
      },
    ];

    render(<SkillList />);

    expect(screen.getByText("Access")).toBeInTheDocument();
    // One of three: Public, Private, or Private (Shared).
    expect(screen.getByText("Private")).toBeInTheDocument();
    expect(screen.getByText("Private (Shared)")).toBeInTheDocument();
    expect(screen.getByText("Public")).toBeInTheDocument();
    // How many people, and whose "everyone", are in the hover detail.
    expect(screen.getByTitle("Shared with 2 users")).toBeVisible();
    expect(
      screen.getByTitle("Shared with everyone in Elite Law LLP"),
    ).toBeVisible();
  });

  it("filters Public and Private from the Access column header", async () => {
    const user = userEvent.setup();
    activeTab.current = "all";
    render(<SkillList />);

    await user.click(
      screen.getByRole("button", { name: "Filter by access" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Public" }));

    const calls = usePaginatedSkillsSpy.mock.calls;
    expect(calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ scope: "public" }),
    );

    await user.click(
      screen.getByRole("button", { name: "Filter by access" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Private" }));
    expect(usePaginatedSkillsSpy.mock.calls.at(-1)?.[0]).toEqual(
      // Private is everything that is not public, shared or not.
      expect.objectContaining({ scope: "nonpublic" }),
    );
  });

  it("refetches when the new-skill modal is dismissed after a partial create", async () => {
    const user = userEvent.setup();
    activeTab.current = "all";
    // The skill exists on the server but never reached onCreated, so only
    // a refetch can put its row in the list.
    retrySkills.mockImplementation(() => {
      skillRows.current = [
        {
          id: "created-skill",
          user_id: "user-1",
          access_scope: "private",
          metadata: {
            title: "Created skill",
            type: "assistant",
            contributors: [],
            language: "English",
            practice: null,
            jurisdictions: null,
          },
          is_system: false,
        },
      ];
    });
    render(<SkillList />);

    expect(screen.queryByText("Created skill")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "New skill" }));
    await user.click(
      screen.getByRole("button", { name: "Dismiss after partial create" }),
    );

    expect(retrySkills).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Created skill")).toBeVisible();
  });

  it("does not refetch when the new-skill modal is dismissed with nothing created", async () => {
    const user = userEvent.setup();
    activeTab.current = "all";
    render(<SkillList />);

    await user.click(screen.getByRole("button", { name: "New skill" }));
    await user.click(
      screen.getByRole("button", { name: "Dismiss without creating" }),
    );

    expect(retrySkills).not.toHaveBeenCalled();
  });
});
