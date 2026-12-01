import type { EditAnnotation } from "../shared/types";

type EditFont = NonNullable<EditAnnotation["font"]>;

/** A font change in words, for the card of a formatting edit. */
export function describeEditFont(font: EditFont | undefined): string {
    if (!font) return "";
    const parts: string[] = [];
    if (font.family) parts.push(font.family);
    if (font.size !== undefined) parts.push(`${font.size} pt`);
    if (font.bold !== undefined) parts.push(font.bold ? "Bold" : "Not bold");
    if (font.italic !== undefined) parts.push(font.italic ? "Italic" : "Not italic");
    if (font.underline !== undefined) parts.push(font.underline ? "Underlined" : "Not underlined");
    return parts.join(", ");
}

/** Classes that show the change on the card's own preview of the words. */
export function editFontPreviewClass(font: EditFont | undefined): string {
    return [font?.bold && "font-bold", font?.italic && "italic", font?.underline && "underline"]
        .filter(Boolean)
        .join(" ");
}
