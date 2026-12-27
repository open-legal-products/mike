"use client";

import { useEffect, useId, useRef, useState } from "react";
import { liquidGlassLensMap } from "./liquidGlassLens";

/** How far, in px, the rim bends what is behind it. */
const LENS_STRENGTH = 30;

/**
 * Only Chromium (and so WebView2, Word's host on Windows) draws an SVG filter
 * in `backdrop-filter`. Safari and Firefox drop the whole declaration, blur
 * included, and `CSS.supports` does not tell them apart, so ask the browser.
 */
function drawsBackdropLens(): boolean {
    const { userAgentData } = navigator as Navigator & {
        userAgentData?: { brands?: { brand: string }[] };
    };
    return (
        typeof ResizeObserver !== "undefined" &&
        !!userAgentData?.brands?.some(({ brand }) => brand === "Chromium")
    );
}

/**
 * The clear-glass layer: the fill, blur and lit rim behind the contents of a
 * `LIQUID_GLASS_CLEAR_CLASS` surface, which must be its parent. It is an
 * element of its own because a `backdrop-filter` on the surface would make it
 * the containing block of every `position: fixed` descendant.
 *
 * `lens` also bends what passes behind the rim, as thick glass does. Its map
 * is redrawn when the surface changes size, so keep it to compact controls.
 */
export function GlassBackdropUI({
    lens = false,
    density = "control",
}: {
    lens?: boolean;
    /** "panel" is thicker glass, for a surface that holds rows of text. */
    density?: "control" | "panel";
}) {
    const ref = useRef<HTMLSpanElement>(null);
    const filterId = `glass-lens-${useId().replace(/[^\w-]/g, "")}`;
    const [size, setSize] = useState<{ width: number; height: number } | null>(
        null,
    );

    useEffect(() => {
        const element = ref.current;
        if (!lens || !element || !drawsBackdropLens()) return;
        const observer = new ResizeObserver(() => {
            const width = element.offsetWidth;
            const height = element.offsetHeight;
            // Hidden at this screen size: nothing to bend.
            setSize(width && height ? { width, height } : null);
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [lens]);

    return (
        <span
            ref={ref}
            aria-hidden="true"
            data-slot="glass-backdrop"
            data-density={density}
            className="liquid-glass-backdrop"
            style={
                lens && size
                    ? { backdropFilter: `var(--liquid-glass-clear-lens-blur) url(#${filterId}) var(--liquid-glass-clear-tone)` }
                    : undefined
            }
        >
            {lens && size && (
                <svg width="0" height="0" className="absolute">
                    <filter
                        id={filterId}
                        filterUnits="userSpaceOnUse"
                        x="0"
                        y="0"
                        width={size.width}
                        height={size.height}
                        colorInterpolationFilters="sRGB"
                    >
                        <feImage
                            href={liquidGlassLensMap(size)}
                            x="0"
                            y="0"
                            width={size.width}
                            height={size.height}
                            result="map"
                        />
                        <feDisplacementMap
                            in="SourceGraphic"
                            in2="map"
                            scale={LENS_STRENGTH}
                            xChannelSelector="R"
                            yChannelSelector="G"
                        />
                    </filter>
                </svg>
            )}
        </span>
    );
}
