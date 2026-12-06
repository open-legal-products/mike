/**
 * Where the app-wide assistant panel sits and how wide it may be.
 *
 * From `ASSISTANT_PANEL_DOCKED_FROM` up it is a sheet beside the page, the way
 * a tabular review's chat is, and the page keeps the room below. On a narrower
 * window it floats over the page's right side instead of squeezing it.
 */
export const ASSISTANT_PANEL_DOCKED_FROM = 1024;
export const ASSISTANT_PANEL_DEFAULT_WIDTH = 380;
export const ASSISTANT_PANEL_MIN_WIDTH = 320;
export const ASSISTANT_PANEL_MAX_WIDTH = 720;
/** What the sidebar and the page keep between them when the panel is docked. */
const PAGE_ROOM = 640;
/** One press of an arrow key on the resize handle. */
export const ASSISTANT_PANEL_KEY_STEP = 24;

/** The widest the docked panel may be in a window this wide. */
export function assistantPanelMaxWidth(viewportWidth: number): number {
    return Math.max(
        ASSISTANT_PANEL_MIN_WIDTH,
        Math.min(ASSISTANT_PANEL_MAX_WIDTH, viewportWidth - PAGE_ROOM),
    );
}

/** `requested`, held between the panel's minimum and what the window allows. */
export function clampAssistantPanelWidth(
    requested: number,
    viewportWidth: number,
): number {
    if (!Number.isFinite(requested)) return ASSISTANT_PANEL_DEFAULT_WIDTH;
    return Math.round(
        Math.min(
            assistantPanelMaxWidth(viewportWidth),
            Math.max(ASSISTANT_PANEL_MIN_WIDTH, requested),
        ),
    );
}

/** Whether a window this wide has room for the panel beside the page. */
export function assistantPanelDocks(viewportWidth: number): boolean {
    return viewportWidth >= ASSISTANT_PANEL_DOCKED_FROM;
}
