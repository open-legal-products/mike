/**
 * Shared liquid-glass material names. The matching CSS lives in
 * LiquidGlassUI.css so the web app and Word add-in use the same light- and
 * dark-theme elevation recipes.
 */
export const LIQUID_GLASS_FLAT_CLASS = "liquid-glass-flat";
/**
 * Spans a fixed overlay across the app's content area rather than the
 * window; with `mx-auto` and a width it centres there. See ThemeTokensUI.css.
 */
export const CONTENT_AREA_INSET_X_CLASS = "content-area-inset-x";
export const LIQUID_GLASS_SUBTLE_CLASS = "liquid-glass-subtle";
export const LIQUID_GLASS_FLOAT_CLASS = "liquid-glass-float";
export const LIQUID_GLASS_MODAL_CLASS = "liquid-glass-modal";
export const LIQUID_GLASS_TRANSLUCENT_CLASS = "liquid-glass-translucent";
/** Translucent with an even edge, for a small surface its buttons fill. */
export const LIQUID_GLASS_TRANSLUCENT_EVEN_CLASS =
    `${LIQUID_GLASS_TRANSLUCENT_CLASS} liquid-glass-translucent-even`;
export const LIQUID_GLASS_TRANSLUCENT_ACTION_CLASS =
    `${LIQUID_GLASS_TRANSLUCENT_CLASS} liquid-glass-translucent-action`;
/**
 * Clear glass, for chrome that content shows through: header button groups
 * and the app sidebar. Added to a tier's class, on a positioned element whose
 * first child is `GlassBackdropUI`, which draws the glass itself.
 */
export const LIQUID_GLASS_CLEAR_CLASS = "liquid-glass-clear";
export const LIQUID_GLASS_HOVER_CLASS = "liquid-glass-hover";
export const LIQUID_GLASS_SELECTED_CLASS = "liquid-glass-selected";
export const LIQUID_GLASS_PRESSED_CLASS = "liquid-glass-pressed";
export const LIQUID_GLASS_GROUP_HOVER_CLASS = "liquid-glass-group-hover";
export const LIQUID_GLASS_MODAL_ROW_HOVER_CLASS =
    "liquid-glass-modal-row-hover";
export const LIQUID_GLASS_MODAL_ROW_SELECTED_CLASS =
    "liquid-glass-modal-row-selected";
