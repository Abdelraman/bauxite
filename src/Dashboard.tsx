import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api, Entry, errorText, Machine, MachineStats, Project, ProjectKind, RustApp, Service, ServiceAction, SitesStatus,
} from "./api";
import { ChevronDown, ChevronRight, Globe, Play, Refresh, Restart, Stop } from "./icons";
import TechLogo from "./TechLogo";
import { isMoving, isUp, mem, ServiceIcon, stateLabel, tileClass, uptime } from "./ServicesPage";
import { useRefresh } from "./useRefresh";

const STATS_EVERY_MS = 3000;
const SERVICES_EVERY_MS = 8000;
const SLOW_EVERY_MS = 30000;
const KEEP = 40;

type Props = {
  machine: string;
  onManage: (name: string) => void;
  onProjects: () => void;
  onServices: () => void;
};

/** The home page: the machine, how a .test request reaches each runtime, and every service at a glance. */
export default function Dashboard({ machine, onManage, onProjects, onServices }: Props) {
  const [info, setInfo] = useState<Machine | null>(null);
  const [services, setServices] = useState<Service[] | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [rust, setRust] = useState<RustApp[]>([]);
  const [sites, setSites] = useState<SitesStatus | null>(null);
  const [tools, setTools] = useState<Entry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [picked, setPicked] = useState<string | null>(null);

  const loadServices = useCallback(async () => {
    try {
      setServices(await api.services(machine));
    } catch (e) {
      setError(`Couldn't read services: ${errorText(e)}`);
    }
  }, [machine]);

  const loadSlow = useCallback(async () => {
    const [m, p, r, s] = await Promise.allSettled([api.machines(), api.projects(), api.rustApps(machine), api.sitesStatus()]);
    if (m.status === "fulfilled") setInfo(m.value.find((x) => x.name === machine) ?? null);
    if (p.status === "fulfilled") setProjects(p.value);
    if (r.status === "fulfilled") setRust(r.value);
    if (s.status === "fulfilled") setSites(s.value);
  }, [machine]);

  useEffect(() => {
    setServices(null);
    setPicked(null);
    loadServices();
    loadSlow();
    // What's installed only changes on install, so read it once per machine.
    api.probe(machine).then((r) => setTools(r.entries)).catch(() => {});
    const a = setInterval(() => !document.hidden && loadServices(), SERVICES_EVERY_MS);
    const b = setInterval(() => !document.hidden && loadSlow(), SLOW_EVERY_MS);
    return () => {
      clearInterval(a);
      clearInterval(b);
    };
  }, [machine, loadServices, loadSlow]);

  const [refreshing, refresh] = useRefresh(async () => {
    await Promise.all([loadServices(), loadSlow()]);
  });

  const mark = (key: string, label: string | null) =>
    setBusy((b) => {
      const next = { ...b };
      if (label) next[key] = label;
      else delete next[key];
      return next;
    });

  const act = async (s: Service, action: ServiceAction) => {
    mark(s.unit, action === "start" ? "Starting…" : action === "stop" ? "Stopping…" : "Restarting…");
    setError(null);
    try {
      await api.serviceAction(machine, s.unit, action);
    } catch (e) {
      setError(`Couldn't ${action} ${s.name}: ${errorText(e)}`);
    } finally {
      await loadServices();
      mark(s.unit, null);
    }
  };

  /** Stops every running service, or starts every stopped one when none run. */
  const all = async (action: "stop" | "start" | "restart") => {
    const list = (services ?? []).filter((s) =>
      action === "start" ? !isUp(s) && s.enabled : isUp(s),
    );
    mark("*", action);
    await Promise.all(list.map((s) => act(s, action)));
    mark("*", null);
  };

  const usePhp = async (version: string) => {
    mark("php", "Switching…");
    setError(null);
    try {
      await api.phpUse(machine, version);
    } catch (e) {
      setError(`Couldn't switch to PHP ${version}: ${errorText(e)}`);
    } finally {
      await loadServices();
      mark("php", null);
    }
  };

  const list = services ?? [];
  const up = list.filter(isUp).length;
  const failed = list.filter((s) => s.active === "failed");
  const anyUp = up > 0;
  const selected = list.find((s) => s.unit === picked) ?? list.find((s) => s.id === "nginx") ?? list[0] ?? null;

  const headline = !services
    ? "Reading services…"
    : !list.length
      ? "No services installed yet"
      : failed.length
        ? `${failed.length === 1 ? failed[0].name : `${failed.length} services`} failed`
        : up === list.length
          ? "All services running"
          : `${up} of ${list.length} services running`;
  const tone = !services || !list.length ? "idle" : failed.length ? "bad" : up === list.length ? "ok" : "warn";

  return (
    <div className="dash">
      <header className="dash-head">
        <h1>Dashboard</h1>
        <div className="actions">
          <button className={`btn ${refreshing ? "spinning" : ""}`} disabled={refreshing} onClick={refresh} title="Read everything again">
            <Refresh size={15} /> Refresh
          </button>
          <button className="btn" disabled={!anyUp || !!busy["*"]} onClick={() => all("restart")} title="Restart every running service">
            <Restart size={15} /> Restart all
          </button>
          {anyUp || !services ? (
            <button className="btn" disabled={!anyUp || !!busy["*"]} onClick={() => all("stop")} title="Stop every running service">
              <Stop size={14} /> Stop all
            </button>
          ) : (
            <button className="btn primary" disabled={!list.length || !!busy["*"]} onClick={() => all("start")}>
              <Play size={14} /> Start all
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="banner error dash-error">
          {error}
          <button className="btn ghost sm" onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}

      <MachineStrip name={machine} info={info} onManage={() => onManage(machine)} />

      <section className="dash-card">
        <div className="dash-card-head">
          <span className={`dash-pulse ${tone}`} />
          <h2>{headline}</h2>
          <div className="dash-leds" role="list" aria-label="Services">
            {list.map((s) => (
              <button
                key={s.unit}
                role="listitem"
                className={`dash-led ${isUp(s) ? "ok" : s.active === "failed" ? "bad" : isMoving(s) ? "warn" : ""}`}
                title={`${s.name}: ${stateLabel(s)}`}
                onClick={() => setPicked(s.unit)}
              />
            ))}
          </div>
        </div>
        <Topology
          services={services}
          projects={projects}
          rust={rust}
          sites={sites}
          tools={tools}
          busy={busy}
          onPhp={usePhp}
          onProjects={onProjects}
        />
        <Tools tools={tools} />
      </section>

      <section className="dash-card dash-svc">
        <div className="dash-card-head">
          <h2>Services</h2>
          <span className="dash-count">{services ? `${list.length} installed` : ""}</span>
          <button className="dash-link" onClick={onServices}>
            Manage services <ChevronRight size={14} />
          </button>
        </div>
        {!services ? (
          <p className="dash-empty"><span className="spinner" /> Reading services…</p>
        ) : !list.length ? (
          <p className="dash-empty">
            Nothing installed yet. <button className="dash-link inline" onClick={onServices}>Add a database or cache</button>
          </p>
        ) : (
          <div className="dash-svc-body">
            <div className="dash-table" role="table">
              <div className="dash-tr dash-th" role="row">
                <span>Service</span><span>Status</span><span>Port</span><span />
              </div>
              {list.map((s) => (
                <ServiceLine
                  key={s.unit}
                  s={s}
                  on={selected?.unit === s.unit}
                  busy={busy[s.unit]}
                  onPick={() => setPicked(s.unit)}
                  onAction={(a) => act(s, a)}
                />
              ))}
            </div>
            {selected && (
              <ServiceDetail
                machine={machine}
                s={selected}
                busy={busy[selected.unit]}
                onAction={(a) => act(selected, a)}
                onManage={onServices}
              />
            )}
          </div>
        )}
      </section>
    </div>
  );
}

/* ---------- machine ---------- */

function MachineStrip({ name, info, onManage }: { name: string; info: Machine | null; onManage: () => void }) {
  const [stats, setStats] = useState<MachineStats | null>(null);
  const [cpu, setCpu] = useState<number[]>([]);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    setStats(null);
    setCpu([]);
    let timer: number | undefined;
    const tick = async () => {
      if (!document.hidden) {
        try {
          const s = await api.machineStats(name);
          if (!alive.current) return;
          setStats(s);
          setCpu((h) => [...h.slice(-(KEEP - 1)), s.cpu]);
        } catch {
          /* the strip just keeps its last reading */
        }
      }
      if (alive.current) timer = window.setTimeout(tick, STATS_EVERY_MS);
    };
    tick();
    return () => {
      alive.current = false;
      window.clearTimeout(timer);
    };
  }, [name]);

  const distro = info?.distro ?? "linux";
  const sub = [info?.prettyName ?? (info ? `${cap(info.distro)} ${info.distroVersion}` : null), info?.arch, stats ? `up ${duration(stats.uptime)}` : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <section className="dash-card dash-machine">
      <div className="dm-name">
        <span className={`dm-distro d-${distro}`} aria-hidden>{distro.slice(0, 1).toUpperCase()}</span>
        <div>
          <b>
            {name}
            <span className="dash-badge ok"><i />Running</span>
          </b>
          <small>{sub || "Reading…"}</small>
        </div>
      </div>
      <div className="dm-stat">
        <label>CPU <em>{stats ? `${Math.round(stats.cpu)}%` : "–"}</em></label>
        <Spark values={cpu} />
      </div>
      <div className="dm-stat">
        <label>Memory <em>{stats ? `${gb(stats.memoryUsed)} / ${gb(stats.memoryTotal)} GB` : "–"}</em></label>
        <Bar pct={stats ? pct(stats.memoryUsed, stats.memoryTotal) : 0} />
      </div>
      <div className="dm-stat">
        <label>Disk <em>{stats ? `${gb(stats.diskUsed)} / ${gb(stats.diskTotal)} GB` : "–"}</em></label>
        <Bar pct={stats ? pct(stats.diskUsed, stats.diskTotal) : 0} />
      </div>
      <div className="dm-act">
        <button className="btn" onClick={onManage}>Manage</button>
      </div>
    </section>
  );
}

function Spark({ values }: { values: number[] }) {
  const W = 100;
  const H = 24;
  const max = Math.max(25, ...values) * 1.15;
  const step = W / (KEEP - 1);
  const start = W - (values.length - 1) * step;
  const pts = values.map((v, i) => `${(start + i * step).toFixed(2)},${(H - (v / max) * (H - 2) - 1).toFixed(2)}`);
  const line = pts.length > 1 ? `M${pts.join("L")}` : "";
  return (
    <svg className="dm-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
      {line && <path className="fill" d={`${line}L${W},${H}L${start.toFixed(2)},${H}Z`} />}
      {line && <path className="line" d={line} vectorEffect="non-scaling-stroke" />}
    </svg>
  );
}

const Bar = ({ pct }: { pct: number }) => (
  <div className={`dm-bar ${pct > 85 ? "hot" : ""}`}><i style={{ width: `${pct}%` }} /></div>
);

/* ---------- topology ---------- */

type Lane = {
  id: string;
  kind: ProjectKind;
  title: string;
  version: string | null;
  sub: string;
  chips: { label: string; count: number; tone: string }[];
  /** Traffic reaches it: draws a moving wire. */
  live: boolean;
  aside: ReactNode;
};

const LANE_H = 56;
const LANE_GAP = 8;

function Topology({
  services, projects, rust, sites, tools, busy, onPhp, onProjects,
}: {
  services: Service[] | null;
  projects: Project[] | null;
  rust: RustApp[];
  sites: SitesStatus | null;
  tools: Entry[];
  busy: Record<string, string>;
  onPhp: (version: string) => void;
  onProjects: () => void;
}) {
  const all = services ?? [];
  const nginx = all.find((s) => s.id === "nginx");
  const php = all.filter((s) => s.id.startsWith("php-")).sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
  const phpDefault = php.find((s) => s.isDefault) ?? php[0] ?? null;
  const orbRust = all.find((s) => s.id === "orb-rust");
  const sitesList = (projects ?? []).filter((p) => p.host);
  const tool = (id: string) => tools.find((t) => t.id === id && t.status === "installed");

  const lanes = useMemo(() => {
    const of = (...kinds: ProjectKind[]) => sitesList.filter((p) => kinds.includes(p.kind));
    const out: Lane[] = [];

    const phpSites = of("laravel", "php");
    if (php.length || phpSites.length) {
      const laravel = phpSites.filter((p) => p.kind === "laravel").length;
      const plain = phpSites.length - laravel;
      const v = phpDefault ? phpDefault.id.slice(4) : null;
      out.push({
        id: "php",
        kind: "php",
        title: "PHP",
        version: v,
        sub: `${plural(phpSites.length, "site")} · php-fpm`,
        chips: [
          ...(laravel ? [{ label: "Laravel", count: laravel, tone: "laravel" }] : []),
          ...(plain ? [{ label: "PHP", count: plain, tone: "php" }] : []),
        ],
        live: !!phpDefault && isUp(phpDefault),
        aside:
          php.length > 1 ? (
            <label className="dash-select" title="The version the php command and your .test sites run">
              <select value={v ?? ""} disabled={!!busy.php} onChange={(e) => onPhp(e.target.value)}>
                {php.map((s) => (
                  <option key={s.id} value={s.id.slice(4)}>PHP {s.id.slice(4)}</option>
                ))}
              </select>
              {busy.php ? <span className="spinner" /> : <ChevronDown size={13} />}
            </label>
          ) : (
            <span className="dash-mono">{phpDefault?.version ?? ""}</span>
          ),
      });
    }

    const nodeSites = of("node");
    const viteInLaravel = phpSites.filter((p) => p.devScript).length;
    if (nodeSites.length || tool("node")) {
      const scripts = new Map<string, number>();
      for (const p of nodeSites) {
        const s = devTool(p.devScript);
        scripts.set(s, (scripts.get(s) ?? 0) + 1);
      }
      out.push({
        id: "node",
        kind: "node",
        title: "Node.js",
        version: major(tool("node")?.version),
        sub: viteInLaravel ? `${plural(nodeSites.length, "site")} · Vite in ${viteInLaravel} PHP` : plural(nodeSites.length, "site"),
        chips: [...scripts].map(([label, count]) => ({ label, count, tone: label.toLowerCase() })),
        live: nodeSites.length > 0,
        aside: <span className="dash-note">Dev servers start with their site</span>,
      });
    }

    const rustSites = of("rust", "laravel-rust");
    if (rustSites.length || orbRust) {
      const running = rust.filter((a) => a.status === "running").length;
      const lfr = rustSites.filter((p) => p.kind === "laravel-rust").length;
      out.push({
        id: "rust",
        kind: "rust",
        title: "Rust",
        version: null,
        sub: `${plural(rustSites.length, "app")}${running ? ` · ${running} running` : rust.length ? " · all asleep" : ""}`,
        chips: [
          ...(lfr ? [{ label: "Laravel for Rust", count: lfr, tone: "rust" }] : []),
          ...(rustSites.length - lfr ? [{ label: "Rust", count: rustSites.length - lfr, tone: "rust" }] : []),
        ],
        live: running > 0,
        aside: (
          <span className="dash-mono" title="Apps build and start on their first visit, then sleep when idle">
            {orbRust ? `orb-rust · ${stateLabel(orbRust).toLowerCase()}` : "orb-rust"}
          </span>
        ),
      });
    }

    const staticSites = of("static");
    if (staticSites.length) {
      out.push({
        id: "static",
        kind: "static",
        title: "Static",
        version: null,
        sub: `${plural(staticSites.length, "site")} · served by nginx`,
        chips: [],
        live: true,
        aside: null,
      });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [services, projects, rust, tools, busy.php]);

  const webUp = !!nginx && isUp(nginx);
  const loading = !projects || !services;
  const rows = loading && !lanes.length ? 3 : lanes.length;
  const height = Math.max(1, rows) * LANE_H + Math.max(0, rows - 1) * LANE_GAP;
  const mid = height / 2;

  return (
    <div className="topo">
      <button className="topo-hub" onClick={onProjects} title="Open Projects">
        <div className="topo-big">
          <Globe size={22} />
          {projects ? plural(sitesList.length, "site") : "…"}
        </div>
        <div className={`topo-url ${sites?.enabled ? "" : "off"}`}>
          {sites?.enabled ? <Shield /> : <span className="dot" />}
          {!sites ? "…" : sites.enabled ? "https://*.test" : ".test sites not set up"}
        </div>
        <hr />
        <div className="topo-k">Web server</div>
        <div className="topo-srv">
          <span className={tileClass("nginx")}><ServiceIcon s={{ id: "nginx", group: "web" }} size={16} /></span>
          <div>
            <b>nginx {nginx?.version?.split(" ")[0] ?? ""}</b>
            <small>{nginx ? (webUp ? nginx.ports.map((p) => `:${p.port}`).join(" · ") : stateLabel(nginx)) : services ? "Not installed" : "…"}</small>
          </div>
        </div>
        <span className={`topo-port ${webUp ? "on" : ""}`} />
      </button>

      <svg className="topo-wires" width="76" height={height} viewBox={`0 0 76 ${height}`} aria-hidden>
        {lanes.map((l, i) => {
          const y = i * (LANE_H + LANE_GAP) + LANE_H / 2;
          const d = `M0 ${mid} C40 ${mid} 36 ${y} 76 ${y}`;
          const flowing = webUp && l.live;
          return (
            <g key={l.id}>
              <path className={flowing ? "wire" : "wire idle"} d={d} />
              {flowing && <path className="wire flow" d={d} />}
            </g>
          );
        })}
      </svg>

      <div className="topo-lanes">
        {loading && !lanes.length && [0, 1, 2].map((i) => <div key={i} className="topo-lane skel" />)}
        {lanes.length === 0 && !loading && (
          <div className="topo-lane empty">No sites yet. Add a folder to your projects folder and it shows up here.</div>
        )}
        {lanes.map((l) => (
          <div key={l.id} className={`topo-lane ${l.live ? "" : "dim"}`}>
            <TechLogo name={l.title} kind={l.kind} size={34} />
            <div className="tl-text">
              <b>
                {l.title}
                {l.version && <span className="ver">{l.version}</span>}
              </b>
              <small>{l.sub}</small>
            </div>
            <div className="tl-chips">
              {l.chips.map((c) => (
                <button key={c.label} className={`dash-chip c-${c.tone}`} onClick={onProjects}>
                  <i />
                  {c.label} <b>{c.count}</b>
                </button>
              ))}
            </div>
            <div className="tl-aside">{l.aside}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Tools in the machine that aren't services or runtimes. */
function Tools({ tools }: { tools: Entry[] }) {
  const shown = tools.filter((t) => t.status === "installed" && ["base", "composer", "zsh"].includes(t.id));
  if (!shown.length) return null;
  return (
    <div className="dash-also">
      <span>On this machine</span>
      {shown.map((t) => (
        <span key={t.id} className="dash-chip mono">
          {t.id === "base" ? "Git" : t.id === "zsh" ? "zsh" : t.name} {shortVersion(t.version)}
        </span>
      ))}
    </div>
  );
}

/* ---------- services ---------- */

function ServiceLine({
  s, on, busy, onPick, onAction,
}: {
  s: Service;
  on: boolean;
  busy: string | undefined;
  onPick: () => void;
  onAction: (a: ServiceAction) => void;
}) {
  const upNow = isUp(s);
  const moving = !!busy || isMoving(s);
  return (
    <div
      className={`dash-tr ${on ? "on" : ""}`}
      role="row"
      tabIndex={0}
      onClick={onPick}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onPick())}
    >
      <span className="ds-name">
        <span className={tileClass(s.id)}><ServiceIcon s={s} size={15} /></span>
        {s.name}
        {s.isDefault && <span className="ver">default</span>}
      </span>
      <span>
        <StatusBadge s={s} busy={busy} />
      </span>
      <span className="dash-mono">{s.ports.length ? s.ports.map((p) => `:${p.port}`).join(" ") : "–"}</span>
      <span className="ds-act" onClick={(e) => e.stopPropagation()}>
        <button className="btn sm icon" title="Restart" disabled={moving || !upNow} onClick={() => onAction("restart")}>
          <Restart size={13} />
        </button>
        {upNow ? (
          <button className="btn sm icon" title="Stop" disabled={moving} onClick={() => onAction("stop")}>
            <Stop size={12} />
          </button>
        ) : (
          <button className="btn sm icon" title="Start" disabled={moving} onClick={() => onAction("start")}>
            <Play size={12} />
          </button>
        )}
      </span>
    </div>
  );
}

function StatusBadge({ s, busy }: { s: Service; busy?: string }) {
  if (busy) return <span className="dash-badge warn"><span className="spinner" />{busy}</span>;
  const tone = isUp(s) ? "ok" : s.active === "failed" ? "bad" : isMoving(s) ? "warn" : "";
  return <span className={`dash-badge ${tone}`}><i />{stateLabel(s)}</span>;
}

function ServiceDetail({
  machine, s, busy, onAction, onManage,
}: {
  machine: string;
  s: Service;
  busy: string | undefined;
  onAction: (a: ServiceAction) => void;
  onManage: () => void;
}) {
  const [lines, setLines] = useState<string[] | null>(null);
  const ref = useRef<HTMLPreElement>(null);
  const stamp = `${s.active}:${s.since ?? ""}`;
  useEffect(() => {
    let live = true;
    setLines(null);
    api.serviceLogs(machine, s.unit)
      .then((l) => live && setLines(l.slice(-30)))
      .catch((e) => live && setLines([errorText(e)]));
    return () => {
      live = false;
    };
  }, [machine, s.unit, stamp]);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);

  const upNow = isUp(s);
  const moving = !!busy || isMoving(s);
  const facts: [string, string | null][] = [
    ["Version", s.version?.split(" ")[0] ?? null],
    ["Ports", s.ports.length ? s.ports.map((p) => `${p.port} ${p.label}`).join(", ") : null],
    ["Memory", mem(s.memory)],
    ["Uptime", uptime(s.since)?.replace(/^up /, "") ?? null],
    ["Unit", s.unit],
  ];

  return (
    <aside className="dash-detail" aria-label={`${s.name} details`}>
      <div className="dd-head">
        <span className={tileClass(s.id)}><ServiceIcon s={s} size={20} /></span>
        <div>
          <b>{s.name}</b>
          <StatusBadge s={s} busy={busy} />
        </div>
      </div>
      <div className="dd-facts">
        {facts.filter(([, v]) => v).map(([k, v]) => (
          <div key={k}><span>{k}</span><em>{v}</em></div>
        ))}
      </div>
      <pre className="dd-log" ref={ref}>
        {!lines ? (
          <span className="l-dim">Reading the journal…</span>
        ) : !lines.length ? (
          <span className="l-dim">Nothing logged yet.</span>
        ) : (
          lines.map((l, i) => (
            <div key={i} className={/\b(error|fail(ed)?|fatal|panic|denied)\b/i.test(l) ? "l-fail" : ""}>{trimJournal(l)}</div>
          ))
        )}
      </pre>
      <div className="dd-actions">
        <button className="btn" onClick={onManage}>Open in Services</button>
        <button className="btn" disabled={moving || !upNow} onClick={() => onAction("restart")}>
          <Restart size={14} /> Restart
        </button>
        {upNow ? (
          <button className="btn dd-stop" disabled={moving} onClick={() => onAction("stop")}>
            <Stop size={13} /> Stop {s.name}
          </button>
        ) : (
          <button className="btn primary dd-stop" disabled={moving} onClick={() => onAction("start")}>
            <Play size={13} /> Start {s.name}
          </button>
        )}
      </div>
    </aside>
  );
}

/* ---------- bits ---------- */

const Shield = () => (
  <svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6.5 1.2 11.3 3v3.4c0 2.6-2 4.6-4.8 5.4C3.7 11 1.7 9 1.7 6.4V3z" />
    <path d="m4.6 6.6 1.4 1.4 2.5-2.6" />
  </svg>
);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const cap = (s: string) => s.slice(0, 1).toUpperCase() + s.slice(1);
const pct = (a: number, b: number) => (b > 0 ? Math.min(100, (a / b) * 100) : 0);
const gb = (n: number) => (n / 1e9).toFixed(n >= 1e10 ? 0 : 1);
const major = (v: string | null | undefined) => v?.match(/\d+/)?.[0] ?? null;
const shortVersion = (v: string | null) => v?.match(/\d+(\.\d+){0,2}/)?.[0] ?? "";
/** "next dev --turbo" → "Next.js", "vite" → "Vite". */
function devTool(script: string | null) {
  const s = (script ?? "").toLowerCase();
  if (s.includes("next")) return "Next.js";
  if (s.includes("vite")) return "Vite";
  if (s.includes("nuxt")) return "Nuxt";
  if (s.includes("astro")) return "Astro";
  if (!s) return "No dev script";
  return "Node";
}
/** Drops journalctl's timestamp and host, keeping the message. */
const trimJournal = (l: string) => l.replace(/^\S+T\S+\s+\S+\s+/, "");

function duration(s: number) {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}
