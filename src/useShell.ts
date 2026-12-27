import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ITheme, Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { api, errorText, TermOutput } from "./api";
import { Autosuggest } from "./autosuggest";
import { NoWrap, wideBox } from "./nowrap";

export const THEME = {
  background: "#1b1b18",
  foreground: "#e9e9e6",
  cursor: "#ff2d20",
  cursorAccent: "#1b1b18",
  selectionBackground: "#ff2d2055",
  black: "#1b1b18",
  red: "#ff5a4a",
  green: "#3ccf7f",
  yellow: "#f5b83d",
  blue: "#6aa6ff",
  magenta: "#c792ea",
  cyan: "#4fd1c5",
  white: "#e9e9e6",
  brightBlack: "#706f6c",
  brightRed: "#ff7a6b",
  brightGreen: "#6fe0a0",
  brightYellow: "#ffd27a",
  brightBlue: "#94bfff",
  brightMagenta: "#ddb3f5",
  brightCyan: "#7fe3d9",
  brightWhite: "#ffffff",
};

export type ShellState = "starting" | "open" | "ended";

/** Where a terminal's input goes and its output comes from. */
export type ShellIO = {
  write: (id: number, data: string) => Promise<void>;
  resize: (id: number, cols: number, rows: number) => Promise<void>;
  close: (id: number) => Promise<void>;
  outputEvent: string;
  exitEvent: string;
};

/** Shells in a machine or on the Mac (`term.rs`). */
export const LOCAL_IO: ShellIO = {
  write: api.termWrite,
  resize: api.termResize,
  close: api.termClose,
  outputEvent: "term-output",
  exitEvent: "term-exit",
};

/**
 * An xterm.js terminal wired to a backend PTY shell.
 * `open` starts the shell (given the terminal's size) and returns its id; a change
 * in `key` (or `restart()`) ends the shell and opens a fresh one.
 * Long lines stay on one row and the terminal scrolls sideways (`nowrap.ts`).
 */
export function useShell({
  open,
  key,
  active,
  fontSize,
  lineHeight,
  io = LOCAL_IO,
  endedText = "shell ended",
  suggestFor,
  theme = THEME,
}: {
  /** Colours; a change applies to the open shell. */
  theme?: ITheme;
  /** Suggest past commands typed in this server's terminals, as faded text after the cursor (SSH shells only: local shells have zsh's own). */
  suggestFor?: string;
  io?: ShellIO;
  endedText?: string;
  open: (cols: number, rows: number) => Promise<number>;
  key: string;
  active: boolean;
  fontSize: number;
  lineHeight: number;
}) {
  const idRef = useRef<number | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const wideRef = useRef<NoWrap | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const [state, setState] = useState<ShellState>("starting");
  const [error, setError] = useState<string | null>(null);
  // Set by the shell through the xterm title sequence (OSC 0/2), when it sends one.
  const [title, setTitle] = useState("");
  // Shown for a moment after a selection is copied.
  const [copied, setCopied] = useState(false);
  // Bumped to start a fresh shell after the old one ended.
  const [run, setRun] = useState(0);
  // Read when a shell opens; later changes go through the effect below.
  const fontRef = useRef(fontSize);
  fontRef.current = fontSize;
  const lineRef = useRef(lineHeight);
  lineRef.current = lineHeight;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const openRef = useRef(open);
  openRef.current = open;
  const ioRef = useRef(io);
  ioRef.current = io;
  const suggestRef = useRef<Autosuggest | null>(null);
  const suggestForRef = useRef(suggestFor);
  suggestForRef.current = suggestFor;
  const endedRef = useRef(endedText);
  endedRef.current = endedText;

  useEffect(() => {
    const el = host.current!;
    const term = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: fontRef.current,
      lineHeight: lineRef.current,
      cursorBlink: true,
      allowProposedApi: true,
      macOptionIsMeta: true,
      scrollback: 5000,
      theme: themeRef.current,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const box = wideBox(el);
    term.open(box);
    const wide = new NoWrap(term, fit, el, box, true);
    wide.layout();
    // The slab finishes its layout (flex, fonts) a moment after mount: fit again then.
    const settle = requestAnimationFrame(() => wide.layout());
    document.fonts?.ready.then(() => !closed && wide.layout());
    termRef.current = term;
    wideRef.current = wide;
    const suggest = suggestForRef.current ? new Autosuggest(term, suggestForRef.current) : null;
    suggestRef.current = suggest;
    setState("starting");
    setError(null);
    setTitle("");

    let id: number | null = null;
    let closed = false;
    const io = ioRef.current;
    // Output can arrive before the open call returns the id; hold it until then.
    const early: TermOutput[] = [];
    const unOut = listen<TermOutput>(io.outputEvent, ({ payload }) => {
      if (id === null) early.push(payload);
      else if (payload.id === id) term.write(payload.data);
    });
    const unExit = listen<number>(io.exitEvent, ({ payload }) => {
      if (payload === id) {
        setState("ended");
        term.write(`\r\n\x1b[2m[${endedRef.current}]\x1b[0m\r\n`);
      }
    });

    const input = term.onData((d) => {
      if (id === null) return;
      suggest?.feed(d);
      wide.revealCursor();
      io.write(id, d).catch(() => {});
    });
    const titled = term.onTitleChange((t) => setTitle(t));
    // Copy on select, like iTerm: the selection goes to the clipboard when the mouse is released.
    let copyTimer: ReturnType<typeof setTimeout> | undefined;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    const select = term.onSelectionChange(() => {
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        const text = term.getSelection();
        if (!text.trim()) return;
        writeText(text)
          .catch(() => navigator.clipboard?.writeText(text))
          .then(() => {
            setCopied(true);
            clearTimeout(hideTimer);
            hideTimer = setTimeout(() => setCopied(false), 1400);
          })
          .catch(() => {});
      }, 120);
    });
    const resize = term.onResize(({ cols, rows }) => id !== null && io.resize(id, cols, rows).catch(() => {}));

    let asked = { cols: 0, rows: 0 };
    Promise.all([unOut, unExit])
      .then(() => {
        asked = { cols: term.cols, rows: term.rows };
        return openRef.current(asked.cols, asked.rows);
      })
      .then((got) => {
        if (closed) {
          io.close(got);
          return;
        }
        id = got;
        idRef.current = got;
        // The terminal may have been resized while the shell was opening.
        if (term.cols !== asked.cols || term.rows !== asked.rows) io.resize(got, term.cols, term.rows).catch(() => {});
        for (const o of early) if (o.id === got) term.write(o.data);
        early.length = 0;
        suggest?.reset();
        setState("open");
        if (el.offsetParent !== null) term.focus();
      })
      .catch((e) => {
        setError(errorText(e));
        setState("ended");
      });

    const ro = new ResizeObserver(() => wide.layout());
    ro.observe(el);

    return () => {
      closed = true;
      cancelAnimationFrame(settle);
      ro.disconnect();
      input.dispose();
      titled.dispose();
      select.dispose();
      clearTimeout(copyTimer);
      clearTimeout(hideTimer);
      resize.dispose();
      unOut.then((f) => f());
      unExit.then((f) => f());
      if (id !== null) io.close(id);
      idRef.current = null;
      suggest?.dispose();
      suggestRef.current = null;
      wide.dispose();
      wideRef.current = null;
      term.dispose();
      box.remove();
      termRef.current = null;
    };
  }, [key, run]);

  // A new text size or line height from Settings applies to the open shell; the shell gets the new rows and columns.
  useEffect(() => {
    const term = termRef.current;
    if (!term || (term.options.fontSize === fontSize && term.options.lineHeight === lineHeight)) return;
    term.options.fontSize = fontSize;
    term.options.lineHeight = lineHeight;
    wideRef.current?.layout();
    suggestRef.current?.refresh();
  }, [fontSize, lineHeight]);

  useEffect(() => {
    const term = termRef.current;
    if (term && term.options.theme !== theme) term.options.theme = theme;
  }, [theme]);

  // Coming back to the tab: refit (it had no size while hidden) and focus.
  useEffect(() => {
    if (!active) return;
    requestAnimationFrame(() => {
      wideRef.current?.layout();
      termRef.current?.focus();
    });
  }, [active]);

  // Clears whatever is typed at the prompt (Ctrl-U), then runs the command.
  const runCommand = (cmd: string) => {
    const id = idRef.current;
    if (id === null) return;
    ioRef.current.write(id, `\x15${cmd}\r`).catch(() => {});
    termRef.current?.focus();
  };

  return { host, state, error, title, copied, runCommand, restart: () => setRun((r) => r + 1) };
}
