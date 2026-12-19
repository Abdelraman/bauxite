import { useEffect, useRef, useState } from "react";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { AutoKind, isLaravel, Project, RustApp, Worker } from "./api";
import { Activity, Bolt, Broadcast, ChevronLeft, Clock, Cloud, Gauge, Globe, Layers, Mail, Play, Reveal, TerminalIcon } from "./icons";
import { KIND_LABEL, runningNames } from "./Projects";
import TerminalPane from "./TerminalPane";
import TechLogo from "./TechLogo";
import QueuesPane from "./QueuesPane";
import ReverbPane from "./ReverbPane";
import MailPane from "./MailPane";
import { AUTO_META, AutoSwitch, isFailed, useAutoServices } from "./autoServices";
import BackgroundPane from "./BackgroundPane";
import VitePane from "./VitePane";
import OctanePane from "./OctanePane";
import AutostartDialog from "./AutostartDialog";
import RemotePane from "./RemotePane";
import { loadTab, saveTab } from "./lastTab";

type Tab = "terminal" | "queues" | "horizon" | "scheduler" | "pulse" | "reverb" | "vite" | "octane" | "mail" | "remote";

/** Processes with no settings of their own get a plain tab. */
const BACKGROUND = [
  { kind: "horizon", label: "Horizon", icon: Layers },
  { kind: "scheduler", label: "Scheduler", icon: Clock },
  { kind: "pulse", label: "Pulse", icon: Activity },
] as const;

/** Tabs every project shows, so a saved one always comes back. */
const ALWAYS: Tab[] = ["terminal", "queues", "mail", "remote"];
const TAB_KEY = "bauxite.projectTab";

/** Green while it runs, red when it ended on its own. */
function TabDot({ w, name }: { w: Worker | null | undefined; name: string }) {
  if (w?.running) return <span className="pulse" title={`${name} is running`} />;
  if (w && isFailed(w)) return <span className="tab-fail" title={`${name}: ${w.exit}`} />;
  return null;
}

export default function ProjectView({
  project: p,
  machine,
  worker,
  onWorker,
  reverb,
  onReverb,
  extras,
  autoServices,
  rustApp,
  onBack,
  showBack = true,
  hidden = false,
  favorites,
  favoritesScope,
  onFavorites,
  terminalFontSize,
  terminalLineHeight,
}: {
  hidden?: boolean;
  terminalFontSize: number;
  terminalLineHeight: number;
  favorites: string[];
  /** Who shares the favorites: "Laravel" → every Laravel project. */
  favoritesScope: string;
  onFavorites: (list: string[]) => Promise<void>;
  project: Project;
  machine: string | null;
  worker: Worker | null;
  onWorker: (w: Worker | null) => void;
  /** The project's Reverb server, when Bauxite runs one. */
  reverb: Worker | null;
  onReverb: (w: Worker | null) => void;
  /** Scheduler, Pulse, Vite and Octane processes of this project. */
  extras: Worker[];
  /** Auto-start is on in Settings. */
  autoServices: boolean;
  /** Its Laravel-for-Rust app server, when the machine's daemon knows it. */
  rustApp?: RustApp;
  onBack: () => void;
  /** Off while the open-projects tab strip shows: its All projects tab goes back. */
  showBack?: boolean;
}) {
  // Reopen on the tab last used in this project, when the project still has it.
  const [saved] = useState(() => loadTab(TAB_KEY, p.path) as Tab | undefined);
  const [tab, setTab] = useState<Tab>(() => {
    const ok = saved === "reverb" ? p.hasReverb : saved === "vite" ? !!p.devScript : saved === "octane" ? p.hasOctane : saved && ALWAYS.includes(saved);
    return ok ? saved! : "terminal";
  });
  // Panes stay mounted once opened, so the shell keeps running across tab switches.
  const [seen, setSeen] = useState<Record<Tab, boolean>>(() => ({ terminal: false, queues: false, horizon: false, scheduler: false, pulse: false, reverb: false, vite: false, octane: false, mail: false, remote: false, [tab]: true }));
  const [remoteOn, setRemoteOn] = useState(false);
  const [autoOpen, setAutoOpen] = useState(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  // Keep the chosen tab in view when the tab bar is wider than the window (after every render: badges and dots change its width).
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const bar = tabsRef.current;
      const on = bar?.querySelector<HTMLElement>(".on");
      if (!bar || !on) return;
      const left = on.offsetLeft - bar.offsetLeft;
      if (left < bar.scrollLeft) bar.scrollLeft = left - 6;
      else if (left + on.offsetWidth > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = left + on.offsetWidth - bar.clientWidth + 6;
    });
    return () => cancelAnimationFrame(id);
  });
  const [unread, setUnread] = useState(0);
  const restoring = useRef(BACKGROUND.some((b) => b.kind === saved));
  const show = (t: Tab, remember = true) => {
    setTab(t);
    setSeen((s) => ({ ...s, [t]: true }));
    if (remember) {
      restoring.current = false;
      saveTab(TAB_KEY, p.path, t);
    }
  };

  const laravel = isLaravel(p.kind);
  const services = useAutoServices(p.path, laravel && !!machine);
  // Horizon, Scheduler and Pulse tabs appear once the services load, so a saved one is restored then.
  useEffect(() => {
    if (!restoring.current || !services.list) return;
    restoring.current = false;
    if (machine && services.list.some((s) => s.kind === saved)) show(saved!, false);
  }, [services.list]);
  const autoSwitch = (...kinds: AutoKind[]) => (
    <AutoSwitch svc={services.list?.find((s) => kinds.includes(s.kind))} autoOn={autoServices} onToggle={services.toggle} />
  );
  const svcOf = (k: AutoKind) => services.list?.find((s) => s.kind === k);
  const vite = extras.find((w) => w.path.endsWith("#vite")) ?? null;
  const octane = extras.find((w) => w.path.endsWith("#octane")) ?? null;
  // Same sources as the tab dots, so the count matches them.
  const running = [
    ...new Set([
      ...runningNames(worker ?? undefined, reverb ?? undefined, extras, rustApp),
      ...(services.list ?? []).filter((x) => x.worker?.running).map((x) => AUTO_META[x.kind].name),
    ]),
  ];

  return (
    <section className="project-view" hidden={hidden}>
      <header className="pv-head">
        {showBack && (
          <>
            <button className="pv-crumb" onClick={onBack}>
              <ChevronLeft size={14} /> Projects
            </button>
            <span className="pv-sep">/</span>
          </>
        )}
        <TechLogo name={p.name} kind={p.kind} size={26} />
        <h1>{p.name}</h1>
        {running.length > 0 && <span className="pulse" title={`${running.join(", ")} running`} aria-label={`${running.length} running`} />}
        <p className="pv-meta">
          <span className={`kind-text t-${p.kind}`}>{KIND_LABEL[p.kind]}</span>
          {machine && <span className="muted">in {machine}</span>}
          {p.host ? (
            <button className="url" onClick={() => openUrl(`https://${p.host}`)}>
              https://{p.host}
            </button>
          ) : (
            <span className="hint bad">Rename the folder to lowercase letters, digits, - or _ to serve it</span>
          )}
        </p>
        <div className="actions">
          {!!services.list?.length && (
            <button
              className="btn sm"
              title={autoServices ? "Choose what starts when you open the site" : "Auto-start is off in Settings"}
              onClick={() => setAutoOpen(true)}
            >
              <Play size={13} /> Auto-start
              <span className={`count-chip${autoServices ? "" : " off"}`}>
                {autoServices ? `${services.list.filter((s) => !s.disabled).length}/${services.list.length}` : "Off"}
              </span>
            </button>
          )}
          <button className="btn sm" disabled={!p.host} onClick={() => p.host && openUrl(`https://${p.host}`)}>
            <Globe size={13} /> Open site
          </button>
          <button className="btn sm icon" title="Show in Finder" onClick={() => revealItemInDir(p.path)}>
            <Reveal size={13} />
          </button>
        </div>
      </header>

      {autoOpen && services.list && (
        <AutostartDialog
          path={p.path}
          name={p.name}
          host={p.host}
          list={services.list}
          autoOn={autoServices}
          onToggle={services.toggle}
          onSetAll={services.setAll}
          onClose={() => setAutoOpen(false)}
        />
      )}

      <div className="seg" role="tablist" ref={tabsRef}>
        <button role="tab" aria-selected={tab === "terminal"} className={tab === "terminal" ? "on" : ""} onClick={() => show("terminal")}>
          <TerminalIcon size={15} /> Terminal
        </button>
        <button role="tab" aria-selected={tab === "queues"} className={tab === "queues" ? "on" : ""} onClick={() => show("queues")}>
          <Layers size={15} /> Queues
          <TabDot w={(worker?.queue === "horizon" ? null : worker) ?? svcOf("queue")?.worker} name="The queue worker" />
        </button>
        {machine &&
          BACKGROUND.filter((b) => svcOf(b.kind)).map((b) => (
            <button key={b.kind} role="tab" aria-selected={tab === b.kind} className={tab === b.kind ? "on" : ""} onClick={() => show(b.kind)}>
              <b.icon size={15} /> {b.label}
              <TabDot w={svcOf(b.kind)?.worker} name={b.label} />
            </button>
          ))}
        {p.hasReverb && (
          <button role="tab" aria-selected={tab === "reverb"} className={tab === "reverb" ? "on" : ""} onClick={() => show("reverb")}>
            <Broadcast size={15} /> Reverb
            <TabDot w={reverb ?? svcOf("reverb")?.worker} name="The Reverb server" />
          </button>
        )}
        {p.devScript && (
          <button role="tab" aria-selected={tab === "vite"} className={tab === "vite" ? "on" : ""} onClick={() => show("vite")}>
            <Bolt size={15} /> Vite
            <TabDot w={vite ?? svcOf("vite")?.worker} name="Vite" />
          </button>
        )}
        {p.hasOctane && (
          <button role="tab" aria-selected={tab === "octane"} className={tab === "octane" ? "on" : ""} onClick={() => show("octane")}>
            <Gauge size={15} /> Octane
            <TabDot w={octane ?? svcOf("octane")?.worker} name="Octane" />
          </button>
        )}
        <button role="tab" aria-selected={tab === "mail"} className={tab === "mail" ? "on" : ""} onClick={() => show("mail")}>
          <Mail size={15} /> Mail
          {unread > 0 && <span className="badge" title={`${unread} unread`}>{unread > 99 ? "99+" : unread}</span>}
        </button>
        <button role="tab" aria-selected={tab === "remote"} className={tab === "remote" ? "on" : ""} onClick={() => show("remote")}>
          <Cloud size={15} /> Remote
          {remoteOn && <span className="pulse" title="Connected to a server" />}
        </button>
      </div>

      {/* Remote servers don't need an OrbStack machine. */}
      <div className="tab-panel panel-remote" hidden={tab !== "remote"}>
        {seen.remote && (
          <RemotePane
            project={p}
            active={!hidden && tab === "remote"}
            fontSize={terminalFontSize}
            lineHeight={terminalLineHeight}
            onConnected={setRemoteOn}
          />
        )}
      </div>

      {!machine ? (
        <div className="empty" hidden={tab === "remote"}>
          <h2>No machine is running</h2>
          <p className="muted">Start a machine under Machines to open a terminal, run queues, start Reverb or read mail.</p>
        </div>
      ) : (
        <>
          <div className="tab-panel panel-terminal" hidden={tab !== "terminal"}>
            {seen.terminal && (
              <TerminalPane
                machine={machine}
                project={p}
                active={!hidden && tab === "terminal"}
                favorites={favorites}
                favoritesScope={favoritesScope}
                onFavorites={onFavorites}
                fontSize={terminalFontSize}
                lineHeight={terminalLineHeight}
              />
            )}
          </div>
          <div className="tab-panel panel-queues" hidden={tab !== "queues"}>
            {seen.queues &&
              (isLaravel(p.kind) ? (
                <QueuesPane machine={machine} project={p} worker={worker} onWorker={onWorker} auto={autoSwitch("queue")} />
              ) : (
                <div className="empty">
                  <Layers size={28} />
                  <h2>Queues are for Laravel projects</h2>
                  <p className="muted">
                    {p.name} is a {KIND_LABEL[p.kind]} project. Bauxite runs <code>php artisan queue:work</code> for
                    projects with an <code>artisan</code> file.
                  </p>
                </div>
              ))}
          </div>
          {BACKGROUND.map((b) => {
            const svc = svcOf(b.kind);
            return (
              svc && (
                <div key={b.kind} className="tab-panel panel-bg" hidden={tab !== b.kind}>
                  {seen[b.kind] && (
                    <BackgroundPane
                      machine={machine}
                      project={p}
                      svc={svc}
                      auto={autoSwitch(b.kind)}
                      onChanged={services.load}
                      active={!hidden && tab === b.kind}
                    />
                  )}
                </div>
              )
            );
          })}
          {p.hasReverb && (
            <div className="tab-panel panel-reverb" hidden={tab !== "reverb"}>
              {seen.reverb && <ReverbPane machine={machine} project={p} server={reverb} onServer={onReverb} auto={autoSwitch("reverb")} />}
            </div>
          )}
          {p.devScript && (
            <div className="tab-panel panel-vite" hidden={tab !== "vite"}>
              {seen.vite && <VitePane machine={machine} project={p} server={vite} active={!hidden && tab === "vite"} auto={autoSwitch("vite")} />}
            </div>
          )}
          {p.hasOctane && (
            <div className="tab-panel panel-octane" hidden={tab !== "octane"}>
              {seen.octane && <OctanePane machine={machine} project={p} server={octane} active={!hidden && tab === "octane"} auto={autoSwitch("octane")} />}
            </div>
          )}
          <div className="tab-panel panel-mail" hidden={tab !== "mail"}>
            {seen.mail && <MailPane machine={machine} project={p} active={!hidden && tab === "mail"} onUnread={setUnread} />}
          </div>
        </>
      )}
    </section>
  );
}
