// Kept apart from PageHeader.tsx so a page can take the title's style
// without depending on the header component itself.

/**
 * The display style of a page's title, shared by a plain title (an `<h1>`
 * passed as the header's children) and the breadcrumbs, so the two are the
 * same size on every page, and the size of the sidebar's workspace name.
 * Below the display headings used for empty states: a page title sits beside
 * the header's controls, and at their size it crowded them.
 */
export const PAGE_HEADER_TITLE_CLASS = "font-serif text-lg font-medium";

/**
 * The row on a page sheet, the mirror of the sidebar's header beside it. Both
 * panels start 12px down plus a 1px border; this 36px row and the sidebar's
 * 28px header inside its 4px padding both have their middle 18px further
 * down, so the title sits on the logo text's line. The 28px buttons sit 4px
 * from the sheet's top and right edges, as the sidebar's toggle does from its
 * own (the group's 4px padding, with no margin of the row's). The title stays
 * 12px in: that is the line of the toolbar's first pill and the table's first
 * column beneath it. 12px below the row, as below an open page's header, so
 * the toolbar is as far beneath it on either.
 */
export const PAGE_HEADER_SHEET_ROW_CLASS = "h-9 shrink-0 ml-3 mb-3";

/**
 * The height and padding of the row a page's title sits in, which is what
 * puts the title on the same line as the sidebar's logo text. Beside the
 * sidebar (md and up) that row is 36px tall and starts 12px down plus the
 * sidebar's 1px border, so its middle is 31px down. The 38px of content here
 * (a button group's height) starts 12px down, which puts its middle there
 * too, and the minimum height holds that 38px for a header with only a
 * title. The same 12px at the sides, below, and at every screen size: the
 * top bar that takes the header's place on a small screen has it as well.
 */
export const PAGE_HEADER_ROW_CLASS = "min-h-[62px] px-3 pb-3 pt-3";
