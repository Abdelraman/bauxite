import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";

/** Widest a terminal grows (a minified file printed by mistake shouldn't make a 100,000-column grid); longer lines wrap there. */
const MAX_COLS = 500;

/**
 * Keeps long lines on one row: the terminal is as wide as its longest line and `host` scrolls sideways.
 * The terminal must be opened in `box`, a `.term-wide` element inside `host`.
 *
 * For read-only output (logs, deploys) only, never a shell: there the new width makes a full-screen app redraw,
 * and its output would set the width again, without end.
 */
export class NoWrap {
  private longest = 0; // longest logical line, in cells
  /** where measuring goes on; a marker, so it stays right when old scrollback is dropped */
  private from: ReturnType<Terminal["registerMarker"]> | undefined;
  private rows = 0;
  private frame = 0;
  private readonly subs: { dispose(): void }[];

  constructor(
    private readonly term: Terminal,
    private readonly fit: FitAddon,
    private readonly host: HTMLElement,
    private readonly box: HTMLElement,
  ) {
    this.subs = [term.onWriteParsed(() => this.schedule()), term.buffer.onBufferChange(() => this.schedule())];
    host.addEventListener("scroll", this.pinScrollbar);
  }

  /** Fits rows to the host, and columns to the host or the longest line. */
  layout(): void {
    const { term, host, box } = this;
    if (host.offsetParent === null) return;
    box.style.width = `${host.clientWidth}px`;
    const dims = this.fit.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols)) return;
    if (term.buffer.active.type === "normal") this.scan(); // output since the last frame
    const cols = Math.max(dims.cols, Math.min(this.longest, MAX_COLS));
    // cell width from the screen as drawn now (xterm repaints the new size a frame later)
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
    const cell = screen && term.cols ? screen.getBoundingClientRect().width / term.cols : 0;
    if (cols > dims.cols && cell) {
      const cs = getComputedStyle(term.element!);
      const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
      box.style.width = `${Math.ceil(cols * cell + pad + 14)}px`; // + room for the vertical scrollbar
      dims.rows = this.fit.proposeDimensions()?.rows || dims.rows; // the sideways scrollbar takes some height
    }
    if (cols !== term.cols || dims.rows !== term.rows) {
      term.resize(cols, dims.rows);
      // reflow moved rows around; everything above the cursor's line is measured already
      this.from?.dispose();
      const buf = term.buffer.active;
      let up = 0;
      while (buf.getLine(buf.baseY + buf.cursorY - up)?.isWrapped) up++;
      this.from = buf.type === "alternate" ? undefined : term.registerMarker(-up);
    }
    this.pinScrollbar();
  }

  /** The output was cleared: back to the visible width. */
  reset(): void {
    this.forget();
    this.host.scrollLeft = 0;
    this.layout();
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    for (const s of this.subs) s.dispose();
    this.from?.dispose();
    this.host.removeEventListener("scroll", this.pinScrollbar);
  }

  private forget(): void {
    this.longest = 0;
    this.from?.dispose();
    this.from = undefined;
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const { term } = this;
      if (term.buffer.active.type === "alternate") return;
      const before = this.longest;
      // measure what's left after `clear`, so the extra width goes too
      const buf = term.buffer.active;
      if (buf.length < this.rows || this.cleared()) this.forget();
      this.scan();
      this.rows = buf.length;
      if (this.longest !== before) this.layout();
    });
  }

  /** The cursor went back up and nothing is left below it (a multi-line progress display leaves its lines there). */
  private cleared(): boolean {
    const buf = this.term.buffer.active;
    const cursor = buf.baseY + buf.cursorY;
    if (!this.from || this.from.isDisposed || cursor >= this.from.line) return false;
    for (let y = cursor + 1; y <= this.from.line; y++) if (buf.getLine(y)?.translateToString(true).trim()) return false;
    return true;
  }

  /** Measures logical lines from `from` (a wrapped row continues the line above it). */
  private scan(): void {
    const { term } = this;
    const buf = term.buffer.active;
    const cursor = buf.baseY + buf.cursorY;
    const end = cursor + 1; // rows below the cursor are blank screen, not output
    const measure = (i: number, end: number): number => {
      let head = i;
      while (i < end) {
        let j = i + 1;
        while (j < end && buf.getLine(j)?.isWrapped) j++;
        // every row but the last is full width; the last counts up to its final non-blank cell
        const last = buf.getLine(j - 1)?.translateToString(true).trimEnd() ?? "";
        this.longest = Math.max(this.longest, (j - 1 - i) * term.cols + last.length + 1);
        head = i;
        i = j;
      }
      return head;
    };
    let head: number;
    if (this.from && !this.from.isDisposed) head = measure(Math.min(this.from.line, end), end);
    else {
      // first time, or the measured lines were erased: measure everything, even lines below the cursor (progress displays)
      if (this.from) this.longest = 0;
      head = measure(0, end);
      let below = cursor + 1;
      while (buf.getLine(below)?.isWrapped) below++;
      measure(below, buf.length);
    }
    this.from?.dispose();
    // the last line may still grow, so it's measured again
    this.from = term.registerMarker(head - cursor);
  }

  /** xterm's own scrollbar sits at the far right of the wide grid; keep it at the visible edge. */
  private readonly pinScrollbar = (): void => {
    const hidden = this.box.offsetWidth - this.host.clientWidth - this.host.scrollLeft;
    this.box.style.setProperty("--pin", `${-Math.max(0, hidden)}px`);
  };
}

/** The box a no-wrap terminal opens in. */
export const wideBox = (host: HTMLElement): HTMLElement =>
  host.appendChild(Object.assign(document.createElement("div"), { className: "term-wide" }));
