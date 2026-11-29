"use client";

import type { HTMLAttributes, ReactElement, ReactNode } from "react";
import { twMerge } from "tailwind-merge";

export type TextSlabUIProps = Omit<
    HTMLAttributes<HTMLDivElement>,
    "children" | "className"
> & {
    children: ReactNode;
    className?: string;
};

/**
 * The inset slab that holds quoted or proposed text inside a card, such as an
 * excerpt or a tracked-change diff.
 *
 * Owns shape, padding, and fill only. Typography belongs to the caller, since
 * quoted source text is serif while a diff is sans.
 */
export function TextSlabUI({
    children,
    className,
    ...props
}: TextSlabUIProps): ReactElement {
    return (
        <div
            className={twMerge("rounded-xl bg-gray-100 px-3 py-2", className)}
            {...props}
        >
            {children}
        </div>
    );
}
