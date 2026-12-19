import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { Project } from "./api";
import { fuzzy, marks } from "./fuzzy";
import { ChevronRight, Folder } from "./icons";

/** Something the palette's commands mode can run (⌘⇧P, or ">" typed in ⌘P). */
export type Command = {
  id: string;
  label: string;
  icon: ReactNode;
  /** Its own shortcut, shown at the end of the row. */
  keys?: string;
  /** The page that already shows: listed, but marked. */
  current?: boolean;
  run: () => void;
};

/** ⌘P palette: fuzzy-search the projects by name and host.
 *  Enter (or a click) opens the project, ⇧Enter opens its site in the browser,
 *  ⌘Enter shows its folder in Finder. The first row, picked by default,
 *  goes to the list of all projects.
 *  A query starting with ">" switches to commands (⌘⇧P opens it that way, like VS Code);
 *  deleting the ">" goes back to projects. */
export default function QuickOpen({
  projects,
  commands,
  startInCommands = false,
  recent,
  kindLabel,
  onPick,
  onAllProjects,
  onVisit,
  onClose,
}: {
  /** null while no machine runs: only commands can be searched then. */
  projects: Project[] | null;
  commands: Command[];
  /** Opened with ⌘⇧P: starts with ">" typed. */
  startInCommands?: boolean;
  /** Paths opened lately, newest first: listed first, and win ties while searching. */
  recent: string[];
  kindLabel: (p: Project) => string;
  onPick: (p: Project) => void;
  /** The "Go to all projects" row: shows the projects list. */
  onAllProjects: () => void;
  /** Its site was opened in the browser (⇧Enter). */
  onVisit: (p: Project) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState(startInCommands ? ">" : "");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => input.current?.focus(), []);

  // Recently opened first, then the rest in their usual order.
  const ordered = useMemo(() => {
    const rank = new Map(recent.map((path, i) => [path, i]));
    return (projects ?? [])
      .map((p, i) => ({ p, i }))
      .sort((a, b) => (rank.get(a.p.path) ?? recent.length + a.i) - (rank.get(b.p.path) ?? recent.length + b.i))
      .map(({ p }) => p);
  }, [projects, recent]);

  const cmdMode = q.startsWith(">");
  const cq = cmdMode ? q.slice(1).trim() : "";
  const cmdResults = useMemo(() => {
    if (!cmdMode) return [];
    if (!cq) return commands.map((c) => ({ c, hits: [] as number[] }));
    return commands
      .map((c) => {
        const m = fuzzy(cq, c.label);
        return m ? { c, hits: m.hits, score: m.score } : null;
      })
      .filter((r): r is { c: Command; hits: number[]; score: number } => !!r)
      .sort((a, b) => b.score - a.score);
  }, [cmdMode, cq, commands]);

  const results = useMemo(() => {
    if (cmdMode) return [];
    if (!q.trim()) return ordered.slice(0, 50).map((p) => ({ p, hits: [] as number[] }));
    return ordered
      .map((p) => {
        const byName = fuzzy(q, p.name);
        const byHost = p.host ? fuzzy(q, p.host) : null;
        const best = byName && (!byHost || byName.score >= byHost.score - 1) ? { ...byName, onName: true } : byHost ? { ...byHost, onName: false } : null;
        return best ? { p, hits: best.onName ? best.hits : [], score: best.score } : null;
      })
      .filter((r): r is { p: Project; hits: number[]; score: number } => !!r)
      .sort((a, b) => b.score - a.score)
      .slice(0, 50);
  }, [q, ordered, cmdMode]);

  // The "Go to all projects" row leads the list until the search stops matching it.
  const NAV_LABEL = "Go to all projects";
  const navHits = useMemo(() => {
    if (cmdMode || !projects) return null;
    if (!q.trim()) return [] as number[];
    const m = fuzzy(q, NAV_LABEL);
    return m ? m.hits : null;
  }, [q, cmdMode, projects]);
  const showNav = navHits !== null;
  const offset = showNav ? 1 : 0;
  const total = cmdMode ? cmdResults.length : results.length + offset;

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  type Action = "open" | "browser" | "finder";
  const actionFor = (e: { metaKey: boolean; shiftKey: boolean }): Action =>
    e.metaKey ? "finder" : e.shiftKey ? "browser" : "open";

  const goAll = () => {
    onAllProjects();
    onClose();
  };

  const runCommand = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };

  const choose = (p: Project | undefined, action: Action) => {
    if (!p) return;
    if (action === "finder") revealItemInDir(p.path);
    // Folders whose name can't be a hostname have no site; open the project instead.
    else if (action === "browser" && p.host) {
      openUrl(`https://${p.host}`);
      onVisit(p);
    }
    else onPick(p);
    onClose();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
      e.preventDefault();
      setSel((s) => Math.min(s + 1, total - 1));
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
      e.preventDefault();
      setSel((s) => Math.max(s - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (cmdMode) runCommand(cmdResults[sel]?.c);
      else if (showNav && sel === 0) goAll();
      else choose(results[sel - offset]?.p, actionFor(e));
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="overlay palette-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={cmdMode ? "Commands" : "Search projects"}>
        <input
          ref={input}
          className="palette-input"
          placeholder={cmdMode ? "Go to…" : "Search projects, or type > for commands…"}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
          spellCheck={false}
          autoComplete="off"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-activedescendant={sel < total ? `pal-${sel}` : undefined}
        />
        <div className="palette-list" id="palette-list" role="listbox" ref={list}>
          {cmdMode ? (
            cmdResults.length === 0 ? (
              <p className="palette-empty">No command matches “{cq}”.</p>
            ) : (
              cmdResults.map(({ c, hits }, i) => (
                <div
                  key={c.id}
                  id={`pal-${i}`}
                  data-i={i}
                  role="option"
                  aria-selected={i === sel}
                  className={`palette-item palette-cmd ${i === sel ? "sel" : ""}`}
                  onMouseMove={() => setSel(i)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    runCommand(c);
                  }}
                >
                  {c.icon}
                  <span className="palette-name">
                    {marks(c.label, hits).map((m, j) => (m.hit ? <mark key={j}>{m.s}</mark> : <span key={j}>{m.s}</span>))}
                  </span>
                  {c.current && <span className="palette-hint">Showing</span>}
                  {c.keys && <kbd className="palette-keys">{c.keys}</kbd>}
                </div>
              ))
            )
          ) : !projects ? (
            <p className="palette-empty">Projects show once a machine runs. Type <kbd>&gt;</kbd> for commands.</p>
          ) : (<>
          {showNav && (
            <div
              id="pal-0"
              data-i={0}
              role="option"
              aria-selected={sel === 0}
              className={`palette-item palette-nav ${sel === 0 ? "sel" : ""}`}
              onMouseMove={() => setSel(0)}
              onMouseDown={(e) => {
                e.preventDefault();
                goAll();
              }}
            >
              <ChevronRight />
              <span className="palette-name">
                {marks(NAV_LABEL, navHits).map((m, j) => (m.hit ? <mark key={j}>{m.s}</mark> : <span key={j}>{m.s}</span>))}
              </span>
              <span className="palette-hint">{projects.length} projects</span>
            </div>
          )}
          {results.length === 0 ? (
            !showNav && <p className="palette-empty">No project matches “{q}”.</p>
          ) : (
            results.map(({ p, hits }, j) => { const i = j + offset; return (
              <div
                key={p.path}
                id={`pal-${i}`}
                data-i={i}
                role="option"
                aria-selected={i === sel}
                className={`palette-item ${i === sel ? "sel" : ""}`}
                onMouseMove={() => setSel(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(p, actionFor(e));
                }}
              >
                <Folder />
                <span className="palette-name">
                  {marks(p.name, hits).map((m, j) => (m.hit ? <mark key={j}>{m.s}</mark> : <span key={j}>{m.s}</span>))}
                </span>
                <span className={`kind k-${p.kind}`}>{kindLabel(p)}</span>
                <span className="palette-host">{p.host ?? ""}</span>
              </div>
            ); })
          )}
          </>)}
        </div>
        <div className="palette-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
          {cmdMode ? (
            <>
              <span><kbd>↵</kbd> go</span>
              <span>delete <kbd>&gt;</kbd> for projects</span>
            </>
          ) : (
            <>
              <span><kbd>↵</kbd> open project</span>
              <span><kbd>⇧</kbd><kbd>↵</kbd> open in browser</span>
              <span><kbd>⌘</kbd><kbd>↵</kbd> show in Finder</span>
            </>
          )}
          <span><kbd>esc</kbd> close</span>
        </div>
      </div>
    </div>
  );
}
