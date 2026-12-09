import type { ReactNode } from "react";
import { SiteLogo } from "@/app/components/site-logo";
import { authGlassCardUIClassName } from "@mike/ui";

// A form step fits the narrow card; the provider grid wants room for two
// columns of cards.
const CARD_WIDTH_CLASS = {
    narrow: "max-w-md",
    wide: "max-w-2xl",
} as const;

export function OnboardingShell({
    step,
    title,
    description,
    width = "narrow",
    children,
}: {
    /**
     * "Step 2 of 4"; null while the count is not known yet (its line is kept
     * empty, so the card does not move when it arrives).
     */
    step: string | null;
    title: string;
    description?: string;
    width?: keyof typeof CARD_WIDTH_CLASS;
    children: ReactNode;
}) {
    return (
        <div className="relative flex min-h-dvh items-center justify-center bg-gray-50/80 px-6 py-24">
            <div className="absolute top-4 left-1/2 -translate-x-1/2 md:top-8">
                <SiteLogo size="lg" asLink />
            </div>
            <div className={`w-full ${CARD_WIDTH_CLASS[width]}`}>
                <div className={authGlassCardUIClassName}>
                    <p
                        aria-hidden={step === null || undefined}
                        className="mb-2 text-xs font-medium text-gray-400"
                    >
                        {step ?? "\u00a0"}
                    </p>
                    <h1 className="font-serif text-2xl font-medium text-gray-950">
                        {title}
                    </h1>
                    {description && (
                        <p className="mt-2 text-sm leading-relaxed text-gray-600">
                            {description}
                        </p>
                    )}
                    <div className="mt-6">{children}</div>
                </div>
            </div>
        </div>
    );
}
