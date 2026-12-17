import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { api, errorText, Project, TermOutput } from "./api";
import CommandBar from "./CommandBar";
import { presetsFor } from "./commands";
import { Check, Refresh, Server } from "./icons";

const THEME = {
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

/** A login shell in the machine, opened in the project folder. */
export default function TerminalPane({
  machine,
  project,
  active,
  favorites,
  favoritesScope,
  onFavorites,
  fontSize,
  lineHeight,
}: {
  fontSize: number;
  lineHeight: number;
  machine: string;
  project: Project;
  active: boolean;
  favorites: string[];
  /** Who shares the favorites: "Laravel" → every Laravel project. */
  favoritesScope: string;
  onFavorites: (list: string[]) => Promise<void>;
}) {
  const path = project.path;
  const idRef = useRef<number | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const [state, setState] = useState<"starting" | "open" | "ended">("starting");
  const [error, setError] = useState<string | null>(null);
  // Shown for a moment after a selection is copied.
  const [copied, setCopied] = useState(false);
  // Bumped to start a fresh shell after the old one ended.
  const [run, setRun] = useState(0);
  // Read when a shell opens; later changes go through the effect below.
  const fontRef = useRef(fontSize);
  fontRef.current = fontSize;
  const lineRef = useRef(lineHeight);
  lineRef.current = lineHeight;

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
      theme: THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    // The slab finishes its layout (flex, fonts) a moment after mount: fit again then.
    const settle = requestAnimationFrame(() => fit.fit());
    document.fonts?.ready.then(() => !closed && fit.fit());
    termRef.current = term;
    fitRef.current = fit;
    setState("starting");
    setError(null);

    let id: number | null = null;
    let closed = false;
    // Output can arrive before term_open returns the id; hold it until then.
    const early: TermOutput[] = [];
    const unOut = listen<TermOutput>("term-output", ({ payload }) => {
      if (id === null) early.push(payload);
      else if (payload.id === id) term.write(payload.data);
    });
    const unExit = listen<number>("term-exit", ({ payload }) => {
      if (payload === id) {
        setState("ended");
        term.write("\r\n\x1b[2m[shell ended]\x1b[0m\r\n");
      }
    });

    const input = term.onData((d) => id !== null && api.termWrite(id, d).catch(() => {}));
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
    const resize = term.onResize(({ cols, rows }) => id !== null && api.termResize(id, cols, rows).catch(() => {}));

    Promise.all([unOut, unExit])
      .then(() => api.termOpen(machine, path, term.cols, term.rows))
      .then((got) => {
        if (closed) {
          api.termClose(got);
          return;
        }
        id = got;
        idRef.current = got;
        for (const o of early) if (o.id === got) term.write(o.data);
        early.length = 0;
        setState("open");
        term.focus();
      })
      .catch((e) => {
        setError(errorText(e));
        setState("ended");
      });

    const ro = new ResizeObserver(() => {
      if (el.offsetParent !== null) fit.fit();
    });
    ro.observe(el);

    return () => {
      closed = true;
      cancelAnimationFrame(settle);
      ro.disconnect();
      input.dispose();
      select.dispose();
      clearTimeout(copyTimer);
      clearTimeout(hideTimer);
      resize.dispose();
      unOut.then((f) => f());
      unExit.then((f) => f());
      if (id !== null) api.termClose(id);
      idRef.current = null;
      term.dispose();
      termRef.current = null;
    };
  }, [machine, path, run]);

  // A new text size or line height from Settings applies to the open shell; the shell gets the new rows and columns.
  useEffect(() => {
    const term = termRef.current;
    if (!term || (term.options.fontSize === fontSize && term.options.lineHeight === lineHeight)) return;
    term.options.fontSize = fontSize;
    term.options.lineHeight = lineHeight;
    if (host.current?.offsetParent !== null) fitRef.current?.fit();
  }, [fontSize, lineHeight]);

  // Coming back to the tab: refit (it had no size while hidden) and focus.
  useEffect(() => {
    if (!active) return;
    requestAnimationFrame(() => {
      fitRef.current?.fit();
      termRef.current?.focus();
    });
  }, [active]);

  // Clears whatever is typed at the prompt (Ctrl-U), then runs the command.
  const runCommand = (cmd: string) => {
    const id = idRef.current;
    if (id === null) return;
    api.termWrite(id, `\x15${cmd}\r`).catch(() => {});
    termRef.current?.focus();
  };

  // The folder as the machine sees it: the Mac is mounted at /mnt/mac inside OrbStack.
  const linuxPath = path.startsWith("/mnt/mac/") ? path : `/mnt/mac${path}`;

  return (
    <div className={`console ${state}`}>
      <CommandBar
        groups={presetsFor(project)}
        favorites={favorites}
        favoritesScope={favoritesScope}
        onFavorites={onFavorites}
        run={runCommand}
        disabled={state !== "open"}
        status={
          <span className="console-state">
            <span className="console-dot" />
            {state === "starting" ? (
              <>Opening a Linux shell in {machine}…</>
            ) : state === "open" ? (
              <>
                <span className="console-machine" title={`Linux shell inside the OrbStack machine ${machine}`}>
                  <Server size={13} /> {machine}
                </span>
                <span className="console-path" title={linuxPath}>{linuxPath}</span>
              </>
            ) : (
              <>Shell ended</>
            )}
          </span>
        }
        extra={
          <>
          <span className={`copied ${copied ? "show" : ""}`} aria-live="polite">
            {copied && (
              <>
                <Check size={13} /> Copied
              </>
            )}
          </span>
          {state === "ended" && (
            <button className="cbtn" onClick={() => setRun((r) => r + 1)}>
              <Refresh size={14} /> New shell
            </button>
          )}
          </>
        }
      />
      {error && <div className="console-error">{error}</div>}
      <div className="term" ref={host} />
    </div>
  );
}
