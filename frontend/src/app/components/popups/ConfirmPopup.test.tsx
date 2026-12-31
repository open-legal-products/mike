import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ConfirmPopup } from "./ConfirmPopup";
import { ModalUI } from "@mike/ui";

describe("ConfirmPopup", () => {
  it("centres on the page beside the sidebar, not the window", () => {
    render(
      <ConfirmPopup open title="Delete?" onConfirm={vi.fn()} onCancel={vi.fn()} />,
    );
    const layer = screen.getByRole("dialog", { name: "Delete?" }).parentElement;
    expect(layer).toHaveClass("content-area-inset-x", "justify-center");
    expect(layer).not.toHaveClass("inset-x-0");
  });

  it("uses the configured danger variant for non-Delete labels", () => {
    render(
      <ConfirmPopup
        open
        title="Remove members?"
        confirmLabel="Remove"
        confirmVariant="danger"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Remove" })).toHaveClass(
      "bg-red-600/90",
    );
  });

  it("does not infer the button variant from its label", () => {
    render(
      <ConfirmPopup
        open
        title="Continue?"
        confirmLabel="Delete"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Delete" })).toHaveClass(
      "bg-gray-950/88",
    );
  });

  it("reads the given labels while working and once done", () => {
    // "Move to Trash" has no "…ing" form the popup could make for itself.
    const popup = (status: "idle" | "loading" | "complete") => (
      <ConfirmPopup
        open
        title="Move Lease.pdf to the Trash?"
        confirmLabel="Move to Trash"
        confirmLoadingLabel="Moving to Trash..."
        confirmCompleteLabel="Moved to Trash"
        confirmStatus={status}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    const { rerender } = render(popup("idle"));
    expect(screen.getByRole("button", { name: "Move to Trash" })).toBeVisible();
    rerender(popup("loading"));
    expect(screen.getByText("Moving to Trash...")).toBeVisible();
    rerender(popup("complete"));
    expect(screen.getByText("Moved to Trash")).toBeVisible();
  });

  it("announces itself as a dialog named by its title", () => {
    render(
      <ConfirmPopup
        open
        title="Remove members?"
        message="They lose access."
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("dialog", { name: "Remove members?" }),
    ).toBeInTheDocument();
  });

  it("still has a name when it asks without a title", () => {
    render(<ConfirmPopup open message="Sure?" onConfirm={vi.fn()} onCancel={vi.fn()} />);

    expect(
      screen.getByRole("dialog", { name: "Confirm action" }),
    ).toBeInTheDocument();
  });

  it("cancels on Escape", () => {
    // It took the keyboard's attention and answered only to the mouse.
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmPopup
        open
        title="Remove members?"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("does not answer Escape once closed", () => {
    const onCancel = vi.fn();
    const { rerender } = render(
      <ConfirmPopup open title="Remove?" onConfirm={vi.fn()} onCancel={onCancel} />,
    );
    rerender(
      <ConfirmPopup
        open={false}
        title="Remove?"
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />,
    );

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onCancel).not.toHaveBeenCalled();
  });

  it("takes Escape from the modal it is asking over", () => {
    // Both layers listened for Escape, so one press cancelled the
    // confirmation and closed the modal behind it, discarding whatever was
    // unsaved there. The topmost layer answers; the modal waits its turn.
    const onCancel = vi.fn();
    const onClose = vi.fn();
    const scene = (popupOpen: boolean) => (
      <ModalUI open onClose={onClose} ariaLabel="Organization">
        <p>Settings</p>
        <ConfirmPopup
          open={popupOpen}
          title="Delete Elite Law LLP?"
          confirmLabel="Delete"
          confirmVariant="danger"
          onConfirm={vi.fn()}
          onCancel={onCancel}
        />
      </ModalUI>
    );
    const { rerender } = render(scene(true));

    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // Second press, with the confirmation gone, belongs to the modal.
    rerender(scene(false));
    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
