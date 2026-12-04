/**
 * The one card every notice in Mike is drawn with.
 *
 * Two components show notices, and both render this card so they cannot
 * drift apart visually:
 *
 * - `ToastViewportUI` (./ToastUI.tsx) stacks cards raised from anywhere with
 *   `showToast()`, including code that has no React component, and closes
 *   them on a timer.
 * - `WarningPopup` (app/components/popups/WarningPopup.tsx) shows a warning
 *   that stays until the user closes it. The web app draws every error with
 *   it, including the ones raised through `showToast()`.
 *
 * A notice that belongs in the page's flow rather than the floating column
 * (a conflict to resolve in an editor, an error under a form, a status in a
 * panel) renders this card directly where it sits, with `role` set by the
 * caller and no `onDismiss` when it cannot be closed.
 *
 * This file owns the look (glass surface, tone icon, title, message, action
 * row, dismiss button). It owns no behaviour: no timers, no portal, no
 * positioning, no Escape key. Those belong to its callers.
 */

import type { HTMLAttributes, ReactNode, Ref } from "react";
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import { AlertCircle, CheckCircle2, Info } from "lucide-react";
import { LIQUID_GLASS_FLOAT_CLASS } from "./LiquidGlassUI";
import { pillButtonUIClassName } from "./PillButtonUI.styles";
import { textButtonUIClassName } from "./TextButtonUI.styles";
import { CloseButton } from "./CloseButton";
import type { ToastTone } from "@mike/client";

/** Same three tones as the toast store, so a toast's tone is a card's tone. */
export type NoticeTone = ToastTone;

const toneIcon: Record<NoticeTone, ReactNode> = {
    error: (
        <AlertCircle className="h-3 w-3 shrink-0 text-red-600" aria-hidden />
    ),
    // Success and info use the -700 shades because those are the ones
    // globals.css remaps for dark mode; an unmapped one stays dark on dark
    // glass.
    success: (
        <CheckCircle2
            className="h-3 w-3 shrink-0 text-emerald-700"
            aria-hidden
        />
    ),
    info: <Info className="h-3 w-3 shrink-0 text-blue-700" aria-hidden />,
};

/** The title (and icon) take the tone's colour; the message stays black. */
const toneTitleClass: Record<NoticeTone, string> = {
    error: "text-red-600",
    success: "text-emerald-700",
    info: "text-blue-700",
};

/**
 * How much weight an action in the card's `actions` row carries. No two
 * actions on one card share a look: the primary is a black pill, the
 * secondary plain text beside it, and a third a blue pill at the left.
 */
export type NoticeActionEmphasis = "primary" | "secondary" | "tertiary";

/**
 * The emphasis of the action at `index` in a row of `count`. The last
 * action is the primary one, the one before it secondary.
 */
export function noticeActionEmphasis(
    index: number,
    count: number,
): NoticeActionEmphasis {
    const fromEnd = count - 1 - index;
    if (fromEnd <= 0) return "primary";
    return fromEnd === 1 ? "secondary" : "tertiary";
}

/** Class for a button or link placed in the card's `actions` row. */
export function noticeActionClassName(
    emphasis: NoticeActionEmphasis = "primary",
) {
    if (emphasis === "secondary") {
        // `h-7` matches the small pill beside it. Darker than a plain text
        // button's muted grey, so it reads as a choice beside the pill; both
        // shades are remapped for dark mode in globals.css.
        return textButtonUIClassName({
            size: "sm",
            className:
                "h-7 text-gray-700 hover:text-gray-950 disabled:hover:text-gray-700",
        });
    }
    return pillButtonUIClassName({
        tone: emphasis === "primary" ? "black" : "blue",
        size: "sm",
        // `mr-auto` puts a third action at the left of the row, apart from
        // the two on the right.
        className: emphasis === "tertiary" ? "mr-auto" : undefined,
    });
}

export interface NoticeCardUIProps
    extends Omit<HTMLAttributes<HTMLDivElement>, "title" | "children"> {
    tone?: NoticeTone;
    /**
     * Required: every notice leads with a short headline. A one-line
     * confirmation ("You're back online") is a title with no message.
     */
    title: ReactNode;
    /** The sentence or two under the title. */
    message?: ReactNode;
    /** Extra content aligned with the message (lists, links, setup steps). */
    children?: ReactNode;
    /** Replaces the tone's default icon. */
    icon?: ReactNode;
    /** Buttons or links for the bottom-right action row. */
    actions?: ReactNode;
    /**
     * Closes the notice. Leave it out for a notice the user cannot close (one
     * in the page's flow that asks for a choice or describes what is shown):
     * the card then has no close button.
     */
    onDismiss?: () => void;
    /** Accessible name of the close button. */
    dismissLabel?: string;
    ref?: Ref<HTMLDivElement>;
}

export function NoticeCardUI({
    tone = "error",
    title,
    message,
    children,
    icon,
    actions,
    onDismiss,
    dismissLabel = "Dismiss notification",
    className,
    ref,
    ...rest
}: NoticeCardUIProps) {
    const toneIconNode = icon ?? toneIcon[tone];

    // Every popup and toast in the app moves with this markup, so change it
    // only on purpose. The dismiss control is the shared `CloseButton`, the
    // same one modals and side panels use.
    return (
        <div
            ref={ref}
            data-tone={tone}
            {...rest}
            className={twMerge(
                clsx(
                    // 12px of padding on every side.
                    "pointer-events-auto relative flex rounded-2xl p-3 text-xs",
                    LIQUID_GLASS_FLOAT_CLASS,
                    // Only visible when a toast is focused with the keyboard.
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
                ),
                className,
            )}
        >
            <div className={clsx("flex min-w-0 flex-1 items-start gap-1.5", toneTitleClass[tone])}>
                <div className="flex shrink-0 items-center h-5">
                    {toneIconNode}
                </div>
                {/* One text column keeps every line aligned for any icon width. */}
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    {/* Clear of the close button beside its first line. */}
                    <div className={clsx(
                        onDismiss && "pr-5",
                        "text-sm font-medium",
                        (message || children) && "mb-1",
                    )}>
                        {title}
                    </div>
                    {message ? (
                        <div className="text-black">
                            {message}
                        </div>
                    ) : null}
                    {children}
                    {actions ? (
                        <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
                            {actions}
                        </div>
                    ) : null}
                </div>
            </div>
            {onDismiss ? (
                <CloseButton
                    onClick={onDismiss}
                    label={dismissLabel}
                    size="sm"
                    // Centred on the title's 20px line, 12px from the side.
                    className="absolute right-3 top-3.5"
                />
            ) : null}
        </div>
    );
}
