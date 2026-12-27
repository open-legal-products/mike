// Third-party stylesheets that are neither in a cascade layer nor scoped to
// their own widget beat every Tailwind utility, on every page, once any page
// has loaded them. fortune-sheet's defines a global `.sr-only`: after a visit
// to a page that bundles the spreadsheet viewer, it beat `md:not-sr-only` and
// header buttons such as the playbook's Run lost their labels until a reload.
// Such a stylesheet is imported through a CSS file that puts it in the
// `vendor` layer, which sits above Tailwind's base and below its utilities.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const appDir = path.resolve(__dirname, "../app");
const read = (relative: string) =>
    readFileSync(path.join(appDir, relative), "utf8");

function layerOrder(css: string) {
    const statement = css.match(/^@layer\s+([\w\s,-]+);/m);
    return statement?.[1].split(",").map((name) => name.trim()) ?? [];
}

describe("vendor stylesheet layering", () => {
    it.each([
        ["globals.css"],
        ["components/shared/views/fortuneSheet.css"],
    ])("%s places vendor between Tailwind's base and its utilities", (file) => {
        const css = read(file);
        const order = layerOrder(css);
        expect(order.indexOf("base")).toBeGreaterThanOrEqual(0);
        expect(order.indexOf("vendor")).toBeGreaterThan(order.indexOf("base"));
        expect(order.indexOf("utilities")).toBeGreaterThan(
            order.indexOf("vendor"),
        );
        // The first statement of a layer fixes its place, so the order has to
        // come before anything (Tailwind included) that names these layers.
        expect(css.indexOf("@layer")).toBeLessThan(css.indexOf("@import"));
    });

    it("loads fortune-sheet's stylesheet only inside the vendor layer", () => {
        expect(read("components/shared/views/fortuneSheet.css")).toMatch(
            /@import\s+"@fortune-sheet\/react\/dist\/index\.css"\s+layer\(vendor\);/,
        );
        expect(read("components/shared/views/SpreadsheetView.tsx")).not.toMatch(
            /@fortune-sheet\/react\/dist\/index\.css/,
        );
    });
});
