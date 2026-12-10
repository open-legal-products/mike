import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PersonalisationPage from "./page";

const { updatePersonalisation } = vi.hoisted(() => ({
  updatePersonalisation: vi.fn(),
}));

vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
  getCustomInstructions: vi.fn(async () => ({ content: "" })),
  updateCustomInstructions: vi.fn(async (content: string) => ({ content })),
  getResponseStyle: vi.fn(async () => ({
    verbosity: "balanced",
    formatting: "balanced",
    tone: "balanced",
    language: "auto",
  })),
  updateResponseStyle: vi.fn(async (style: unknown) => style),
}));

vi.mock("@/app/contexts/UserProfileContext", () => ({
  useUserProfile: () => ({
    profile: {
      jurisdiction: "Singapore",
      practiceSetting: "private_practice",
      professionalTitle: "Associate",
      practiceAreas: ["Litigation"],
    },
    updatePersonalisation,
  }),
}));

describe("PersonalisationPage", () => {
  beforeEach(() => {
    updatePersonalisation.mockReset();
    updatePersonalisation.mockResolvedValue(true);
  });

  it("shows the background, response style, and custom instruction sections", async () => {
    render(<PersonalisationPage />);

    expect(
      screen.getByRole("heading", { name: "Your background" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Response style" }),
    ).toBeInTheDocument();
    for (const setting of ["Verbosity", "Headers and Lists", "Tone", "Language"]) {
      expect(
        await screen.findByRole("button", { name: setting }),
      ).toBeInTheDocument();
    }
  });

  it("updates the user's professional profile", async () => {
    const user = userEvent.setup();
    const { container } = render(<PersonalisationPage />);

    // Four background rows plus the four response style rows.
    expect(
      container.querySelectorAll('[data-slot="settings-row"]'),
    ).toHaveLength(8);

    await user.click(screen.getByRole("button", { name: "Title" }));
    await user.click(
      screen.getByRole("menuitemradio", { name: "General Counsel" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Professional setting" }),
    );
    await user.click(screen.getByRole("menuitemradio", { name: "In-house" }));
    await user.click(
      screen.getByRole("button", { name: "Jurisdiction of practice" }),
    );
    await user.click(screen.getByRole("menuitemradio", { name: "Australia" }));
    await user.click(screen.getByRole("button", { name: "Practice areas" }));
    const practiceAreaOption = screen.getByRole("menuitemcheckbox", {
      name: "Data Protection and Privacy",
    });
    expect(practiceAreaOption).toHaveClass(
      "text-xs",
      "pl-3",
      "theme-dropdown-item",
    );
    expect(practiceAreaOption).not.toHaveClass("pl-8");
    await user.click(practiceAreaOption);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith({
        jurisdiction: "Australia",
        practiceSetting: "in_house",
        professionalTitle: "General Counsel",
        practiceAreas: ["Litigation", "Data Protection and Privacy"],
      }),
    );
    expect(screen.getByText("Practice areas").parentElement).toHaveTextContent(
      "Saved",
    );
    expect(screen.queryByText("(optional)")).not.toBeInTheDocument();
  });

  it("adds an Other practice area typed in the dropdown, and counts the areas in the field", async () => {
    const user = userEvent.setup();
    render(<PersonalisationPage />);

    const field = screen.getByRole("button", { name: "Practice areas" });
    expect(field).toHaveTextContent("1 practice area");
    await user.click(field);
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.type(
      screen.getByRole("textbox", { name: "Other practice area" }),
      "Maritime{Enter}",
    );
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Maritime" }),
    ).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Escape}");

    expect(field).toHaveTextContent("2 practice areas");
    // The areas are counted in the field, not listed under it.
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith({
        jurisdiction: "Singapore",
        practiceSetting: "private_practice",
        professionalTitle: "Associate",
        practiceAreas: ["Litigation", "Maritime"],
      }),
    );
  });

  it("adds nothing for an Other box left empty, and still saves other fields", async () => {
    const user = userEvent.setup();
    render(<PersonalisationPage />);

    await user.click(screen.getByRole("button", { name: "Practice areas" }));
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    expect(
      screen.getByRole("button", { name: "Add practice area" }),
    ).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(
      screen.queryByText("Enter your other practice area"),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Title" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Partner" }));
    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith({
        jurisdiction: "Singapore",
        practiceSetting: "private_practice",
        professionalTitle: "Partner",
        practiceAreas: ["Litigation"],
      }),
    );
  });

  it("reports a failed save only through the notice", async () => {
    // updatePersonalisation raises the notice (with Retry) itself; the form
    // must not add a second, inline report of the same failure.
    updatePersonalisation.mockResolvedValue(false);
    const user = userEvent.setup();
    render(<PersonalisationPage />);

    await user.click(screen.getByRole("button", { name: "Title" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Partner" }));
    await waitFor(() => expect(updatePersonalisation).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("does not drop an earlier pending edit when an Other box is opened and left empty", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<PersonalisationPage />);

    // Title edit is pending (still inside the debounce window)...
    await user.click(screen.getByRole("button", { name: "Title" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Partner" }));
    // ...when the user opens "Other" and leaves it empty.
    await user.click(screen.getByRole("button", { name: "Practice areas" }));
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    await user.keyboard("{Escape}");

    unmount(); // flush: the Title change must survive
    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith({
        jurisdiction: "Singapore",
        practiceSetting: "private_practice",
        professionalTitle: "Partner",
        practiceAreas: ["Litigation"],
      }),
    );
  });

  it("flushes a save that is still inside its debounce window on unmount", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<PersonalisationPage />);

    await user.click(screen.getByRole("button", { name: "Title" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Partner" }));
    expect(updatePersonalisation).not.toHaveBeenCalled();

    unmount();
    await waitFor(() =>
      expect(updatePersonalisation).toHaveBeenCalledWith(
        expect.objectContaining({ professionalTitle: "Partner" }),
      ),
    );
  });
});
