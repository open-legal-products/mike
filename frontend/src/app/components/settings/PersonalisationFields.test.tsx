import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import {
  PersonalisationFields,
  usePersonalisationFields,
  type PersonalisationInitialValues,
} from "./PersonalisationFields";
import { MAX_PRACTICE_AREAS } from "@/app/onboarding/options";

const initial = (practiceAreas: string[] = []): PersonalisationInitialValues => ({
  jurisdiction: "",
  practiceSetting: null,
  professionalTitle: null,
  practiceAreas,
});

const typedAreas = (count: number) =>
  Array.from({ length: count }, (_, index) => `Niche area ${index + 1}`);

function Fields({ practiceAreas }: { practiceAreas?: string[] }) {
  const form = usePersonalisationFields(initial(practiceAreas));
  return (
    <>
      <PersonalisationFields form={form} order={["jurisdiction", "practiceAreas"]} />
      {/* By test id: an open menu hides the rest of the page from roles. */}
      <output data-testid="saved-areas">{JSON.stringify(form.details.practiceAreas)}</output>
      <output data-testid="saved-jurisdiction">{form.details.jurisdiction ?? ""}</output>
    </>
  );
}

const savedAreas = () =>
  JSON.parse(screen.getByTestId("saved-areas").textContent ?? "[]");

describe("usePersonalisationFields", () => {
  it("reads a stored area as the listed one it matches, whatever its capitals, and each area once", () => {
    const { result } = renderHook(() =>
      usePersonalisationFields(
        initial(["litigation", "Sports law", "TAX", "sports LAW", " Litigation "]),
      ),
    );

    expect(result.current.selectedAreas).toEqual(["Litigation", "Tax"]);
    expect(result.current.otherAreas).toEqual(["Sports law"]);
    expect(result.current.details.practiceAreas).toEqual(["Litigation", "Tax", "Sports law"]);
  });

  it("keeps one Litigation when it was stored in other capitals and is typed again", () => {
    const { result } = renderHook(() => usePersonalisationFields(initial(["litigation"])));

    act(() => result.current.addOtherArea("LITIGATION"));

    expect(result.current.details.practiceAreas).toEqual(["Litigation"]);
  });

  it("adds no area past the most a profile holds, listed or typed, and still removes", () => {
    const { result } = renderHook(() =>
      usePersonalisationFields(initial(typedAreas(MAX_PRACTICE_AREAS - 1))),
    );

    act(() => result.current.toggleArea("Tax"));
    expect(result.current.practiceAreas).toHaveLength(MAX_PRACTICE_AREAS);
    expect(result.current.areasFull).toBe(true);

    act(() => result.current.addOtherArea("One too many"));
    act(() => result.current.toggleArea("Litigation"));
    expect(result.current.practiceAreas).toHaveLength(MAX_PRACTICE_AREAS);
    expect(result.current.practiceAreas).not.toContain("One too many");
    expect(result.current.practiceAreas).not.toContain("Litigation");

    // One that is already chosen changes nothing; one unticked makes room.
    act(() => result.current.addOtherArea("niche AREA 1"));
    expect(result.current.practiceAreas).toHaveLength(MAX_PRACTICE_AREAS);
    act(() => result.current.toggleArea("Tax"));
    expect(result.current.areasFull).toBe(false);
    act(() => result.current.addOtherArea("Room for this"));
    expect(result.current.practiceAreas).toContain("Room for this");
  });

  it("does not report a change for an area that was not added", () => {
    const changes: string[] = [];
    const { result } = renderHook(() =>
      usePersonalisationFields(initial(typedAreas(MAX_PRACTICE_AREAS)), (field) =>
        changes.push(field),
      ),
    );

    act(() => result.current.addOtherArea("One too many"));
    act(() => result.current.toggleArea("Tax"));
    act(() => result.current.addOtherArea("Niche area 3"));

    expect(changes).toEqual([]);
  });
});

describe("the practice areas dropdown at its limit", () => {
  it("says the most is reached and leaves only removing possible, until an area is unticked", async () => {
    const user = userEvent.setup();
    render(<Fields practiceAreas={["Tax", ...typedAreas(MAX_PRACTICE_AREAS - 1)]} />);

    await user.click(screen.getByRole("button", { name: "20 practice areas" }));

    expect(
      screen.getByText("20 practice areas is the most. Untick one to choose another."),
    ).toBeVisible();
    expect(screen.getByRole("menuitemcheckbox", { name: "Litigation" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: "Other" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    // What is chosen can still be unticked, listed or typed.
    expect(screen.getByRole("menuitemcheckbox", { name: "Tax" })).not.toHaveAttribute(
      "aria-disabled",
    );

    await user.click(screen.getByRole("menuitemcheckbox", { name: "Niche area 1" }));

    expect(screen.queryByText(/is the most/)).toBeNull();
    expect(screen.getByRole("menuitemcheckbox", { name: "Litigation" })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("menuitem", { name: "Other" })).not.toHaveAttribute("aria-disabled");
    expect(savedAreas()).toHaveLength(MAX_PRACTICE_AREAS - 1);
  });

  it("says nothing about a limit below it", async () => {
    const user = userEvent.setup();
    render(<Fields practiceAreas={["Tax"]} />);

    await user.click(screen.getByRole("button", { name: "1 practice area" }));

    expect(screen.queryByText(/is the most/)).toBeNull();
  });
});

describe("an Other box and an input method", () => {
  const openOtherArea = async () => {
    const user = userEvent.setup();
    render(<Fields />);
    await user.click(screen.getByRole("button", { name: "Select practice areas" }));
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    const box = screen.getByRole("textbox", { name: "Other practice area" });
    await user.type(box, "海事法");
    return { user, box };
  };

  it("leaves Enter that picks a candidate to the input method", async () => {
    const { box } = await openOtherArea();

    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    // Browsers that do not mark the keydown as composing report key code 229.
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });

    expect(screen.getByRole("textbox", { name: "Other practice area" })).toHaveValue("海事法");
    expect(savedAreas()).toEqual([]);
  });

  it("adds the area on Enter once the word is finished", async () => {
    const { user } = await openOtherArea();

    await user.keyboard("{Enter}");

    expect(savedAreas()).toEqual(["海事法"]);
    expect(screen.getByRole("menuitemcheckbox", { name: "海事法" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("keeps the jurisdiction menu open on Enter that picks a candidate", async () => {
    const user = userEvent.setup();
    render(<Fields />);
    await user.click(screen.getByRole("button", { name: "Jurisdiction of practice" }));
    await user.click(screen.getByRole("menuitem", { name: "Other" }));
    const box = screen.getByRole("textbox", { name: "Other jurisdiction" });
    await user.type(box, "スコットランド");

    fireEvent.keyDown(box, { key: "Enter", isComposing: true });

    expect(screen.getByRole("textbox", { name: "Other jurisdiction" })).toBeVisible();
    expect(screen.getByTestId("saved-jurisdiction")).toHaveTextContent("");

    await user.keyboard("{Enter}");
    expect(screen.getByTestId("saved-jurisdiction")).toHaveTextContent(
      "スコットランド",
    );
  });
});
