import { useCallback, useEffect, useRef, useState } from "react";
import BrandBanner from "./BrandBanner";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, Distro, Entry, errorText, Machine, OrbStatus, Settings } from "./api";
import { Activity, Cloud, Steps, Folder, Gear, Grid, Mark, Plus, Refresh, Server, SidebarIcon, TerminalIcon, Trash } from "./icons";
import MacTerminal from "./MacTerminal";
import ConfirmDelete from "./ConfirmDelete";
import PasswordField, { DEFAULT_DB_PASSWORD, validPassword } from "./PasswordField";
import MachineDetail from "./MachineDetail";
import MachineStats from "./MachineStats";
import { useRefresh } from "./useRefresh";
import Projects from "./Projects";
import SettingsPage from "./SettingsPage";
import QuickOpen, { Command } from "./QuickOpen";
import EnvToasts from "./EnvToasts";
import { UpdateCard, useAppUpdate } from "./updates";
import ServicesPage from "./ServicesPage";
import ServersPage from "./ServersPage";
import RecipesPage from "./RecipesPage";
import { OpenRecipes, useRecipeRuns, useRecipeServerChanges } from "./recipeApi";
import Dashboard from "./Dashboard";
import { applyZoom, terminalLineHeight, terminalSize, uiZoom } from "./zoom";
import { RemoteColors } from "./remoteTheme";
import { useTheme } from "./theme";
import "./App.css";
import DialogClose from "./DialogClose";

type Page = "dashboard" | "machines" | "projects" | "services" | "terminal" | "servers" | "recipes";

export default function App() {
  const [status, setStatus] = useState<OrbStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Opens on the Dashboard once a machine runs; until then Machines shows in its place.
  const [page, setPage] = useState<Page>("dashboard");
  // Settings shows over the current page, which stays mounted so open terminals keep running.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const update = useAppUpdate();
  const [managing, setManaging] = useState<string | null>(null);
  // Running machines; null until known. Projects opens only when one is up.
  const [running, setRunning] = useState<string[] | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.orbStatus());
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    refresh();
    api.settings().then(setSettings).catch(() => setSettings({ projectsDir: null, machine: null, favorites: {}, uiFontSize: null, terminalFontSize: null, terminalLineHeight: null, autoServices: true, disabledServices: {}, enabledServices: {}, autoConfigCache: true, autoUpdate: true, sitesEnabled: false, remoteColors: true, theme: "system" }));
  }, [refresh]);

  // While OrbStack is missing, keep checking so the screen moves on once it's installed.
  useEffect(() => {
    if (!status || status.installed) return;
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [status, refresh]);

  const ready = !!status?.installed && status.running;

  useTheme(settings?.theme);

  // The interface text size zooms the whole window.
  const zoom = uiZoom(settings);
  useEffect(() => {
    applyZoom(zoom);
  }, [zoom]);
  // Every terminal-like log (queues, Reverb, Vite, services…) follows the terminal text settings.
  // The window is zoomed by the interface size; undo that so logs show the terminal's own size.
  const termPx = terminalSize(settings) / zoom;
  const termLh = terminalLineHeight(settings);
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--term-font", `${termPx}px`);
    root.setProperty("--term-lh", String(termLh));
  }, [termPx, termLh]);

  const trackMachines = useCallback((list: Machine[]) => {
    setRunning(list.filter((m) => m.state === "running").map((m) => m.name));
  }, []);

  // Keep the running list fresh, so Projects locks or unlocks when a machine
  // starts or stops outside Bauxite too.
  useEffect(() => {
    if (!ready) {
      setRunning(null);
      return;
    }
    const check = () => api.machines().then(trackMachines).catch(() => {});
    check();
    const t = setInterval(check, 5000);
    return () => clearInterval(t);
  }, [ready, trackMachines]);

  const projectsOpen = ready && !!running?.length;
  useEffect(() => {
    if (running && !running.length && page !== "machines" && page !== "terminal" && page !== "servers" && page !== "recipes") setPage("machines");
  }, [running, page]);
  // The machine Projects and Services work in: the managed one when it runs, else the first running one.
  const activeMachine =
    settings?.machine && running?.includes(settings.machine) ? settings.machine : (running?.[0] ?? null);

  // Auto-start watches site visits in the machine Projects works in.
  useEffect(() => {
    if (running === null) return;
    api.autostartSetMachine(activeMachine).catch(() => {});
  }, [activeMachine, running]);

  const manage = async (name: string) => {
    setManaging(name);
    try {
      setSettings(await api.setMachine(name));
    } catch {
      /* not saved; still show it */
    }
  };

  // ⌘P (or ⌘K) anywhere in the app opens the project search; picking a project shows its page.
  // ⌘⇧P opens the same palette on its commands. With no machine running there are no
  // projects, so the app shows a commands-only palette of its own.
  const [searchRequest, setSearchRequest] = useState(0);
  const [commandRequest, setCommandRequest] = useState(0);
  const [commandsOpen, setCommandsOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.altKey || e.ctrlKey) return;
      const key = e.key.toLowerCase();
      if (e.shiftKey) {
        if (key !== "p") return;
        e.preventDefault();
        if (projectsOpen) setCommandRequest((n) => n + 1);
        else setCommandsOpen(true);
        return;
      }
      if (key !== "p" && key !== "k") return;
      e.preventDefault(); // never the webview's print dialog
      if (projectsOpen) setSearchRequest((n) => n + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [projectsOpen]);

  // ⌘, opens Settings, like every Mac app. The native menu item sends "open-settings";
  // the key listener covers the browser preview, where there is no menu.
  useEffect(() => {
    const open = () => setSettingsOpen(true);
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey || e.ctrlKey || e.key !== ",") return;
      e.preventDefault();
      open();
    };
    window.addEventListener("keydown", onKey);
    const un = listen("open-settings", open);
    return () => {
      window.removeEventListener("keydown", onKey);
      un.then((f) => f());
    };
  }, []);

  // Clicking Projects while it already shows takes an open project back to the list.
  const [listRequest, setListRequest] = useState(0);
  // The Mac terminal starts its first shell on the first visit, then stays mounted.
  const [termVisited, setTermVisited] = useState(false);
  // Mounted once opened, so its terminals keep running on other pages.
  const [serversVisited, setServersVisited] = useState(false);
  // Mounted once opened, so a half-filled form survives a look at another page.
  const [recipesVisited, setRecipesVisited] = useState(false);
  const [recipeRequest, setRecipeRequest] = useState<{ serverId: string; n: number } | null>(null);
  useRecipeServerChanges();
  const recipeRunning = useRecipeRuns().some((r) => r.state === "running");
  const go = (p: Page) => {
    setSettingsOpen(false);
    setPage(p);
    if (p === "terminal") setTermVisited(true);
    if (p === "servers") setServersVisited(true);
    if (p === "recipes") setRecipesVisited(true);
    if (p === "machines") setManaging(null);
  };

  const openRecipes = (serverId: string) => {
    setRecipeRequest({ serverId, n: Date.now() });
    go("recipes");
  };

  // ⌘⇧P: the sidebar's pages and Settings, in sidebar order.
  const onPage = (p: Page) => !settingsOpen && page === p;
  const commands: Command[] = [
    ...(projectsOpen ? [{ id: "dashboard", label: "Dashboard", icon: <Grid />, current: onPage("dashboard"), run: () => go("dashboard") }] : []),
    ...(ready ? [{ id: "machines", label: "Machines", icon: <Server />, current: onPage("machines"), run: () => go("machines") }] : []),
    ...(projectsOpen
      ? [{
          id: "projects", label: "Projects", icon: <Folder />, current: onPage("projects"),
          run: () => {
            if (onPage("projects")) setListRequest((n) => n + 1);
            go("projects");
          },
        }]
      : []),
    { id: "terminal", label: "Terminal", icon: <TerminalIcon />, current: onPage("terminal"), run: () => go("terminal") },
    ...(projectsOpen ? [{ id: "services", label: "Services", icon: <Activity />, current: onPage("services"), run: () => go("services") }] : []),
    { id: "servers", label: "Servers", icon: <Cloud />, current: onPage("servers"), run: () => go("servers") },
    { id: "recipes", label: "Recipes", icon: <Steps />, current: onPage("recipes"), run: () => go("recipes") },
    { id: "settings", label: "Settings", icon: <Gear />, keys: "⌘,", current: settingsOpen, run: () => setSettingsOpen(true) },
  ];

  // The menu sits in a sidebar unless Settings → Appearance puts it in a bar across the top; hiding only applies to the sidebar.
  const side = useSidebar();

  return (
    <OpenRecipes.Provider value={openRecipes}>
    <RemoteColors.Provider value={settings?.remoteColors ?? true}>
    <div className={`shell ${side.collapsed ? "side-collapsed" : ""} ${side.peek ? "side-peek" : ""}`}>
      {side.collapsed && <div className="side-hotzone" onMouseEnter={side.show} aria-hidden="true" />}
      <aside
        className="sidebar"
        onMouseEnter={side.show}
        onMouseLeave={side.hide}
      >
        <div className="drag" data-tauri-drag-region />
        <div className="brand" data-tauri-drag-region>
          <Mark />
          <span>Bauxite</span>
          <button
            className="side-toggle"
            onClick={side.toggle}
            title={side.collapsed ? "Keep the sidebar open (⌘\\)" : "Hide the sidebar (⌘\\)"}
            aria-label={side.collapsed ? "Keep the sidebar open" : "Hide the sidebar"}
          >
            <SidebarIcon size={17} />
          </button>
          <p className="brand-tag" data-tauri-drag-region>Raw Linux power, refined for your Mac.</p>
        </div>
        <nav className="nav">
          <button
            className={projectsOpen && !settingsOpen && page === "dashboard" ? "on" : ""}
            disabled={!projectsOpen}
            title={projectsOpen ? "" : "Start a machine to open the Dashboard"}
            onClick={() => go("dashboard")}
          >
            <Grid /> Dashboard
          </button>
          <button
            className={projectsOpen && !settingsOpen && page === "projects" ? "on" : ""}
            disabled={!projectsOpen}
            title={projectsOpen ? "" : "Start a machine to open Projects"}
            onClick={() => {
              if (page === "projects" && !settingsOpen) setListRequest((n) => n + 1);
              go("projects");
            }}
          >
            <Folder /> Projects
          </button>
          <p className="nav-group">Stack</p>
          <button
            className={ready && !settingsOpen && (page === "machines" || (!projectsOpen && page === "dashboard")) ? "on" : ""}
            disabled={!ready && !settingsOpen}
            onClick={() => go("machines")}
          >
            <Server /> Machines
          </button>
          <button
            className={projectsOpen && !settingsOpen && page === "services" ? "on" : ""}
            disabled={!projectsOpen}
            title={projectsOpen ? "" : "Start a machine to see its services"}
            onClick={() => go("services")}
          >
            <Activity /> Services
          </button>
          <p className="nav-group">Tools</p>
          <button
            className={!settingsOpen && page === "terminal" ? "on" : ""}
            title="A shell on your Mac (not inside OrbStack)"
            onClick={() => go("terminal")}
          >
            <TerminalIcon /> Terminal
          </button>
          <button
            className={!settingsOpen && page === "servers" ? "on" : ""}
            title="Your remote servers, shared by every project"
            onClick={() => go("servers")}
          >
            <Cloud /> Servers
          </button>
          <button
            className={!settingsOpen && page === "recipes" ? "on" : ""}
            title="Set up servers and deploy apps, step by step"
            onClick={() => go("recipes")}
          >
            <Steps /> Recipes
            {recipeRunning && <span className="nav-live" title="A recipe is running" />}
          </button>
          {ready && running && !running.length && (
            <p className="nav-note">Start a machine to open Projects and Services.</p>
          )}
        </nav>
        <UpdateCard status={update} />
        <nav className="nav nav-bottom">
          <button className={settingsOpen ? "on" : ""} title="Settings (⌘,)" onClick={() => setSettingsOpen(true)}>
            <Gear /> Settings
          </button>
        </nav>
        <div className="engine">
          <span className={`dot ${status?.running ? "on" : ""}`} />
          <div>
            <div className="engine-name">OrbStack {status?.version ?? ""}</div>
            <div className="engine-state">
              {!status
                ? "Checking…"
                : !status.installed
                  ? "Not installed"
                  : status.running
                    ? "Running"
                    : "Stopped"}
            </div>
          </div>
        </div>
      </aside>

      <main className="main">
        <div className="drag" data-tauri-drag-region>
          {side.collapsed && (
            <button className="side-toggle side-open" onClick={side.toggle} title="Show the sidebar (⌘\)" aria-label="Show the sidebar">
              <SidebarIcon size={17} />
            </button>
          )}
        </div>
        {/* Projects puts its open-project tabs here, across the whole window. */}
        <div id="project-tabs" className="ptabs-slot" />
        <div className="page">
          {settingsOpen && <SettingsPage settings={settings} onSettings={setSettings} />}
          {termVisited && (
            <MacTerminal visible={!settingsOpen && page === "terminal"} fontSize={termPx} lineHeight={termLh} />
          )}
          {serversVisited && (
            <ServersPage hidden={settingsOpen || page !== "servers"} fontSize={termPx} lineHeight={termLh} />
          )}
          {recipesVisited && (
            <RecipesPage hidden={settingsOpen || page !== "recipes"} fontSize={termPx} lineHeight={termLh} request={recipeRequest} />
          )}
          <div className="page-body" hidden={settingsOpen || page === "terminal" || page === "servers" || page === "recipes"}>
          {error && <div className="banner error">{error}</div>}
          {!status ? (
            <p className="muted">Looking for OrbStack…</p>
          ) : !status.installed ? (
            <NotInstalled status={status} />
          ) : !status.running ? (
            <Stopped onStarted={refresh} />
          ) : (
            <>
              {/* Kept mounted on every page while a machine runs, so ⌘P works anywhere
                  and open terminals keep running. */}
              {projectsOpen && (
                <Projects
                  hidden={settingsOpen || page !== "projects"}
                  settings={settings}
                  onSettings={setSettings}
                  machine={activeMachine}
                  searchRequest={searchRequest}
                  commandRequest={commandRequest}
                  commands={commands}
                  listRequest={listRequest}
                  onShow={() => go("projects")}
                />
              )}
              {projectsOpen && page === "dashboard" && activeMachine && (
                <Dashboard
                  machine={activeMachine}
                  onManage={(name) => {
                    go("machines");
                    manage(name);
                  }}
                  onProjects={() => go("projects")}
                  onServices={() => go("services")}
                />
              )}
              {projectsOpen && page === "services" && activeMachine && <ServicesPage machine={activeMachine} />}
              {(!projectsOpen || page === "machines") &&
                (managing ? (
                  <MachineDetail
                    name={managing}
                    projectsDir={settings?.projectsDir ?? null}
                    onBack={() => setManaging(null)}
                  />
                ) : (
                  <Machines
                    selected={settings?.machine ?? null}
                    onManage={manage}
                    onSettings={setSettings}
                    onMachines={trackMachines}
                  />
                ))}
            </>
          )}
          </div>
        </div>
      </main>
      <EnvToasts />
      {commandsOpen && !projectsOpen && (
        <QuickOpen
          projects={null}
          commands={commands}
          startInCommands
          recent={[]}
          kindLabel={() => ""}
          onPick={() => {}}
          onAllProjects={() => {}}
          onVisit={() => {}}
          onClose={() => setCommandsOpen(false)}
        />
      )}
    </div>
    </RemoteColors.Provider>
    </OpenRecipes.Provider>
  );
}

function Welcome({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="welcome">
      <Mark size={56} />
      <h1>{title}</h1>
      {children}
    </section>
  );
}

function NotInstalled({ status }: { status: OrbStatus }) {
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const brewInstall = async () => {
    setBusy(true);
    setError(null);
    try {
      setLog(await api.orbInstallBrew());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Welcome title="Install OrbStack to get started">
      <p className="lead">
        Bauxite runs your sites inside a Linux machine in OrbStack. Once OrbStack is installed, this
        screen moves on by itself.
      </p>
      <div className="actions">
        {status.brewPath && (
          <button className="btn primary" disabled={busy} onClick={brewInstall}>
            {busy ? "Installing OrbStack…" : "Install with Homebrew"}
          </button>
        )}
        <button className="btn" onClick={async () => openUrl(await api.orbDownloadUrl())}>
          Download from orbstack.dev
        </button>
      </div>
      {status.brewPath && (
        <p className="hint">
          Runs <code>brew install --cask orbstack</code>. If Homebrew asks for your password, run that
          command in Terminal instead.
        </p>
      )}
      {error && <div className="banner error">{error}</div>}
      {log && <pre className="terminal">{log}</pre>}
    </Welcome>
  );
}

function Stopped({ onStarted }: { onStarted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.orbStart();
      onStarted();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Welcome title="OrbStack is stopped">
      <p className="lead">Start OrbStack to see your machines and sites.</p>
      <div className="actions">
        <button className="btn primary" disabled={busy} onClick={start}>
          {busy ? "Starting OrbStack…" : "Start OrbStack"}
        </button>
      </div>
      {error && <div className="banner error">{error}</div>}
    </Welcome>
  );
}

function Machines({
  selected,
  onManage,
  onSettings,
  onMachines,
}: {
  selected: string | null;
  onManage: (name: string) => void;
  onSettings: (s: Settings) => void;
  onMachines: (list: Machine[]) => void;
}) {
  const [machines, setMachines] = useState<Machine[] | null>(null);
  // What Bauxite is doing to each machine right now, with orb's latest output line.
  const [work, setWork] = useState<Record<string, Work>>({});
  const [newOnes, setNewOnes] = useState<NewMachine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);

  const setJob = (name: string, job: Work | null) =>
    setWork((w) => {
      const next = { ...w };
      if (job) next[name] = job;
      else delete next[name];
      return next;
    });

  useEffect(() => {
    const onLine = ({ payload }: { payload: { machine: string; line: string } }) =>
      setWork((w) => (w[payload.machine] ? { ...w, [payload.machine]: { ...w[payload.machine], line: payload.line } } : w));
    const uns = [listen("machine-log", onLine), listen("install-log", onLine)];
    return () => {
      uns.forEach((u) => u.then((f) => f()));
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const list = await api.machines();
      setMachines(list);
      onMachines(list);
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [onMachines]);

  useEffect(() => {
    load();
  }, [load]);
  const [refreshing, refresh] = useRefresh(load);

  const act = async (name: string, action: Action, fn: () => Promise<unknown>) => {
    setJob(name, { action });
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(`Couldn't ${action} ${name}: ${errorText(e)}`);
    } finally {
      setJob(name, null);
    }
  };

  const create = async (m: NewMachine) => {
    setCreating(false);
    setError(null);
    setNewOnes((n) => [...n, m]);
    setJob(m.name, { action: "create" });
    try {
      await api.machineCreate(m.distro, m.version, m.name);
      await load();
    } catch (e) {
      setError(`Couldn't create ${m.name}: ${errorText(e)}`);
      setJob(m.name, null);
      return;
    } finally {
      setNewOnes((n) => n.filter((x) => x.name !== m.name));
    }
    // Then the picked tools, one at a time; stop at the first failure.
    for (const [i, t] of m.tools.entries()) {
      setJob(m.name, { action: "setup", label: `Installing ${t.label} (${i + 1} of ${m.tools.length})` });
      try {
        await api.install(m.name, t.id, t.version, t.password);
      } catch (e) {
        setError(`Couldn't install ${t.label} on ${m.name}: ${errorText(e)}. Open Manage on it to try again.`);
        break;
      }
    }
    setJob(m.name, null);
    await load();
  };

  const hero = machines?.find((m) => m.name === selected) ?? null;
  const rest = machines?.filter((m) => m !== hero) ?? [];

  const power = (m: Machine) =>
    m.state === "running" ? (
      <button className="btn" disabled={!!work[m.name]} onClick={() => act(m.name, "stop", () => api.machineStop(m.name))}>
        Stop
      </button>
    ) : (
      <button className="btn" disabled={!!work[m.name]} onClick={() => act(m.name, "start", () => api.machineStart(m.name))}>
        Start
      </button>
    );

  const del = (m: Machine) => (
    <button
      className="btn ghost icon del"
      title={`Delete ${m.name}`}
      disabled={!!work[m.name]}
      onClick={() => setDeleting(m.name)}
    >
      <Trash />
    </button>
  );

  return (
    <section>
      {deleting && (
        <ConfirmDelete
          name={deleting}
          managed={deleting === selected}
          onCancel={() => setDeleting(null)}
          onConfirm={async () => {
            const name = deleting;
            setDeleting(null);
            act(name, "delete", async () => onSettings(await api.machineDelete(name)));
          }}
        />
      )}
      <BrandBanner />
      <header className="page-head">
        <div>
          <h1>Machines</h1>
          <p className="lead">Linux machines in OrbStack. Bauxite installs your tools and serves your sites from the one you manage.</p>
        </div>
        <div className="actions">
          <button
            className={`btn icon ${refreshing ? "spinning" : ""}`}
            title={refreshing ? "Refreshing…" : "Refresh"}
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={refresh}
          >
            <Refresh />
          </button>
          <button className="btn primary" onClick={() => setCreating(true)}>
            <Plus /> New machine
          </button>
        </div>
      </header>

      {error && <div className="banner error">{error}</div>}
      {creating && (
        <CreateMachine
          taken={machines?.map((m) => m.name) ?? []}
          onCreate={create}
          onClose={() => setCreating(false)}
        />
      )}

      {!machines ? (
        <p className="muted">Loading machines…</p>
      ) : machines.length === 0 && newOnes.length === 0 ? (
        (
          <div className="empty">
            <Server size={28} />
            <h2>No machines yet</h2>
            <p className="muted">Create an Ubuntu machine and Bauxite will set it up for your sites.</p>
            <button className="btn primary" onClick={() => setCreating(true)}>
              <Plus /> New machine
            </button>
          </div>
        )
      ) : (
        <div className={refreshing ? "busy-dim" : ""}>
          {hero && (
            <article className={`hero ${work[hero.name] ? "working" : ""}`}>
              {work[hero.name] && <span className="progress" />}
              <div className="hero-top">
                <div>
                  <div className="hero-kicker">Managed by Bauxite</div>
                  <h2 className="hero-name">{hero.name}</h2>
                </div>
                <State state={hero.state} work={work[hero.name]} />
              </div>
              <dl className="facts">
                <div>
                  <dt>System</dt>
                  <dd>{hero.prettyName ?? `${hero.distro} ${hero.distroVersion}`}</dd>
                </div>
                <div>
                  <dt>Architecture</dt>
                  <dd>{hero.arch || "Unknown"}</dd>
                </div>
                <div>
                  <dt>User</dt>
                  <dd>{hero.username ?? "Default"}</dd>
                </div>
              </dl>
              {work[hero.name]?.line && <p className="work-line">{work[hero.name].line}</p>}
              {hero.state === "running" && !work[hero.name] && <MachineStats name={hero.name} />}
              <div className="actions">
                <button
                  className="btn primary"
                  disabled={hero.state !== "running" || !!work[hero.name]}
                  title={hero.state === "running" ? "" : "Start the machine first"}
                  onClick={() => onManage(hero.name)}
                >
                  Manage tools
                </button>
                {power(hero)}
                <span className="spacer" />
                {del(hero)}
              </div>
            </article>
          )}

          {(rest.length > 0 || newOnes.length > 0) && (
            <>
              {hero && <h3 className="list-title">Other machines</h3>}
              <div className="list">
                {rest.map((m) => (
                  <div key={m.id || m.name} className={`row ${work[m.name] ? "working" : ""}`}>
                    {work[m.name] && <span className="progress" />}
                    <Server />
                    <div className="row-main">
                      <div className="row-title">{m.name}</div>
                      <div className="row-sub">
                        {work[m.name]?.line ??
                          `${m.prettyName ?? `${m.distro} ${m.distroVersion}`.trim()} ${m.arch && `(${m.arch})`}`}
                      </div>
                    </div>
                    <State state={m.state} work={work[m.name]} />
                    <div className="actions">
                      {power(m)}
                      <button
                        className="btn"
                        disabled={m.state !== "running" || !!work[m.name]}
                        title={m.state === "running" ? "" : "Start the machine first"}
                        onClick={() => onManage(m.name)}
                      >
                        Manage
                      </button>
                      {del(m)}
                    </div>
                  </div>
                ))}
                {newOnes
                  .filter((n) => !rest.some((m) => m.name === n.name))
                  .map((n) => (
                    <div key={`new-${n.name}`} className="row working">
                      <span className="progress" />
                      <Server />
                      <div className="row-main">
                        <div className="row-title">{n.name}</div>
                        <div className="row-sub">{work[n.name]?.line ?? `Downloading ${n.label}…`}</div>
                      </div>
                      <State state="" work={work[n.name] ?? { action: "create" }} />
                    </div>
                  ))}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

type Action = "create" | "start" | "stop" | "delete" | "setup";
type Work = { action: Action; line?: string; label?: string };
type Tool = { id: string; version: string | null; password: string | null; label: string };
type NewMachine = { distro: string; version: string | null; name: string; label: string; tools: Tool[] };
const WORKING: Record<Action, string> = {
  create: "Creating…",
  start: "Starting…",
  stop: "Stopping…",
  delete: "Deleting…",
  setup: "Installing…",
};

function State({ state, work }: { state: string; work?: Work }) {
  if (work) {
    return (
      <span className="state working">
        <span className="spinner" />
        {work.label ?? WORKING[work.action]}
      </span>
    );
  }
  const on = state === "running";
  return (
    <span className={`state ${on ? "on" : ""}`}>
      <span className="dot" />
      {on ? "Running" : state ? state[0].toUpperCase() + state.slice(1) : "Unknown"}
    </span>
  );
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

const DISTRO_NAMES: Record<string, string> = {
  ubuntu: "Ubuntu", debian: "Debian", alma: "AlmaLinux", alpine: "Alpine", arch: "Arch Linux",
  centos: "CentOS Stream", devuan: "Devuan", fedora: "Fedora", gentoo: "Gentoo", kali: "Kali Linux",
  nixos: "NixOS", openeuler: "openEuler", opensuse: "openSUSE", oracle: "Oracle Linux", rocky: "Rocky Linux",
  void: "Void Linux",
};
const distroName = (d: string) => DISTRO_NAMES[d] ?? d[0].toUpperCase() + d.slice(1);
const defaultVersion = (d?: Distro) => (d?.versions.find((v) => v.default) ?? d?.versions[d.versions.length - 1])?.value ?? "";

function CreateMachine({
  taken,
  onCreate,
  onClose,
}: {
  taken: string[];
  onCreate: (m: NewMachine) => void;
  onClose: () => void;
}) {
  const [distros, setDistros] = useState<Distro[] | null>(null);
  const [distro, setDistro] = useState("ubuntu");
  const [version, setVersion] = useState("");
  const [name, setName] = useState("bauxite");
  const busy = false;
  const [error, setError] = useState<string | null>(null);
  const [tools, setTools] = useState<Entry[] | null>(null);
  // Picked tools: id → version ("" for tools without versions).
  const [picked, setPicked] = useState<Record<string, string>>({});
  // Database root passwords: id → password.
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    api
      .catalogPreview()
      .then((list) => {
        setTools(list);
        const pre: Record<string, string> = {};
        for (const t of list) if (t.status === "suggested") pre[t.id] = t.defaultVersion ?? "";
        setPicked(pre);
      })
      .catch(() => setTools([]));
  }, []);

  // Picking a tool picks what it needs; dropping one drops what needs it.
  const toggle = (t: Entry) =>
    setPicked((p) => {
      const next = { ...p };
      if (t.id in next) {
        delete next[t.id];
        for (const o of tools ?? []) if (o.needs.includes(t.id)) delete next[o.id];
      } else {
        next[t.id] = t.defaultVersion ?? "";
        for (const n of t.needs) {
          const dep = tools?.find((o) => o.id === n);
          if (dep && !(n in next)) next[n] = dep.defaultVersion ?? "";
        }
      }
      return next;
    });

  useEffect(() => {
    api
      .distros()
      .then((list) => {
        setDistros(list);
        const first = list.find((d) => d.name === "ubuntu") ?? list[0];
        if (first) {
          setDistro(first.name);
          setVersion(defaultVersion(first));
        }
      })
      .catch((e) => setError(errorText(e)));
  }, []);

  const current = distros?.find((d) => d.name === distro);
  const pickDistro = (n: string) => {
    setDistro(n);
    setVersion(defaultVersion(distros?.find((d) => d.name === n)));
  };

  const nameError = !NAME_RE.test(name)
    ? "Use letters, digits, dots, dashes or underscores, starting with a letter or digit."
    : taken.includes(name)
      ? "There's already a machine with this name."
      : null;

  const create = (withTools = true) => {
    const v = current?.versions.find((x) => x.value === version);
    onCreate({
      distro,
      version: version || null,
      name,
      label: `${distroName(distro)}${v ? ` ${v.label}` : ""}`,
      // In catalog order, which installs what a tool needs before it.
      tools: withTools && current?.toolsSupported
        ? (tools ?? [])
            .filter((t) => t.id in picked)
            .map((t) => ({
              id: t.id,
              version: t.versioned ? picked[t.id] || null : null,
              password: t.asksPassword ? (passwords[t.id] ?? DEFAULT_DB_PASSWORD) : null,
              label: t.versioned && picked[t.id] ? `${t.name} ${picked[t.id]}` : t.name,
            }))
        : [],
    });
  };

  const toolCount = Object.keys(picked).length;
  const badPassword = (tools ?? []).some(
    (t) => t.asksPassword && t.id in picked && !validPassword(passwords[t.id] ?? DEFAULT_DB_PASSWORD),
  );

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog tools-dialog" role="dialog" aria-modal="true" aria-labelledby="new-title">
        <DialogClose onClose={() => onClose()} />
        <div>
          <h2 id="new-title">New machine</h2>
          <p className="muted">Pick the Linux system, name the machine and tick the tools to install once it's ready.</p>
        </div>
        <div className="fields">
        <label>
          Distribution
          <select value={distro} onChange={(e) => pickDistro(e.target.value)} disabled={busy || !distros}>
            {!distros && <option>Loading…</option>}
            {distros && (
              <>
                <optgroup label="Bauxite can set up tools">
                  {distros.filter((d) => d.toolsSupported).map((d) => (
                    <option key={d.name} value={d.name}>{distroName(d.name)}</option>
                  ))}
                </optgroup>
                <optgroup label="Plain machine">
                  {distros.filter((d) => !d.toolsSupported).map((d) => (
                    <option key={d.name} value={d.name}>{distroName(d.name)}</option>
                  ))}
                </optgroup>
              </>
            )}
          </select>
        </label>
        <label>
          Version
          <select value={version} onChange={(e) => setVersion(e.target.value)} disabled={busy || !current}>
            {current?.versions.map((v) => (
              <option key={v.value} value={v.value}>
                {v.label}
                {v.default ? ", recommended" : ""}
              </option>
            ))}
          </select>
        </label>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} disabled={busy} spellCheck={false} />
        </label>
      </div>
        {nameError && <p className="hint bad">{nameError}</p>}
        {current && !current.toolsSupported ? (
          <p className="hint">
            Bauxite installs tools on Ubuntu and Debian only. {distroName(distro)} works as a plain machine you set up yourself.
          </p>
        ) : (
          <div className="checklist">
            <div className="checklist-head">
              <h4>Tools to install</h4>
              <span className="hint">Suggested ones are ticked. Untick everything to create an empty machine.</span>
            </div>
            {!tools ? (
              <p className="hint">Loading tools…</p>
            ) : (
              <div className="checks">
                {tools.map((t) => {
                  const on = t.id in picked;
                  return (
                    <div key={t.id} className={`check ${on ? "on" : ""}`}>
                      <label className="check-label">
                        <input type="checkbox" checked={on} onChange={() => toggle(t)} />
                        <span className="check-text">
                          <span className="check-name">
                            {t.name}
                            {t.status === "suggested" && <span className="tag">Suggested</span>}
                          </span>
                          <span className="check-sub">{t.reason ?? t.description}</span>
                        </span>
                      </label>
                      {t.asksPassword && on && (
                        <PasswordField
                          value={passwords[t.id] ?? DEFAULT_DB_PASSWORD}
                          onChange={(v) => setPasswords((p) => ({ ...p, [t.id]: v }))}
                          label={t.id === "postgres" ? "postgres password" : "Root password"}
                        />
                      )}
                      {t.versioned && t.versions.length > 0 && (
                        <select
                          value={picked[t.id] ?? t.defaultVersion ?? ""}
                          disabled={!on}
                          onChange={(e) => setPicked((p) => ({ ...p, [t.id]: e.target.value }))}
                        >
                          {t.versions.map((v) => (
                            <option key={v} value={v}>
                              {t.id === "node" ? `Node ${v}` : `PHP ${v}`}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {error && <div className="banner error">{error}</div>}
        <div className="dialog-actions">
          <span className="hint">Creating takes about a minute; tools add a few minutes each.</span>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={!!nameError || !current || (current.toolsSupported && badPassword)}
            onClick={() => create(true)}
          >
            {current?.toolsSupported && toolCount
              ? `Create and install ${toolCount} ${toolCount === 1 ? "tool" : "tools"}`
              : "Create machine"}
          </button>
        </div>
      </div>
    </div>
  );
}

const SIDEBAR_KEY = "bauxite.sidebarCollapsed";

/**
 * The sidebar can be hidden (button or ⌘\); while hidden, touching the window's
 * left edge slides it in over the page, and it slides away when the mouse leaves.
 */
function useSidebar() {
  const [hidden, setCollapsed] = useState(() => localStorage.getItem(SIDEBAR_KEY) === "1");
  const collapsed = hidden;
  const [peek, setPeek] = useState(false);
  const leave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    localStorage.setItem(SIDEBAR_KEY, hidden ? "1" : "0");
  }, [hidden]);

  const toggle = useCallback(() => {
    clearTimeout(leave.current);
    setPeek(false);
    setCollapsed((c) => !c);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && e.key === "\\") {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);

  const show = useCallback(() => {
    clearTimeout(leave.current);
    if (collapsed) setPeek(true);
  }, [collapsed]);

  // Closes the moment the mouse leaves.
  const hide = useCallback(() => {
    clearTimeout(leave.current);
    setPeek(false);
  }, []);

  useEffect(() => () => clearTimeout(leave.current), []);

  return { collapsed, peek: collapsed && peek, toggle, show, hide };
}
