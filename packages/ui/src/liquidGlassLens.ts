/** Width of the curved rim, in px. The middle of the glass is flat. */
const BEZEL = 7;

/**
 * The displacement map of a pill of glass, as an image for `feImage`. Red
 * moves a pixel's sample sideways and green up or down; mid-grey leaves it
 * alone. Each edge samples from further inside, so content is squeezed and
 * mirrored at the rim and undistorted in the middle.
 */
export function liquidGlassLensMap({
    width,
    height,
}: {
    width: number;
    height: number;
}): string {
    const radius = Math.min(width, height) / 2;
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
        `<defs>` +
        `<linearGradient id="x"><stop stop-color="#f00"/><stop offset="1" stop-color="#000"/></linearGradient>` +
        `<linearGradient id="y" x2="0" y2="1"><stop stop-color="#0f0"/><stop offset="1" stop-color="#000"/></linearGradient>` +
        `</defs>` +
        `<rect width="100%" height="100%" fill="url(#x)"/>` +
        `<rect width="100%" height="100%" fill="url(#y)" style="mix-blend-mode:screen"/>` +
        `<rect x="${BEZEL}" y="${BEZEL}" width="${Math.max(0, width - BEZEL * 2)}" height="${Math.max(0, height - BEZEL * 2)}" rx="${Math.max(0, radius - BEZEL)}" fill="#808000" style="filter:blur(${BEZEL / 2}px)"/>` +
        `</svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
