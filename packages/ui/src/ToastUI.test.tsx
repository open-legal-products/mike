import { act, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    MAX_VISIBLE_TOASTS,
    focusToast,
    ToastViewportUI,
    clearToasts,
    dismissToast,
    dismissToastsWithKey,
    showToast,
} from "./ToastUI";

describe("ToastUI", () => {
    it("centres its column on the page beside the sidebar, not the window", () => {
        render(<ToastViewportUI />);
        const viewport = screen.getByRole("region", { name: "Notifications" });
        expect(viewport).toHaveClass("content-area-inset-x", "mx-auto");
        expect(viewport).not.toHaveClass("left-1/2", "-translate-x-1/2");
    });

    beforeEach(() => {
        vi.useFakeTimers();
        clearToasts();
    });
    afterEach(() => {
        clearToasts();
        vi.useRealTimers();
    });

    it("renders an error toast as an alert with title, message and dismiss", () => {
        render(<ToastViewportUI />);
        act(() => {
            showToast({
                tone: "error",
                title: "Couldn't save the document",
                message: "Mike couldn't reach the server.",
            });
        });
        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent("Couldn't save the document");
        expect(alert).toHaveTextContent("Mike couldn't reach the server.");
        expect(alert).toHaveClass("liquid-glass-float");

        fireEvent.click(
            screen.getByRole("button", { name: "Dismiss notification" }),
        );
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("runs a Retry action and closes the toast", async () => {
        const onRetry = vi.fn();
        render(<ToastViewportUI />);
        act(() => {
            showToast({
                tone: "error",
                title: "Failed",
                message: "Details.",
                actions: [{ label: "Retry", onClick: onRetry }],
            });
        });
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(onRetry).toHaveBeenCalledOnce();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("links Contact support to the given href", () => {
        render(<ToastViewportUI />);
        act(() => {
            showToast({
                tone: "error",
                title: "Failed",
                supportHref: "mailto:support@mikeoss.com?subject=x",
            });
        });
        const link = screen.getByRole("link", { name: "Contact support" });
        expect(link).toHaveAttribute("href", "mailto:support@mikeoss.com?subject=x");
    });

    it("keeps an error with actions until dismissed but auto-dismisses success", () => {
        render(<ToastViewportUI />);
        act(() => {
            showToast({
                tone: "error",
                title: "Sticky",
                message: "Details.",
                actions: [{ label: "Retry", onClick: () => {} }],
            });
            showToast({ tone: "success", title: "Saved" });
        });
        expect(screen.getByRole("status")).toHaveTextContent("Saved");
        act(() => {
            vi.advanceTimersByTime(4_100);
        });
        expect(screen.queryByRole("status")).toBeNull();
        act(() => {
            vi.advanceTimersByTime(60_000);
        });
        expect(screen.getByRole("alert")).toHaveTextContent("Sticky");
    });

    it("auto-dismisses a plain error toast after its duration", () => {
        render(<ToastViewportUI />);
        act(() => {
            showToast({ tone: "error", title: "Plain" });
        });
        expect(screen.getByRole("alert")).toBeVisible();
        act(() => {
            vi.advanceTimersByTime(10_100);
        });
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("pauses the timer while hovered", () => {
        render(<ToastViewportUI />);
        act(() => {
            showToast({ tone: "info", title: "Hover me" });
        });
        const toast = screen.getByRole("status");
        fireEvent.mouseEnter(toast);
        act(() => {
            vi.advanceTimersByTime(20_000);
        });
        expect(screen.getByRole("status")).toBeVisible();
        fireEvent.mouseLeave(toast);
        act(() => {
            vi.advanceTimersByTime(6_000);
        });
        expect(screen.queryByRole("status")).toBeNull();
    });

    it("keeps a timed toast while keyboard focus remains after the pointer leaves", () => {
        render(<ToastViewportUI />);
        act(() => { showToast({ title: "Read this", durationMs: 2000 }); });
        const toast = screen.getByRole("status");
        const dismiss = screen.getByRole("button", { name: "Dismiss notification" });
        fireEvent.mouseEnter(toast);
        fireEvent.focus(dismiss);
        fireEvent.mouseLeave(toast);
        act(() => { vi.advanceTimersByTime(10000); });
        expect(toast).toBeVisible();
        fireEvent.blur(dismiss, { relatedTarget: document.body });
        act(() => { vi.advanceTimersByTime(2100); });
        expect(screen.queryByRole("status")).toBeNull();
    });

    it("replaces toasts that share a dedupe key", () => {
        render(<ToastViewportUI />);
        act(() => {
            showToast({ tone: "error", title: "First", dedupeKey: "poll" });
            showToast({ tone: "error", title: "Second", dedupeKey: "poll" });
        });
        const alerts = screen.getAllByRole("alert");
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toHaveTextContent("Second");
    });

    it("drops the oldest toast beyond the visible maximum", () => {
        render(<ToastViewportUI />);
        act(() => {
            for (let i = 0; i < MAX_VISIBLE_TOASTS + 2; i += 1) {
                showToast({ tone: "info", title: `Toast ${i}` });
            }
        });
        const items = screen.getAllByTestId("toast");
        expect(items).toHaveLength(MAX_VISIBLE_TOASTS);
        expect(items[0]).toHaveTextContent("Toast 2");
    });

    it("evicts chatter before an error the user still has to act on", () => {
        render(<ToastViewportUI />);
        act(() => {
            showToast({
                tone: "error",
                title: "Upload failed",
                message: "Details.",
                actions: [{ label: "Retry", onClick: () => {} }],
            });
            for (let i = 0; i < MAX_VISIBLE_TOASTS; i += 1) {
                showToast({ tone: "success", title: `Saved ${i}` });
            }
        });
        const items = screen.getAllByTestId("toast");
        expect(items).toHaveLength(MAX_VISIBLE_TOASTS);
        expect(items[0]).toHaveTextContent("Upload failed");
        expect(
            screen.getByRole("button", { name: "Retry" }),
        ).toBeInTheDocument();
        // The oldest success was dropped in its place.
        expect(screen.queryByText("Saved 0")).toBeNull();
    });

    it("falls back to the oldest when every toast is actionable", () => {
        render(<ToastViewportUI />);
        act(() => {
            for (let i = 0; i < MAX_VISIBLE_TOASTS + 1; i += 1) {
                showToast({
                    tone: "error",
                    title: `Error ${i}`,
                    message: "Details.",
                    actions: [{ label: "Retry", onClick: () => {} }],
                });
            }
        });
        const items = screen.getAllByTestId("toast");
        expect(items).toHaveLength(MAX_VISIBLE_TOASTS);
        expect(items[0]).toHaveTextContent("Error 1");
    });

    it("dismissToast ignores unknown ids", () => {
        render(<ToastViewportUI />);
        let id = "";
        act(() => {
            id = showToast({ title: "x" });
            dismissToast("nope");
        });
        expect(screen.getByRole("status")).toBeVisible();
        act(() => {
            dismissToast(id);
        });
        expect(screen.queryByRole("status")).toBeNull();
    });

    it("dismissToastsWithKey removes only the toast raised with that key", () => {
        render(<ToastViewportUI />);
        act(() => {
            showToast({ title: "session", dedupeKey: "auth-session" });
            showToast({ title: "other" });
        });
        act(() => {
            dismissToastsWithKey("auth-session");
            dismissToastsWithKey("unknown");
        });
        expect(screen.queryByText("session")).toBeNull();
        expect(screen.getByText("other")).toBeVisible();
    });

    it("labels the viewport as a region and leaves the live role to each toast", () => {
        render(<ToastViewportUI />);
        const region = screen.getByRole("region", { name: "Notifications" });
        // A live region wrapping live items is announced twice, or not at all.
        expect(region).not.toHaveAttribute("aria-live");
        act(() => {
            showToast({ tone: "error", title: "Failed" });
            showToast({ tone: "info", title: "FYI" });
        });
        expect(screen.getByRole("alert")).toHaveTextContent("Failed");
        expect(screen.getByRole("status")).toHaveTextContent("FYI");
    });

    it("does not steal focus, but focusToast can move it to a toast", () => {
        render(
            <>
                <button type="button">Elsewhere</button>
                <ToastViewportUI />
            </>,
        );
        const outside = screen.getByRole("button", { name: "Elsewhere" });
        outside.focus();
        let id = "";
        act(() => {
            id = showToast({
                tone: "error",
                title: "Failed",
                message: "Details.",
                actions: [{ label: "Retry", onClick: () => {} }],
            });
        });
        expect(document.activeElement).toBe(outside);

        let moved = false;
        act(() => {
            moved = focusToast(id);
        });
        expect(moved).toBe(true);
        expect(document.activeElement).toBe(screen.getByRole("alert"));
        expect(screen.getByRole("alert")).toHaveAttribute("tabindex", "-1");

        act(() => {
            dismissToast(id);
        });
        expect(focusToast(id)).toBe(false);
    });

    it("never gives two actions on one toast the same look", () => {
        render(<ToastViewportUI />);
        const looks = (labels: string[]) =>
            labels.map((name) => {
                const node =
                    screen.queryByRole("link", { name }) ??
                    screen.getByRole("button", { name });
                if (node.className.includes("bg-blue-600/90")) return "blue";
                if (node.className.includes("bg-gray-950/88")) return "black";
                return "text";
            });

        act(() => {
            showToast({
                tone: "error",
                title: "Failed",
                supportHref: "mailto:support@example.com",
                dedupeKey: "looks",
            });
        });
        expect(looks(["Contact support"])).toEqual(["black"]);

        act(() => {
            showToast({
                tone: "error",
                title: "Failed",
                message: "Details.",
                supportHref: "mailto:support@example.com",
                actions: [{ label: "Retry", onClick: () => {} }],
                dedupeKey: "looks",
            });
        });
        expect(looks(["Contact support", "Retry"])).toEqual(["text", "black"]);

        act(() => {
            showToast({
                tone: "error",
                title: "Failed",
                message: "Details.",
                supportHref: "mailto:support@example.com",
                actions: [
                    { label: "Retry", onClick: () => {} },
                    { label: "Sign in", onClick: () => {} },
                ],
                dedupeKey: "looks",
            });
        });
        expect(looks(["Contact support", "Retry", "Sign in"])).toEqual([
            "blue",
            "text",
            "black",
        ]);
    });
});
