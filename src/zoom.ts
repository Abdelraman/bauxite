import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Settings, TERMINAL_FONT, TERMINAL_LINE_HEIGHT, UI_FONT } from "./api";

export const uiSize = (s: Settings | null) => s?.uiFontSize ?? UI_FONT.default;
export const terminalSize = (s: Settings | null) => s?.terminalFontSize ?? TERMINAL_FONT.default;
export const terminalLineHeight = (s: Settings | null) => s?.terminalLineHeight ?? TERMINAL_LINE_HEIGHT.default;

/** The interface text size as a page zoom: the stylesheet is laid out for 14 px. */
export const uiZoom = (s: Settings | null) => uiSize(s) / UI_FONT.default;

/**
 * Zooms the whole page, like ⌘+ in a browser, so every size in the stylesheet
 * scales together. Outside Tauri (dev in a browser) CSS zoom stands in.
 */
export async function applyZoom(zoom: number) {
  if ("__TAURI_INTERNALS__" in window) {
    try {
      await getCurrentWebview().setZoom(zoom);
      return;
    } catch {
      /* fall through to CSS */
    }
  }
  document.documentElement.style.setProperty("zoom", String(zoom));
}
