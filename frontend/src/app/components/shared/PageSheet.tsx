"use client";

import { createContext, useContext, type ComponentProps } from "react";
import { LIQUID_GLASS_FLOAT_CLASS } from "@/app/components/ui/liquid-surface";
import { cn } from "@/app/lib/utils";

/**
 * What the caller's page is laid out on: the window's own background (an
 * `OpenPage`), a glass sheet (a `PageSheet`), or neither.
 */
type PageSurface = "open" | "sheet" | null;

const PageSurfaceContext = createContext<PageSurface>(null);

/**
 * The surface of the caller's page. On a sheet, its header and toolbar drop
 * their own glass: glass on glass reads as clutter, not depth.
 */
export function usePageSurface() {
    return useContext(PageSurfaceContext);
}

/**
 * A whole page with a table, on the window's own background. Its header,
 * toolbar and table go inside.
 *
 * The sidebar keeps every page 8px from it. Its right side is the window's
 * edge, so that the header's and toolbar's own 12px is their buttons'
 * distance from it; the table keeps the sheet's room at that side itself.
 */
export function OpenPage({ children, className, ...props }: ComponentProps<"div">) {
    return (
        <PageSurfaceContext.Provider value="open">
            <div
                {...props}
                data-slot="open-page"
                className={cn(
                    "flex h-full min-h-0 flex-1 flex-col overflow-hidden",
                    className,
                )}
            >
                {children}
            </div>
        </PageSurfaceContext.Provider>
    );
}

/**
 * A whole page on one liquid-glass sheet, inset from the window's edges the
 * way the IDE's empty state is. Its header, toolbar and table go inside. It is
 * the sidebar's material (float), so the two read as a pair of panels. For a
 * tabular review, whose chat is a sheet beside it; other pages with a table
 * are an `OpenPage`.
 *
 * Only from md up, where the sidebar sits beside it, 8px away (the sidebar's
 * own margin). On a small screen the page is the window's own: no inset, no
 * glass (globals.css clears the material there), and the title moves into the
 * top bar.
 *
 * What is inside starts at its left edge, under its 1px border, so its title,
 * toolbar and table sit where an open page's do; the sheet clips that 1px.
 */
export function PageSheet({
    children,
    className,
    ...props
}: ComponentProps<"div">) {
    return (
        <PageSurfaceContext.Provider value="sheet">
            <div
                {...props}
                data-slot="page-sheet"
                className={cn(
                    "flex min-h-0 flex-1 flex-col overflow-hidden md:my-3 md:mr-3 md:rounded-2xl",
                    LIQUID_GLASS_FLOAT_CLASS,
                    className,
                )}
            >
                <div
                    data-slot="page-sheet-content"
                    className="-ml-px flex min-h-0 flex-1 flex-col"
                >
                    {children}
                </div>
            </div>
        </PageSurfaceContext.Provider>
    );
}
