import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OnboardingPracticePage from "./page";
import { resetInvitationsStepForTests } from "@/app/onboarding/invitationsStep";

const { push, replace, updatePersonalisation, listMyOrgInvitations } =
  vi.hoisted(() => ({
    push: vi.fn(),
    replace: vi.fn(),
    updatePersonalisation: vi.fn(),
    listMyOrgInvitations: vi.fn(),
  }));

vi.mock("@/app/lib/mikeApi", async (original) => ({
  ...(await original<typeof import("@/app/lib/mikeApi")>()),
  listMyOrgInvitations,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace }),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user-1", email: "alex@example.com" },
    authLoading: false,
  }),
}));

vi.mock("@/app/contexts/UserProfileContext", () => ({
  useUserProfile: () => ({
    profile: {
      jurisdiction: null,
      practiceSetting: null,
      professionalTitle: null,
      practiceAreas: [],
    },
    loading: false,
    updatePersonalisation,
  }),
}));

vi.mock("@/app/components/site-logo", () => ({
  SiteLogo: () => <div>Mike</div>,
}));

describe("OnboardingPracticePage", () => {
  beforeEach(() => {
    push.mockReset();
    replace.mockReset();
    updatePersonalisation.mockReset();
    updatePersonalisation.mockResolvedValue(true);
    listMyOrgInvitations.mockReset().mockResolvedValue([{ id: "invite-1" }]);
    resetInvitationsStepForTests();
  });

  it("saves practice details before advancing to invitations", async () => {
    const user = userEvent.setup();
    const { container } = render(<OnboardingPracticePage />);

    expect(await screen.findByText("Step 2 of 4")).toBeVisible();
    expect(
      container.querySelector('[data-slot="settings-row"]'),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", {
        name: "Jurisdiction of practice",
      }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.type(
      screen.getByRole("textbox", { name: "Other jurisdiction" }),
      "England and Wales{Enter}",
    );
    // The typed jurisdiction is chosen, and the menu closes.
    expect(
      screen.getByRole("button", { name: "Jurisdiction of practice" }),
    ).toHaveTextContent("England and Wales");
    expect(screen.queryByRole("textbox", { name: "Other jurisdiction" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Title" }));
    await user.click(
      screen.getByRole("menuitemradio", { name: "Senior Associate" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Professional setting" }),
    );
    await user.click(
      screen.getByRole("menuitemradio", { name: "Private practice" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Select practice areas" }),
    );
    await user.click(
      screen.getByRole("menuitemcheckbox", { name: "Litigation" }),
    );
    await user.click(
      screen.getByRole("menuitemcheckbox", {
        name: "Data Protection and Privacy",
      }),
    );
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith({
        jurisdiction: "England and Wales",
        practiceSetting: "private_practice",
        professionalTitle: "Senior Associate",
        practiceAreas: ["Litigation", "Data Protection and Privacy"],
      }),
    );
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/onboarding/invitations"),
    );
  });

  it("adds an Other practice area typed in the dropdown, with the arrow", async () => {
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    await user.click(
      screen.getByRole("button", { name: "Select practice areas" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    // Other is a screen of its own: the list makes way for the box.
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Litigation" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Add practice area" }),
    ).toBeDisabled();
    await user.type(
      screen.getByRole("textbox", { name: "Other practice area" }),
      "Maritime",
    );
    await user.click(screen.getByRole("button", { name: "Add practice area" }));
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Maritime" }),
    ).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Escape}");

    expect(
      screen.getByRole("button", { name: "1 practice area" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith({
        practiceAreas: ["Maritime"],
      }),
    );
  });

  it("keeps Other for more areas after one is added, and removes an area when it is unticked", async () => {
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    await user.click(
      screen.getByRole("button", { name: "Select practice areas" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.type(
      screen.getByRole("textbox", { name: "Other practice area" }),
      "Maritime{Enter}",
    );
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.type(
      screen.getByRole("textbox", { name: "Other practice area" }),
      "Sports law{Enter}",
    );
    // A name already in the list ticks that area rather than adding it again.
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.type(
      screen.getByRole("textbox", { name: "Other practice area" }),
      "litigation{Enter}",
    );
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Litigation" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Sports law" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitem", { name: "Other" })).toBeVisible();

    await user.click(
      screen.getByRole("menuitemcheckbox", { name: "Maritime" }),
    );
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Maritime" }),
    ).toBeNull();
    await user.keyboard("{Escape}");

    expect(
      screen.getByRole("button", { name: "2 practice areas" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith({
        practiceAreas: ["Litigation", "Sports law"],
      }),
    );
  });

  it("allows personalisation to be skipped", async () => {
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    await user.click(screen.getByRole("button", { name: "Skip" }));

    expect(updatePersonalisation).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/onboarding/invitations"),
    );
  });

  it("does not go on after Skip once the person has left the step", async () => {
    let answer!: (invitations: unknown[]) => void;
    listMyOrgInvitations.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const user = userEvent.setup();
    const { unmount } = render(<OnboardingPracticePage />);

    await user.click(screen.getByRole("button", { name: "Skip" }));
    // The browser's Back, while the invitations are still being looked up.
    unmount();
    answer([]);
    await listMyOrgInvitations.mock.results[0].value;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(push).not.toHaveBeenCalled();
  });

  it("still goes on after Skip when the lookup is slow and the person stays", async () => {
    let answer!: (invitations: unknown[]) => void;
    listMyOrgInvitations.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    await user.click(screen.getByRole("button", { name: "Skip" }));
    expect(push).not.toHaveBeenCalled();
    answer([]);

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/onboarding/models"),
    );
  });

  it("goes past the invitations step when there are none to answer, and counts three steps", async () => {
    listMyOrgInvitations.mockResolvedValue([]);
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    expect(await screen.findByText("Step 2 of 3")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/onboarding/models"),
    );
    expect(push).not.toHaveBeenCalledWith("/onboarding/invitations");
  });

  it("continues past the invitations step when there are none to answer", async () => {
    listMyOrgInvitations.mockResolvedValue([]);
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/onboarding/models"),
    );
  });

  it("opens the invitations step when they could not be checked, where it can retry", async () => {
    listMyOrgInvitations.mockRejectedValue(new Error("offline"));
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    expect(await screen.findByText("Step 2 of 4")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/onboarding/invitations"),
    );
  });

  it("keeps the first answer for the person, so the count does not change", async () => {
    listMyOrgInvitations.mockResolvedValue([]);
    const first = render(<OnboardingPracticePage />);
    expect(await screen.findByText("Step 2 of 3")).toBeVisible();
    first.unmount();

    // Invitations that arrive later do not add a step to this run.
    listMyOrgInvitations.mockResolvedValue([{ id: "invite-1" }]);
    render(<OnboardingPracticePage />);
    expect(screen.getByText("Step 2 of 3")).toBeVisible();
    expect(listMyOrgInvitations).toHaveBeenCalledTimes(1);
  });

  it("stays on practice details when saving fails, leaving the report to the notice", async () => {
    // updatePersonalisation raises the notice; the form must not repeat it.
    updatePersonalisation.mockResolvedValue(false);
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled(),
    );
    expect(updatePersonalisation).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("goes back from the Other screen to the list without adding anything", async () => {
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    await user.click(
      screen.getByRole("button", { name: "Select practice areas" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.type(
      screen.getByRole("textbox", { name: "Other practice area" }),
      "Maritime",
    );
    expect(
      screen.getByRole("textbox", { name: "Other practice area" }),
    ).toHaveAttribute("placeholder", "Other practice area");
    await user.click(screen.getByRole("button", { name: "Back" }));

    expect(
      screen.getByRole("menuitemcheckbox", { name: "Litigation" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Maritime" }),
    ).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Other practice area" })).toBeNull();
  });

  it("lists a typed jurisdiction ticked above Other, and matches a listed country", async () => {
    const user = userEvent.setup();
    render(<OnboardingPracticePage />);

    const field = screen.getByRole("button", {
      name: "Jurisdiction of practice",
    });
    await user.click(field);
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.click(
      screen.getByRole("button", { name: "Use this jurisdiction" }),
    );
    // Nothing typed: nothing chosen, and the screen stays.
    expect(
      screen.getByRole("textbox", { name: "Other jurisdiction" }),
    ).toHaveAttribute("placeholder", "Other jurisdiction");
    await user.type(
      screen.getByRole("textbox", { name: "Other jurisdiction" }),
      "Scotland{Enter}",
    );
    await user.click(field);
    expect(
      screen.getByRole("menuitemradio", { name: "Scotland" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitem", { name: "Other" })).toBeVisible();

    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.type(
      screen.getByRole("textbox", { name: "Other jurisdiction" }),
      "australia{Enter}",
    );
    expect(field).toHaveTextContent("Australia");
    await user.click(field);
    expect(
      screen.queryByRole("menuitemradio", { name: "Scotland" }),
    ).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith({
        jurisdiction: "Australia",
      }),
    );
  });
});
