// Where things sit in the top row of the window. The row holds, from the left:
// the window's own buttons on a Mac (the traffic lights), Back and Forward,
// the tabs, and the + button. On Windows a menu button comes first and
// Windows draws its three window buttons at the right end.

/** Height of the top row. Each tab's page starts straight below it. */
const ROW_HEIGHT = 36;

/** The traffic lights are 12 px across, with 8 px between them. */
const TRAFFIC_LIGHT_SIZE = 12;
const TRAFFIC_LIGHT_GAP = 8;

/**
 * 12 px from the left, which is where the sidebar's edge is, and the same from
 * the top; the row's height leaves 12 px below them too.
 */
const TRAFFIC_LIGHTS = { x: 12, y: (ROW_HEIGHT - TRAFFIC_LIGHT_SIZE) / 2 };

/** Back and Forward start at least this far after the green button. */
const AFTER_TRAFFIC_LIGHTS = 16;

/** Without traffic lights the row's contents start this far from the edge. */
const EDGE_INSET = 12;

/**
 * The web app keeps 12 px clear above its sidebar and pages, which a browser
 * window needs and this window does not: the row is already there. Each tab's
 * page is told to give that space up.
 */
const PAGE_LIFT = 12;

/** Room kept clear at the right for the buttons Windows draws. */
const WINDOWS_BUTTONS_WIDTH = 138;

/**
 * The row's background and text, light and dark: the same values as
 * pages/shell.css, for what is drawn before that page loads and for the
 * buttons Windows draws over the row. tabs/shell-tokens.test.js compares them.
 */
const ROW_COLOURS = { light: "#f9fafb", dark: "#0b0f14", lightText: "#111827", darkText: "#f3f4f6" };

/** How far from the left edge the row's own controls begin. */
function controlsStart({ platform, fullScreen }) {
  if (platform !== "darwin" || fullScreen) return EDGE_INSET;
  return TRAFFIC_LIGHTS.x + 3 * TRAFFIC_LIGHT_SIZE + 2 * TRAFFIC_LIGHT_GAP + AFTER_TRAFFIC_LIGHTS;
}

/** The part of the window a tab's page fills. */
function pageBounds({ width, height }) {
  return { x: 0, y: ROW_HEIGHT, width: Math.max(0, width), height: Math.max(0, height - ROW_HEIGHT) };
}

module.exports = {
  ROW_HEIGHT,
  TRAFFIC_LIGHTS,
  TRAFFIC_LIGHT_SIZE,
  AFTER_TRAFFIC_LIGHTS,
  EDGE_INSET,
  PAGE_LIFT,
  WINDOWS_BUTTONS_WIDTH,
  ROW_COLOURS,
  controlsStart,
  pageBounds,
};
