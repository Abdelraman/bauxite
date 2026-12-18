import type { IDisposable, Terminal } from "@xterm/xterm";
import { remoteApi } from "./remoteApi";

// each server has its own history, shared by all of that server's terminals
const histories = new Map<string, string[]>();
const loading = new Map<string, Promise<void>>();

function loadHistory(serverId: string): void {
  if (loading.has(serverId)) return;
  const p = remoteApi
    .history(serverId)
    .then((list) => void histories.set(serverId, list))
    .catch(() => void loading.delete(serverId));
  loading.set(serverId, p);
}

function remember(serverId: string, cmd: string): void {
  remoteApi.historyAdd(serverId, cmd).catch(() => {});
  const history = histories.get(serverId);
  if (!history || cmd.startsWith(" ")) return;
  const trimmed = cmd.trim();
  const idx = history.indexOf(trimmed);
  if (idx >= 0) history.splice(idx, 1);
  history.push(trimmed);
}

/** Empties the remembered commands in place: open terminals keep suggesting what's typed from now on. */
export function forgetHistory(serverId?: string): void {
  for (const [id, list] of histories) if (!serverId || id === serverId) list.length = 0;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const PRINTABLE = /^[^\x00-\x1f\x7f]+$/;
/** prompts whose input isn't echoed: never suggest there or record what's typed */
const SECRET_PROMPT = /(password|passphrase|pin|token)[^:]*:\s*$/i;
/** how long to keep the ghost still when the screen disagrees with what was typed */
const HOLD_MS = 500;
/** keystrokes not echoed yet are drawn brighter than the suggestion itself */
const PENDING_OPACITY = "0.8";
const SUGGEST_OPACITY = "0.4";

interface Pos {
  y: number;
  x: number;
}

interface Spot {
  /** the command typed so far, including keystrokes the shell hasn't echoed yet */
  prefix: string;
  /** what the screen shows of it; the ghost starts at its end, the cursor */
  echoed: string;
  at: Pos;
  /** cells free after the cursor before something the shell drew there (a right prompt) */
  room: number;
}

/**
 * Fish-style suggestions: shows the rest of the newest matching past command as faded text
 * after the cursor; → or End accepts it, ⌥→ accepts one word, ⌥↑/⌥↓ (or Ctrl+↑/↓) cycle through older/newer matches.
 *
 * The command is anchored at `start`, where the cursor was when the first key was pressed.
 * Plain typing is tracked from keystrokes, so the suggestion updates without waiting for the echo:
 * keystrokes still in flight are drawn as part of the ghost, which stays pinned to the cursor.
 * After Tab, ↑ and other line edits the command is read back from the screen instead.
 */
export class Autosuggest {
  private start: Pos | null = null;
  /** what the prompt showed before `start`, to spot secret prompts and find the line again after a redraw */
  private promptText = "";
  /** keystrokes since `start`; null once the shell may have changed the line (Tab, arrows…) */
  private typed: string | null = "";
  /** Ctrl-R or a multi-line paste: the screen doesn't hold a single command */
  private noRecord = false;
  private suffix = "";
  /** rest of every past command matching the prefix, newest first; `pick` is the one shown */
  private matches: string[] = [];
  private pick = 0;
  /** the line right after → / End accepted a whole suggestion: show nothing more until the next key */
  private dismissed: string | null = null;
  /** the accepted text on its way through onData, so feed() doesn't count it as a new key */
  private accepting = "";
  private lastPrefix = "";
  private frame = 0;
  private lastInput = 0;
  /** the ghost is frozen until the echo arrives; don't let → accept it */
  private holding = false;
  private holdTimer: ReturnType<typeof setTimeout> | undefined;
  private cell = { w: 0, h: 0, left: 0, top: 0, dpr: 0 };
  private readonly ghost: HTMLDivElement;
  private readonly spans: HTMLSpanElement[] = [];
  private readonly subs: IDisposable[];

  constructor(
    private readonly term: Terminal,
    private readonly serverId: string,
    private readonly enabled: () => boolean = () => true,
  ) {
    loadHistory(serverId);
    this.ghost = document.createElement("div");
    Object.assign(this.ghost.style, {
      position: "absolute",
      display: "none",
      pointerEvents: "none",
      whiteSpace: "pre",
      zIndex: "5",
    });
    term.element!.appendChild(this.ghost);
    const update = (): void => this.schedule();
    this.subs = [
      term.onWriteParsed(update),
      term.onCursorMove(update),
      term.onScroll(update),
      term.onResize(() => this.refresh()),
    ];
    term.attachCustomKeyEventHandler((e) => this.onKey(e));
    // a web font finishing loading changes the cell size without changing cols/rows
    document.fonts.addEventListener("loadingdone", this.onFonts);
  }

  private readonly onFonts = (): void => this.refresh();

  /** Call with everything the user sends to the shell. */
  feed(data: string): void {
    if (data.startsWith(PASTE_START) && data.endsWith(PASTE_END)) {
      data = data.slice(PASTE_START.length, -PASTE_END.length);
    }
    if (this.accepting && data === this.accepting) this.accepting = "";
    else this.dismissed = null;
    if (data === "\r") {
      this.commit();
      this.start = null;
      this.noRecord = false;
      this.hide();
      return;
    }
    if (!this.start) this.anchor();
    if (data === "\x03") {
      // Ctrl-C abandons the line
      this.start = null;
      this.noRecord = false;
    } else if (data === "\x15") {
      // Ctrl-U clears it
      this.typed = "";
    } else if (data === "\x17") {
      // Ctrl-W deletes the word before the cursor; if the shell's idea of a word differs, locate() resyncs
      if (this.typed !== null) this.typed = this.typed.replace(/\S*\s*$/, "");
    } else if (data === "\x12" || /[\r\n]/.test(data)) {
      // reverse search redraws the line; a multi-line paste runs several commands
      this.noRecord = true;
      this.typed = null;
      if (data !== "\x12") this.start = null;
    } else if (this.typed === null) {
      // read from the screen until the next Enter
    } else if (data === "\x7f" || data === "\b") {
      this.typed = this.typed.slice(0, -1);
    } else if (PRINTABLE.test(data)) {
      this.typed += data;
    } else {
      this.typed = null;
    }
    // draw now rather than after the echo's round trip
    this.lastInput = performance.now();
    cancelAnimationFrame(this.frame);
    this.render();
  }

  /** A new session started. */
  reset(): void {
    this.dismissed = null;
    this.start = null;
    this.noRecord = false;
    this.hide();
  }

  /** Font, theme, size or setting changed. */
  refresh(): void {
    this.cell.w = 0;
    this.lastPrefix = "";
    this.schedule();
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.holdTimer);
    for (const s of this.subs) s.dispose();
    document.fonts.removeEventListener("loadingdone", this.onFonts);
    this.ghost.remove();
  }

  private anchor(): void {
    const buf = this.term.buffer.active;
    this.start = { y: buf.baseY + buf.cursorY, x: buf.cursorX };
    this.promptText = buf.getLine(this.start.y)?.translateToString(false, 0, this.start.x) ?? "";
    this.typed = "";
  }

  private commit(): void {
    const buf = this.term.buffer.active;
    if (this.noRecord || !this.start || buf.type !== "normal" || SECRET_PROMPT.test(this.promptText)) return;
    let cmd: string | null;
    if (this.typed !== null) {
      // the echo may still be in flight; it only has to agree with what was typed so far
      const echoed = this.screenText(this.cursor());
      cmd = echoed !== null && this.typed.startsWith(echoed) ? this.typed : null;
    } else {
      cmd = this.screenText();
    }
    if (cmd?.trim()) remember(this.serverId, cmd);
  }

  private cursor(): Pos {
    const buf = this.term.buffer.active;
    return { y: buf.baseY + buf.cursorY, x: buf.cursorX };
  }

  /**
   * The command line from `start` to `to` (or to the end of the line), joined across wrapped rows.
   * If the shell redrew the prompt elsewhere (a Tab completion list, Ctrl-L), `start` follows it.
   */
  private screenText(to?: Pos): string | null {
    const buf = this.term.buffer.active;
    const end = to ?? this.cursor();
    let head = end.y;
    while (head > 0 && buf.getLine(head)?.isWrapped) head--;
    const s = this.start!;
    if (head !== s.y) {
      // the line moved: look for the same prompt at the head of the cursor's line
      if (buf.getLine(head)?.translateToString(false, 0, s.x) !== this.promptText) return null;
      s.y = head;
    }
    let endY = end.y;
    if (!to) while (buf.getLine(endY + 1)?.isWrapped) endY++;
    if (endY === s.y && to && to.x < s.x) return null;
    let out = "";
    for (let y = s.y; y <= endY; y++) {
      const row = buf.getLine(y);
      if (!row) return null;
      const x0 = y === s.y ? s.x : 0;
      if (y < endY) out += row.translateToString(false, x0);
      else out += to ? row.translateToString(false, x0, to.x) : row.translateToString(true, x0);
    }
    return out;
  }

  private schedule(): void {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.render());
  }

  private hide(): void {
    this.holding = false;
    this.suffix = "";
    this.matches = [];
    this.lastPrefix = "";
    this.ghost.style.display = "none";
  }

  /**
   * Where the suggestion goes, and for which prefix; null when nothing should show.
   * 'wait' while the screen disagrees with what was just typed (an edit the shell hasn't echoed yet).
   */
  private locate(): Spot | "wait" | null {
    const buf = this.term.buffer.active;
    if (!this.enabled() || !histories.has(this.serverId) || !this.start) return null;
    if (buf.type !== "normal" || buf.viewportY !== buf.baseY || SECRET_PROMPT.test(this.promptText)) return null;
    const echoed = this.screenText(this.cursor());
    if (echoed === null) return null;
    const at = this.cursor();
    const recent = performance.now() - this.lastInput < HOLD_MS;
    let prefix = echoed;
    if (this.typed !== null && this.typed !== echoed) {
      if (this.typed.startsWith(echoed) || echoed.startsWith(this.typed)) {
        // typing or a deletion still on its way back from the shell
        prefix = this.typed;
      } else if (recent) {
        return "wait";
      } else {
        // the shell edited the line differently than predicted: trust the screen from now on
        this.typed = null;
      }
    }
    if (!prefix.trim() || at.y - buf.baseY >= this.term.rows) return null;
    // something already after the cursor: a mid-line edit, the shell's own suggestion, a right prompt
    const gap = buf.getLine(at.y)?.translateToString(false, at.x).search(/\S/) ?? -1;
    if (gap === 0) return recent && this.typed !== null ? "wait" : null;
    // only typed at the end of the line, so text further right is decoration: stop a cell short of it
    if (gap > 0 && this.typed === null) return null;
    return { prefix, echoed, at, room: gap > 0 ? gap - 1 : Infinity };
  }

  private hold(): void {
    this.holding = true;
    this.holdTimer = setTimeout(() => this.render(), HOLD_MS);
  }

  private render(): void {
    const spot = this.locate();
    clearTimeout(this.holdTimer);
    if (spot === "wait") {
      // keep the ghost where it is; recheck in case no echo ever comes
      return this.hold();
    }
    this.holding = false;
    if (!spot || spot.prefix === this.dismissed) return this.hide();
    if (spot.prefix !== this.lastPrefix) {
      this.lastPrefix = spot.prefix;
      this.matches = this.match(spot.prefix);
      this.pick = 0;
      this.suffix = this.matches[0] ?? "";
    }
    if (!this.suffix || !this.measure()) return this.hide();
    const full = spot.prefix + this.suffix;
    if (!full.startsWith(spot.echoed)) {
      // the screen still shows text a deletion removed, and the new suggestion doesn't cover it
      if (performance.now() - this.lastInput < HOLD_MS) return this.hold();
      return this.hide();
    }

    const { w, h, left, top } = this.cell;
    const buf = this.term.buffer.active;
    const pending = Math.max(0, [...spot.prefix].length - [...spot.echoed].length);
    const room = Math.min(this.term.cols - spot.at.x, spot.room);
    const rest = [...full.slice(spot.echoed.length)];
    const text = rest.slice(0, room);
    if (!text.length) return this.hide();
    const { fontFamily, fontSize, theme } = this.term.options;
    Object.assign(this.ghost.style, {
      display: "flex",
      left: `${left + spot.at.x * w}px`,
      top: `${top + (spot.at.y - buf.baseY) * h}px`,
      height: `${h}px`,
      lineHeight: `${h}px`,
      fontFamily,
      fontSize: `${fontSize}px`,
      color: theme?.foreground ?? "#fff",
    });
    // one box per cell so the text lines up with the terminal grid; boxes are reused
    text.forEach((ch, i) => {
      let span = this.spans[i];
      if (!span) {
        span = this.spans[i] = document.createElement("span");
        span.style.flexShrink = "0";
        this.ghost.appendChild(span);
      }
      span.style.width = `${w}px`;
      span.style.display = "";
      span.style.opacity = i < pending ? PENDING_OPACITY : SUGGEST_OPACITY;
      if (span.textContent !== ch) span.textContent = ch;
    });
    for (let i = text.length; i < this.spans.length; i++) this.spans[i].style.display = "none";
  }

  /** Cell size and grid offset, cached until the next resize/refresh or display change. False while hidden. */
  private measure(): boolean {
    if (this.cell.w > 0 && this.cell.dpr === window.devicePixelRatio) return true;
    const el = this.term.element;
    const screen = el?.querySelector<HTMLElement>(".xterm-screen");
    if (!el || !screen?.clientWidth) return false;
    const a = screen.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    this.cell = {
      // fractional sizes: clientWidth rounds, and the error grows with the column
      w: a.width / this.term.cols,
      h: a.height / this.term.rows,
      left: a.left - b.left,
      top: a.top - b.top,
      dpr: window.devicePixelRatio,
    };
    return true;
  }

  private match(prefix: string): string[] {
    const history = histories.get(this.serverId) ?? [];
    const out: string[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const cmd = history[i];
      if (cmd.length > prefix.length && cmd.startsWith(prefix)) out.push(cmd.slice(prefix.length));
    }
    return out;
  }

  private onKey(e: KeyboardEvent): boolean {
    if (!this.suffix || this.holding || e.type !== "keydown" || e.metaKey || e.shiftKey) return true;
    // ⌥ or Ctrl (macOS keeps Ctrl+↑/↓ for Mission Control unless those shortcuts are turned off)
    if (e.altKey !== e.ctrlKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      // swallow the key even with a single match, so the shell doesn't get a stray escape sequence
      e.preventDefault();
      const n = this.matches.length;
      if (n > 1) {
        this.pick = (this.pick + (e.key === "ArrowUp" ? 1 : n - 1)) % n;
        this.suffix = this.matches[this.pick];
        this.render();
      }
      return false;
    }
    if (e.ctrlKey) return true;
    let accept = "";
    if (e.altKey && e.key === "ArrowRight") accept = /^\s*\S+/.exec(this.suffix)?.[0] ?? "";
    else if (!e.altKey && (e.key === "ArrowRight" || e.key === "End")) accept = this.suffix;
    if (!accept) return true;
    e.preventDefault();
    if (accept === this.suffix) {
      this.dismissed = this.lastPrefix + accept;
      this.accepting = accept;
    }
    // goes through onData like typing, so it reaches the shell and feed()
    this.term.input(accept);
    return false;
  }
}
