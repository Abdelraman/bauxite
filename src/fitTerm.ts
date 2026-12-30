import type { Terminal } from "@xterm/xterm";

/** Room xterm keeps for its vertical scrollbar, in px (FitAddon's default). */
const SCROLLBAR = 14;

/**
 * Resizes the terminal to fill its parent element.
 *
 * Unlike FitAddon the answer depends only on the space and the font, never on the size the terminal has now.
 * xterm rounds the whole grid to full pixels, so FitAddon's cell size changes with the number of cells: at some
 * widths 145 columns ask for 146 and 146 for 145, and a full-screen app (nano, agy) flickers between the two.
 */
export function fitTerm(term: Terminal): void {
  const el = term.element;
  const parent = el?.parentElement;
  if (!el || !parent || parent.offsetParent === null) return;
  // Private, as in FitAddon: the public API has no cell size. `device` is the one before rounding.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const core = (term as any)._core;
  const cell = core._renderService.dimensions.device.cell as { width: number; height: number };
  const dpr = core._coreBrowserService.dpr as number;
  if (!cell.width || !cell.height) return;
  const space = getComputedStyle(parent);
  const pad = getComputedStyle(el);
  const px = parseFloat;
  const width = px(space.width) - px(pad.paddingLeft) - px(pad.paddingRight) - SCROLLBAR;
  const height = px(space.height) - px(pad.paddingTop) - px(pad.paddingBottom);
  const cols = Math.max(2, Math.floor((width * dpr) / cell.width));
  const rows = Math.max(1, Math.floor((height * dpr) / cell.height));
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
  if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
}
