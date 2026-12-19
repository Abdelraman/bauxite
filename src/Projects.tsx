import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { terminalLineHeight, terminalSize, uiZoom } from "./zoom";
import { api, AutoKind, errorText, Project, ProjectKind, RustApp, Settings, Worker } from "./api";
import { Folder, Refresh, Reveal, Stop } from "./icons";
import { useRefresh } from "./useRefresh";
import QuickOpen from "./QuickOpen";
import ProjectView from "./ProjectView";
import TechLogo from "./TechLogo";
import { Globe, Search } from "./icons";
import { AUTO_META, stopAndWait } from "./autoServices";
import { recentProjects, touchRecent } from "./recent";

/** One thing running for a project; `kind` is set when Bauxite can stop it (the Rust app server idles out on its own). */
export type RunningItem = { name: string; kind?: AutoKind };

/** What runs for a project: its Rust app server, queue worker or Horizon, Reverb, and the `<path>#<kind>` extras. */
export function runningItems(worker: Worker | undefined, reverb: Worker | undefined, extras: Worker[], rust?: RustApp): RunningItem[] {
  const out: RunningItem[] = [];
  if (rust?.status === "running") out.push({ name: "App server" });
  else if (rust?.status === "building") out.push({ name: "Building" });
  if (worker?.running) {
    const kind: AutoKind = worker.queue === "horizon" ? "horizon" : "queue";
    out.push({ name: AUTO_META[kind].name, kind });
  }
  if (reverb?.running) out.push({ name: AUTO_META.reverb.name, kind: "reverb" });
  for (const w of extras) {
    if (!w.running) continue;
    const kind = w.path.slice(w.path.lastIndexOf("#") + 1) as AutoKind;
    out.push({ name: AUTO_META[kind]?.name ?? kind, kind: AUTO_META[kind] ? kind : undefined });
  }
  return out;
}

/** Names of what runs for a project. */
export function runningNames(worker: Worker | undefined, reverb: Worker | undefined, extras: Worker[], rust?: RustApp): string[] {
  return runningItems(worker, reverb, extras, rust).map((i) => i.name);
}

export const KIND_LABEL: Record<ProjectKind, string> = {
  "laravel-rust": "Laravel for Rust",
  rust: "Rust",
  laravel: "Laravel",
  php: "PHP",
  node: "Node",
  static: "Static",
  unknown: "Other",
};

export default function Projects({
  settings,
  onSettings,
  machine,
  hidden = false,
  searchRequest = 0,
  listRequest = 0,
  onShow,
}: {
  /** Kept mounted behind another page (so open terminals keep running). */
  hidden?: boolean;
  /** Bumped by the app-wide ⌘P shortcut: opens the project search over whatever page is showing. */
  searchRequest?: number;
  /** Bumped when Projects is picked in the sidebar while showing: back to the list. */
  listRequest?: number;
  /** Brings the Projects page to the front (after a project is picked from the search elsewhere). */
  onShow?: () => void;
  settings: Settings | null;
  onSettings: (s: Settings) => void;
  /** The running machine shells and workers run in. */
  machine: string | null;
}) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dir = settings?.projectsDir ?? null;
  const [searching, setSearching] = useState(false);
  // The project picked in the search: scrolled to and highlighted for a moment.
  const [flash, setFlash] = useState<string | null>(null);
  // The project open in its own view (by path).
  const [openPath, setOpenPath] = useState<string | null>(null);
  // Projects opened lately, newest first: shown before the rest in the list and the search.
  const [recent, setRecent] = useState<string[]>(recentProjects);
  const openProject = useCallback((path: string) => {
    setOpenPath(path);
    setRecent(touchRecent(path));
  }, []);
  // Opening a project's site counts too: from Bauxite, or any visit nginx logs in the machine.
  const visited = useCallback((path: string) => setRecent(touchRecent(path)), []);
  useEffect(() => {
    const un = listen<string>("site-visit", ({ payload }) => visited(payload));
    return () => {
      un.then((f) => f());
    };
  }, [visited]);
  // Queue workers Bauxite runs, by project path.
  const [workers, setWorkers] = useState<Record<string, Worker>>({});

  useEffect(() => {
    api
      .queueWorkers()
      .then((list) => setWorkers(Object.fromEntries(list.map((w) => [w.path, w]))))
      .catch(() => {});
    const un = listen<Worker>("queue-worker", ({ payload }) => setWorkers((w) => ({ ...w, [payload.path]: payload })));
    return () => {
      un.then((f) => f());
    };
  }, []);
  // Reverb servers Bauxite runs, by project path.
  const [reverbs, setReverbs] = useState<Record<string, Worker>>({});
  useEffect(() => {
    api
      .reverbServers()
      .then((list) => setReverbs(Object.fromEntries(list.map((w) => [w.path, w]))))
      .catch(() => {});
    const un = listen<Worker>("reverb-server", ({ payload }) => setReverbs((r) => ({ ...r, [payload.path]: payload })));
    return () => {
      un.then((f) => f());
    };
  }, []);
  // Scheduler, Pulse and Vite processes, keyed `<path>#<kind>`.
  const [extras, setExtras] = useState<Record<string, Worker>>({});
  useEffect(() => {
    api
      .autostartWorkers()
      .then((list) => setExtras(Object.fromEntries(list.map((w) => [w.path, w]))))
      .catch(() => {});
    const un = listen<Worker>("autostart-worker", ({ payload }) => setExtras((x) => ({ ...x, [payload.path]: payload })));
    return () => {
      un.then((f) => f());
    };
  }, []);
  // Laravel-for-Rust apps the machine's daemon started on a visit to their .test site, by folder name.
  const [rustApps, setRustApps] = useState<Record<string, RustApp>>({});
  useEffect(() => {
    if (!machine) {
      setRustApps({});
      return;
    }
    let live = true;
    const poll = () =>
      api
        .rustApps(machine)
        .then((list) => live && setRustApps(Object.fromEntries(list.map((a) => [a.site, a]))))
        .catch(() => {});
    poll();
    // The daemon starts apps on a browser visit and stops them when idle, so there's no event to listen to.
    const t = setInterval(() => !hidden && poll(), 5000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [machine, hidden]);
  const rustOf = (path: string) => rustApps[path.slice(path.lastIndexOf("/") + 1)];
  const extrasOf = (path: string) => Object.values(extras).filter((w) => w.path.startsWith(`${path}#`));
  const onReverb = useCallback((path: string, w: Worker | null) => {
    setReverbs((all) => {
      const next = { ...all };
      if (w) next[path] = w;
      else delete next[path];
      return next;
    });
  }, []);
  const onWorker = useCallback((path: string, w: Worker | null) => {
    setWorkers((all) => {
      const next = { ...all };
      if (w) next[path] = w;
      else delete next[path];
      return next;
    });
  }, []);

  // The app-wide ⌘P opens the search, whichever page is showing.
  useEffect(() => {
    if (searchRequest) setSearching(true);
  }, [searchRequest]);

  // Projects picked in the sidebar while it shows: close the open project, like Back.
  useEffect(() => {
    if (!listRequest) return;
    setOpenPath((p) => {
      if (p) setFlash(p);
      return null;
    });
  }, [listRequest]);

  useEffect(() => {
    if (!flash) return;
    document.querySelector(`[data-path="${CSS.escape(flash)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    const t = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(t);
  }, [flash]);

  const load = useCallback(async () => {
    if (!dir) return;
    setError(null);
    try {
      setProjects(await api.projects());
    } catch (e) {
      setError(errorText(e));
    }
  }, [dir]);

  useEffect(() => {
    setProjects(null);
    load();
  }, [load]);
  const [refreshing, refresh] = useRefresh(load);

  const choose = async () => {
    const picked = await open({ directory: true, defaultPath: dir ?? undefined, title: "Projects folder" });
    if (typeof picked !== "string") return;
    try {
      onSettings(await api.setProjectsDir(picked));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const served = projects?.filter((p) => p.host).length ?? 0;
  const current = openPath ? projects?.find((p) => p.path === openPath) : undefined;

  // Portaled to the body so it shows over any page, even while this one is hidden.
  const palette =
    searching && projects
      ? createPortal(
          <QuickOpen
            projects={projects}
            recent={recent}
            kindLabel={(p) => KIND_LABEL[p.kind]}
            onPick={(p) => {
              openProject(p.path);
              onShow?.();
            }}
            onAllProjects={() => {
              setOpenPath((p) => {
                if (p) setFlash(p);
                return null;
              });
              onShow?.();
            }}
            onVisit={(p) => visited(p.path)}
            onClose={() => setSearching(false)}
          />,
          document.body,
        )
      : null;

  if (current) {
    return (
      <>
        {palette}
        <ProjectView
          key={current.path}
          hidden={hidden}
          project={current}
          machine={machine}
          worker={workers[current.path] ?? null}
          onWorker={(w) => onWorker(current.path, w)}
          reverb={reverbs[current.path] ?? null}
          onReverb={(w) => onReverb(current.path, w)}
          extras={extrasOf(current.path)}
          rustApp={rustOf(current.path)}
          autoServices={settings?.autoServices ?? true}
          favorites={settings?.favorites?.[current.kind] ?? []}
          favoritesScope={KIND_LABEL[current.kind]}
          // The window is zoomed by the interface size; undo that so the terminal shows its own size.
          terminalFontSize={terminalSize(settings) / uiZoom(settings)}
          terminalLineHeight={terminalLineHeight(settings)}
          onFavorites={async (list) => onSettings(await api.setFavorites(current.kind, list))}
          onBack={() => {
            setFlash(current.path);
            setOpenPath(null);
          }}
        />
      </>
    );
  }

  return (
    <section hidden={hidden}>
      {palette}
      <header className="page-head">
        <div>
          <h1>Projects</h1>
          <p className="lead">
            Every folder in your projects folder becomes a site at its own <code>.test</code> address.
          </p>
        </div>
        <div className="actions">
          {dir && (
            <button className="btn search-btn" onClick={() => setSearching(true)} disabled={!projects?.length}>
              <Search /> Search <kbd>⌘P</kbd>
            </button>
          )}
          {dir && (
            <button
              className={`btn icon ${refreshing ? "spinning" : ""}`}
              title={refreshing ? "Refreshing…" : "Refresh"}
              aria-busy={refreshing}
              disabled={refreshing}
              onClick={refresh}
            >
              <Refresh />
            </button>
          )}
          <button className={`btn ${dir ? "" : "primary"}`} onClick={choose}>
            <Folder /> {dir ? "Change folder" : "Choose folder"}
          </button>
        </div>
      </header>

      {error && <div className="banner error">{error}</div>}

      {!dir ? (
        <div className="empty">
          <Folder size={28} />
          <h2>Choose your projects folder</h2>
          <p className="muted">Pick the folder that holds your projects, such as ~/www or ~/Code.</p>
          <button className="btn primary" onClick={choose}>
            Choose folder
          </button>
        </div>
      ) : (
        <>
          <div className="folder-bar">
            <Folder />
            <code>{dir}</code>
            {projects && (
              <span className="muted">
                {projects.length} folders, {served} with a valid site name
              </span>
            )}
          </div>
          {!projects ? (
            <p className="muted">Reading {dir}…</p>
          ) : projects.length === 0 ? (
            <div className="empty">
              <h2>This folder is empty</h2>
              <p className="muted">Add a project folder to {dir} and refresh.</p>
            </div>
          ) : (
            <ProjectGroups
              projects={projects}
              running={(p) => runningItems(workers[p.path], reverbs[p.path], extrasOf(p.path), rustOf(p.path))}
              busy={refreshing}
              flash={flash}
              recent={recent}
              onOpen={openProject}
              onVisit={visited}
            />
          )}
          <p className="hint footnote">Sites open at their <code>.test</code> address once the machine serves them (orb-dev does today).</p>
        </>
      )}
    </section>
  );
}

/** Projects with something running first, under their own heading; the rest below. Each group lists the recently opened ones first. */
function ProjectGroups({
  projects,
  running,
  busy,
  flash,
  recent,
  onOpen,
  onVisit,
}: {
  projects: Project[];
  running: (p: Project) => RunningItem[];
  busy: boolean;
  flash: string | null;
  recent: string[];
  onOpen: (path: string) => void;
  /** The project's site was opened in the browser. */
  onVisit: (path: string) => void;
}) {
  const rank = new Map(recent.map((path, i) => [path, i]));
  // Stable sort: projects never opened keep their usual order after the recent ones.
  const byRecent = (a: { p: Project }, b: { p: Project }) => (rank.get(a.p.path) ?? recent.length) - (rank.get(b.p.path) ?? recent.length);
  const rows = projects.map((p) => ({ p, items: running(p) })).sort(byRecent);
  const active = rows.filter((r) => r.items.length);
  const idle = rows.filter((r) => !r.items.length);
  // Each running card hands over its own "stop everything" so the group button reuses the card's progress and error display.
  const stoppers = useRef(new Map<string, () => Promise<void>>());
  const registerStop = useCallback((path: string, fn: () => Promise<void>) => {
    stoppers.current.set(path, fn);
    return () => {
      if (stoppers.current.get(path) === fn) stoppers.current.delete(path);
    };
  }, []);
  const [stoppingAll, setStoppingAll] = useState(false);
  const stoppableRows = active.filter((r) => r.items.some((i) => i.kind));
  const stopAll = async () => {
    setStoppingAll(true);
    await Promise.allSettled(stoppableRows.map((r) => stoppers.current.get(r.p.path)?.()));
    setStoppingAll(false);
  };
  const cards = (list: typeof rows, register?: typeof registerStop) => (
    <div className={`cards ${busy ? "busy-dim" : ""}`}>
      {list.map(({ p, items }) => (
        <ProjectCard
          key={p.path}
          p={p}
          items={items}
          flash={flash === p.path}
          onOpen={() => onOpen(p.path)}
          onVisit={() => onVisit(p.path)}
          registerStop={register}
        />
      ))}
    </div>
  );
  if (!active.length) return cards(idle);
  return (
    <>
      <h3 className="list-title group-title">
        <span className="pulse" /> Running <span className="group-count">{active.length}</span>
        {stoppableRows.length > 1 && (
          <button
            className="btn ghost small group-stop-all"
            title={stoppingAll ? "Stopping…" : `Stop everything running in ${stoppableRows.map((r) => r.p.name).join(", ")}`}
            aria-busy={stoppingAll}
            disabled={stoppingAll}
            onClick={stopAll}
          >
            <Stop /> {stoppingAll ? "Stopping…" : "Stop all"}
          </button>
        )}
      </h3>
      {cards(active, registerStop)}
      {idle.length > 0 && (
        <>
          <h3 className="list-title group-title">
            All projects <span className="group-count">{idle.length}</span>
          </h3>
          {cards(idle)}
        </>
      )}
    </>
  );
}

function ProjectCard({
  p,
  items,
  flash,
  onOpen,
  onVisit,
  registerStop,
}: {
  p: Project;
  items: RunningItem[];
  flash: boolean;
  onOpen: () => void;
  onVisit: () => void;
  /** Lets the Running heading's "Stop all" stop this card's services; returns the unregister. */
  registerStop?: (path: string, fn: () => Promise<void>) => () => void;
}) {
  const names = items.map((i) => i.name);
  const active = items.length > 0;
  const shown = items.slice(0, 3);
  const stoppable = items.filter((i) => i.kind).map((i) => i.kind!);
  // Services being stopped from this card, and the last stop that failed.
  const [stopping, setStopping] = useState<Set<AutoKind>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const stop = async (kinds: AutoKind[]) => {
    kinds = kinds.filter((k) => !stopping.has(k));
    if (!kinds.length) return;
    setError(null);
    setStopping((s) => new Set([...s, ...kinds]));
    const results = await Promise.allSettled(kinds.map((k) => stopAndWait(() => api.autostartStop(p.path, k))));
    setStopping((s) => new Set([...s].filter((k) => !kinds.includes(k))));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) setError(errorText(failed.reason));
  };
  const stoppingAll = stoppable.length > 0 && stoppable.every((k) => stopping.has(k));
  const stopMine = useRef(() => stop(stoppable));
  stopMine.current = () => stop(stoppable);
  useEffect(() => registerStop?.(p.path, () => stopMine.current()), [p.path, registerStop]);
  return (
    <div
      data-path={p.path}
      role="button"
      tabIndex={0}
      className={`card ${active ? "active" : ""} ${flash ? "flash" : ""}`}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <span className="card-logo">
        <TechLogo name={p.name} kind={p.kind} />
        {active && <span className="status-dot" title={`Active: ${names.join(", ")} running`} />}
      </span>
      <div className="card-body">
        <div className="card-name" title={p.name}>{p.name}</div>
        <div className="card-meta">
          <span className={`kind-text t-${p.kind}`}>{KIND_LABEL[p.kind]}</span>
          {p.host ? <span className="card-host">{p.host}</span> : <span className="card-host bad">no site name</span>}
        </div>
        {active && (
          <div className="card-running" onClick={(e) => e.stopPropagation()}>
            {shown.map((i) =>
              i.kind ? (
                <button
                  key={i.name}
                  className={`run-chip stoppable ${stopping.has(i.kind) ? "stopping" : ""}`}
                  title={stopping.has(i.kind) ? `Stopping ${i.name}…` : `Stop ${i.name}`}
                  disabled={stopping.has(i.kind)}
                  onClick={() => stop([i.kind!])}
                >
                  {i.name}
                  <span className="x" aria-hidden>×</span>
                </button>
              ) : (
                <span key={i.name} className="run-chip" title={`${i.name} running`}>{i.name}</span>
              ),
            )}
            {items.length > shown.length && (
              <span className="run-chip more" title={`${names.slice(shown.length).join(", ")} running`}>
                +{items.length - shown.length}
              </span>
            )}
          </div>
        )}
        {error && <div className="card-error" title={error}>{error}</div>}
      </div>
      <div className="card-actions" onClick={(e) => e.stopPropagation()}>
        {stoppable.length > 0 && (
          <button
            className="btn ghost icon stop-all"
            title={stoppingAll ? "Stopping…" : `Stop ${stoppable.length > 1 ? "all: " : ""}${items.filter((i) => i.kind).map((i) => i.name).join(", ")}`}
            aria-busy={stoppingAll}
            disabled={stoppingAll}
            onClick={() => stop(stoppable)}
          >
            <Stop />
          </button>
        )}
        <button
          className="btn ghost icon"
          title={p.host ? `Open https://${p.host}` : "Rename the folder to lowercase to serve it"}
          disabled={!p.host}
          onClick={() => {
            if (!p.host) return;
            openUrl(`https://${p.host}`);
            onVisit();
          }}
        >
          <Globe />
        </button>
        <button className="btn ghost icon" title="Show in Finder" onClick={() => revealItemInDir(p.path)}>
          <Reveal />
        </button>
      </div>
    </div>
  );
}
