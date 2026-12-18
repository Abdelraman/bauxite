import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "./api";
import { Check, Plus, TerminalIcon } from "./icons";
import { ShellState, useShell } from "./useShell";

type Tab = { id: number; title: string; state: ShellState };

/**
 * The Mac's own terminal: the user's login shell on macOS (not inside OrbStack),
 * in tabs. Stays mounted while hidden so the shells keep running between pages.
 */
export default function MacTerminal({
  visible,
  fontSize,
  lineHeight,
}: {
  visible: boolean;
  fontSize: number;
  lineHeight: number;
}) {
  const seq = useRef(1);
  const [tabs, setTabs] = useState<Tab[]>([{ id: 1, title: "", state: "starting" }]);
  const [current, setCurrent] = useState(1);

  const add = useCallback(() => {
    const id = ++seq.current;
    setTabs((t) => [...t, { id, title: "", state: "starting" }]);
    setCurrent(id);
  }, []);

  // The latest tabs and current tab, so close() can run from a shell's exit without going stale.
  const live = useRef({ tabs, current });
  live.current = { tabs, current };

  // Closing the last tab opens a fresh one, so the page is never empty.
  const close = useCallback((id: number) => {
    const { tabs: list, current: cur } = live.current;
    const at = list.findIndex((t) => t.id === id);
    if (at < 0) return;
    let next = list.filter((t) => t.id !== id);
    if (!next.length) next = [{ id: ++seq.current, title: "", state: "starting" }];
    live.current = { tabs: next, current: cur === id ? next[Math.min(at, next.length - 1)].id : cur };
    setTabs(next);
    setCurrent(live.current.current);
  }, []);

  const patch = useCallback((id: number, change: Partial<Tab>) => {
    setTabs((list) => list.map((t) => (t.id === id ? { ...t, ...change } : t)));
  }, []);

  // ⌘W (the app menu's Close Tab) closes the current tab, never the window.
  useEffect(() => {
    if (!visible) return;
    const un = listen("close-tab", () => close(live.current.current));
    return () => {
      un.then((f) => f());
    };
  }, [visible, close]);

  // ⌘T opens a tab; ⌘1…9 jumps to one; ⌘⇧[ and ⌘⇧] step through them.
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.altKey || e.ctrlKey) return;
      if (!e.shiftKey && e.key === "t") {
        e.preventDefault();
        add();
      } else if (!e.shiftKey && e.key >= "1" && e.key <= "9") {
        e.preventDefault();
        const n = Number(e.key);
        const pick = n === 9 ? tabs[tabs.length - 1] : tabs[n - 1];
        if (pick) setCurrent(pick.id);
      } else if (e.shiftKey && (e.code === "BracketLeft" || e.code === "BracketRight")) {
        e.preventDefault();
        const at = tabs.findIndex((t) => t.id === current);
        const step = e.code === "BracketLeft" ? -1 : 1;
        setCurrent(tabs[(at + step + tabs.length) % tabs.length].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, tabs, current, add]);

  const active = tabs.find((t) => t.id === current) ?? tabs[0];

  return (
    <div className="mac-term" hidden={!visible}>
      <div className={`console mac-console ${active.state}`}>
        <div className="tabbar" role="tablist">
          {tabs.map((t, i) => (
            <div
              key={t.id}
              className={`ttab ${t.id === current ? "on" : ""} ${t.state}`}
              role="tab"
              aria-selected={t.id === current}
              title={`${t.title || "Mac shell"} · ⌘${i < 8 ? i + 1 : 9}`}
              onMouseDown={(e) => {
                // Middle click closes, like a browser tab.
                if (e.button === 1) {
                  e.preventDefault();
                  close(t.id);
                }
              }}
            >
              <button className="ttab-pick" onClick={() => setCurrent(t.id)}>
                <span className="ttab-dot" />
                <span className="ttab-name">{t.title || `Terminal ${i + 1}`}</span>
              </button>
              <button className="ttab-x" aria-label="Close tab" onClick={() => close(t.id)}>
                ×
              </button>
            </div>
          ))}
          <button className="ttab-add" onClick={add} title="New tab (⌘T)" aria-label="New tab">
            <Plus size={15} />
          </button>
          <span className="tabbar-fill" />
          <span className="mac-badge" title="Your macOS shell, not the OrbStack machine">
            <TerminalIcon size={13} /> macOS
          </span>
        </div>
        {tabs.map((t) => (
          <MacShell
            key={t.id}
            id={t.id}
            active={visible && t.id === current}
            fontSize={fontSize}
            lineHeight={lineHeight}
            onChange={patch}
            onExit={close}
          />
        ))}
      </div>
    </div>
  );
}

/** One tab's shell; when it ends (`exit`), its tab closes, like Terminal.app. */
function MacShell({
  id,
  active,
  fontSize,
  lineHeight,
  onChange,
  onExit,
}: {
  id: number;
  active: boolean;
  fontSize: number;
  lineHeight: number;
  onChange: (id: number, change: Partial<Tab>) => void;
  onExit: (id: number) => void;
}) {
  const { host, state, error, title, copied } = useShell({
    open: (cols, rows) => api.termOpenMac(cols, rows),
    key: "mac",
    active,
    fontSize,
    lineHeight,
  });
  const opened = useRef(false);

  useEffect(() => {
    onChange(id, { state, title });
    if (state === "open") opened.current = true;
    // A shell that opened and then ended closes its tab; one that failed to open stays to show why.
    if (state === "ended" && opened.current && !error) onExit(id);
  }, [id, state, title, error, onChange, onExit]);

  return (
    <div className="mac-shell" hidden={!active}>
      {error && <div className="console-error">{error}</div>}
      <span className={`copied mac-copied ${copied ? "show" : ""}`} aria-live="polite">
        {copied && (
          <>
            <Check size={13} /> Copied
          </>
        )}
      </span>
      <div className="term" ref={host} />
    </div>
  );
}
