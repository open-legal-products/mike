// The top row is a bundled page without the web app's stylesheet, so it
// carries copies of the colours it shares with the web app. This fails when
// a copy drifts from the web app's token.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { ROW_COLOURS, ROW_HEIGHT } = require("./layout");

const read = (...parts) => fs.readFileSync(path.join(__dirname, ...parts), "utf8");
const shellCss = read("..", "pages", "shell.css");
const designTokens = read("..", "..", "..", "packages", "ui", "styles", "DesignTokensUI.css");
const themeTokens = read("..", "..", "..", "packages", "ui", "styles", "ThemeTokensUI.css");

// The declarations of the first rule whose selector is exactly `selector`.
function rule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, "m").exec(css);
  assert.ok(match, `no ${selector} rule`);
  return match[1];
}
function value(declarations, name) {
  const match = new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(declarations);
  assert.ok(match, `no ${name}`);
  return match[1].trim();
}
// A token's own colour, or the fallback of the variable it refers to.
const colour = (text) => /#[0-9a-f]{6}\b/i.exec(text)?.[0].toLowerCase();

for (const [theme, shellSelector, tokenSelector] of [
  ["light", ":root", ":root"],
  ["dark", ":root.dark", ".dark"],
]) {
  test(`the row's ${theme} colours are the web app's`, () => {
    const shell = rule(shellCss, shellSelector);
    const design = rule(designTokens, tokenSelector);
    const themeRule = rule(themeTokens, tokenSelector);
    assert.equal(value(shell, "--app-background"), value(design, "--app-background"));
    // The tab in front has the fill of the sidebar's selected row.
    assert.equal(value(shell, "--tab-active"), colour(value(themeRule, "--liquid-glass-selected-background")));
    assert.equal(value(shell, "--tab-hover"), colour(value(themeRule, "--liquid-glass-hover-background")));
    // What main.js paints before the row's page has loaded.
    assert.equal(ROW_COLOURS[theme], value(shell, "--app-background"));
    assert.equal(ROW_COLOURS[`${theme}Text`], value(shell, "--text"));
  });
}

test("the row is as tall in its stylesheet as the window makes it", () => {
  assert.equal(value(rule(shellCss, ":root"), "--row-height"), `${ROW_HEIGHT}px`);
});
