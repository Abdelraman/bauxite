import { forwardRef, useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { api, errorText, InstallLine, Service, ServiceAction, ServiceGroup } from "./api";
import { Activity, Bolt, Check, ChevronDown, Copy, Database, External, Globe, Logs, Mail, Play, Plus, Refresh, Restart, Server, Stop, Trash } from "./icons";
import PasswordField, { DEFAULT_DB_PASSWORD, validPassword } from "./PasswordField";
import { useRefresh } from "./useRefresh";
import DialogClose from "./DialogClose";

const GROUPS: { id: ServiceGroup; title: string; sub: string }[] = [
  { id: "database", title: "Databases", sub: "Reachable at 127.0.0.1 from your Mac and from your sites." },
  { id: "cache", title: "Cache and queues", sub: "" },
  { id: "mail", title: "Mail", sub: "" },
  { id: "web", title: "Web and PHP", sub: "Stopping these takes your .test sites down." },
  { id: "app", title: "Apps", sub: "" },
];

/** Services Bauxite can add from here, by catalog item. */
const ADDABLE = [
  { catalog: "mysql", name: "MariaDB", group: "database", text: "MySQL-compatible database, root user with a password", password: "Root password" },
  { catalog: "postgres", name: "PostgreSQL", group: "database", text: "PostgreSQL server, postgres user with a password", password: "postgres password" },
  { catalog: "redis", name: "Redis", group: "cache", text: "Cache, queues and sessions" },
  { catalog: "mailpit", name: "Mailpit", group: "mail", text: "Catches the mail your apps send, so you can read it in each project's Mail tab" },
] as const;

const DB_USER: Record<string, string> = { mariadb: "root", postgres: "postgres" };
const DB_CONNECTION: Record<string, string> = { mariadb: "mysql", postgres: "pgsql" };

export const isUp = (s: Service) => s.active === "active";
export const isMoving = (s: Service) => s.active === "activating" || s.active === "deactivating" || s.active === "reloading";

export function stateLabel(s: Service) {
  if (s.active === "active") return "Running";
  if (s.active === "failed") return "Failed";
  if (s.active === "activating") return "Starting…";
  if (s.active === "deactivating") return "Stopping…";
  return "Stopped";
}

export const uptime = (since: number | null) => {
  if (!since) return null;
  const d = Math.max(0, Math.floor(Date.now() / 1000 - since));
  if (d < 60) return "up just now";
  if (d < 3600) return `up ${Math.floor(d / 60)} min`;
  if (d < 86400) return `up ${Math.floor(d / 3600)} h ${Math.floor((d % 3600) / 60)} min`;
  return `up ${Math.floor(d / 86400)} d ${Math.floor((d % 86400) / 3600)} h`;
};

export const mem = (b: number | null) => (b == null ? null : b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : `${Math.max(1, Math.round(b / (1 << 20)))} MB`);

export function ServiceIcon({ s, size = 18 }: { s: { id: string; group: ServiceGroup }; size?: number }) {
  if (s.group === "database") return <Database size={size} />;
  if (s.group === "cache") return <Bolt size={size} />;
  if (s.group === "mail") return <Mail size={size} />;
  if (s.id === "nginx") return <Globe size={size} />;
  if (s.id.startsWith("php")) return <b className="svc-php">php</b>;
  return <Server size={size} />;
}

export const tileClass = (id: string) => `svc-tile st-${id.startsWith("php") ? "php" : id}`;

export default function ServicesPage({ machine }: { machine: string }) {
  const [list, setList] = useState<Service[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What Bauxite is doing to each unit (or catalog item, while installing).
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [logsOpen, setLogsOpen] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Service | null>(null);
  const [installLine, setInstallLine] = useState<Record<string, string>>({});
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const load = useCallback(async () => {
    try {
      setList(await api.services(machine));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [machine]);

  useEffect(() => {
    setList(null);
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [load]);
  const [refreshing, refresh] = useRefresh(load);

  useEffect(() => {
    const un = listen<InstallLine>("install-log", ({ payload }) => {
      if (payload.machine === machine) setInstallLine((l) => ({ ...l, [payload.item]: payload.line }));
    });
    return () => {
      un.then((f) => f());
    };
  }, [machine]);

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
      await load();
      mark(s.unit, null);
    }
  };

  const makeDefault = async (s: Service) => {
    const v = s.id.slice(4);
    mark(s.unit, "Switching…");
    setError(null);
    try {
      await api.phpUse(machine, v);
    } catch (e) {
      setError(`Couldn't make PHP ${v} the default: ${errorText(e)}`);
    } finally {
      await load();
      mark(s.unit, null);
    }
  };

  /** Installs another PHP version; picking it as the default is a separate step. */
  const installPhp = async (version: string) => {
    mark("php", `Installing PHP ${version}…`);
    setError(null);
    try {
      await api.install(machine, "php", version, null);
    } catch (e) {
      setError(`Couldn't install PHP ${version}: ${errorText(e)}`);
    } finally {
      await load();
      mark("php", null);
      setInstallLine((l) => ({ ...l, php: "" }));
    }
  };

  const install = async (catalog: string, name: string, password: string | null) => {
    mark(catalog, `Installing ${name}…`);
    setError(null);
    try {
      await api.install(machine, catalog, null, password);
    } catch (e) {
      setError(`Couldn't install ${name}: ${errorText(e)}`);
    } finally {
      await load();
      mark(catalog, null);
      setInstallLine((l) => ({ ...l, [catalog]: "" }));
    }
  };

  const remove = async (s: Service, deleteData: boolean) => {
    setRemoving(null);
    mark(s.unit, "Removing…");
    setError(null);
    try {
      await api.serviceRemove(machine, s.id, deleteData);
      if (logsOpen === s.unit) setLogsOpen(null);
    } catch (e) {
      setError(`Couldn't remove ${s.name}: ${errorText(e)}`);
    } finally {
      await load();
      mark(s.unit, null);
      setInstallLine((l) => ({ ...l, [s.id]: "" }));
    }
  };

  const running = list?.filter(isUp).length ?? 0;
  const down = list?.filter((s) => s.active === "failed") ?? [];
  const present = new Set(list?.map((s) => s.catalog));
  const addable = ADDABLE.filter((a) => !present.has(a.catalog));

  const jump = (unit: string) => {
    const el = rowRefs.current[unit];
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  };

  return (
    <section className="services">
      <header className="page-head">
        <div>
          <h1>Services</h1>
          <p className="lead">
            What runs inside <b className="ink">{machine}</b>. Start, stop or restart anything, and read its log when something
            looks off.
          </p>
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
        </div>
      </header>

      {error && <div className="banner error">{error}</div>}
      {removing && (
        <RemoveService s={removing} machine={machine} onCancel={() => setRemoving(null)} onConfirm={(d) => remove(removing, d)} />
      )}

      {!list ? (
        <p className="muted">Asking {machine} what's running…</p>
      ) : (
        <>
          <div className={`svc-board ${down.length ? "has-failed" : running === list.length ? "all-up" : ""}`}>
            <div className="svc-board-text">
              <div className="svc-board-count">
                <b>{running}</b>
                <span>of {list.length} running</span>
              </div>
              <p className="hint">
                {down.length
                  ? `${down.map((s) => s.name).join(", ")} failed. Open its log to see why.`
                  : running === list.length
                    ? "Everything is up."
                    : `${list.length - running} stopped.`}
              </p>
            </div>
            <div className="svc-lights" role="list" aria-label="Service states">
              {list.map((s, i) => {
                const php = s.id.startsWith("php-");
                if (php) {
                  // All PHP versions share one light, placed where the first one is.
                  if (list.findIndex((x) => x.id.startsWith("php-")) !== i) return null;
                  return (
                    <PhpLight
                      key="php"
                      machine={machine}
                      versions={list
                        .filter((x) => x.id.startsWith("php-"))
                        .sort((a, b) => b.id.slice(4).localeCompare(a.id.slice(4), undefined, { numeric: true }))}
                      busy={busy}
                      installLine={installLine.php ?? ""}
                      onPick={makeDefault}
                      onInstall={installPhp}
                      onJump={jump}
                    />
                  );
                }
                return (
                <button
                  key={s.unit}
                  role="listitem"
                  className={`svc-light ${busy[s.unit] || isMoving(s) ? "moving" : s.active}`}
                  title={`${s.name}: ${busy[s.unit] ?? stateLabel(s)}`}
                  onClick={() => jump(s.unit)}
                >
                  <span className="svc-light-led" />
                  <span className="svc-light-name">{s.name}</span>
                </button>
                );
              })}
            </div>
          </div>

          {list.length === 0 && (
            <div className="empty">
              <Activity size={28} />
              <h2>No services yet</h2>
              <p className="muted">Add a database, Redis or Mailpit below, or install nginx and PHP from Manage tools.</p>
            </div>
          )}

          {GROUPS.map((g) => {
            const items = list.filter((s) => s.group === g.id);
            if (!items.length) return null;
            return (
              <div key={g.id} className="svc-group">
                <h3 className="list-title">
                  {g.title} <span className="count">{items.length}</span>
                  {g.sub && <span className="hint svc-group-sub">{g.sub}</span>}
                </h3>
                <div className="list">
                  {items.map((s) => (
                    <ServiceRow
                      key={s.unit}
                      ref={(el) => {
                        rowRefs.current[s.unit] = el;
                      }}
                      s={s}
                      machine={machine}
                      busy={busy[s.unit] ?? null}
                      line={installLine[s.id] ?? ""}
                      onRemove={() => setRemoving(s)}
                      logsOpen={logsOpen === s.unit}
                      onLogs={() => setLogsOpen((o) => (o === s.unit ? null : s.unit))}
                      onAction={(a) => act(s, a)}
                    />
                  ))}
                </div>
              </div>
            );
          })}

          {addable.length > 0 && (
            <div className="svc-group">
              <h3 className="list-title">
                Add a service <span className="hint svc-group-sub">Installs into {machine} and starts with it.</span>
              </h3>
              <div className="svc-add">
                {addable.map((a) => (
                  <AddService
                    key={a.catalog}
                    item={a}
                    busy={busy[a.catalog] ?? null}
                    line={installLine[a.catalog] ?? ""}
                    onInstall={(pw) => install(a.catalog, a.name, pw)}
                  />
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** The one light for every PHP version: shows the default and picks another. */
function PhpLight({
  machine,
  versions,
  busy,
  installLine,
  onPick,
  onInstall,
  onJump,
}: {
  machine: string;
  versions: Service[];
  busy: Record<string, string>;
  /** Latest output line while a version installs. */
  installLine: string;
  onPick: (s: Service) => void;
  onInstall: (version: string) => void;
  onJump: (unit: string) => void;
}) {
  const [open, setOpen] = useState(false);
  /** Versions apt can install that aren't installed; null while asking. */
  const [offer, setOffer] = useState<string[] | null>(null);
  const [offerError, setOfferError] = useState<string | null>(null);
  const installing = busy.php ?? null;
  const installed = versions.map((s) => s.id.slice(4)).join(" ");

  // Ask the machine what it can install when the menu opens, and again after an install.
  useEffect(() => {
    if (!open || installing) return;
    let live = true;
    setOfferError(null);
    api
      .probe(machine)
      .then((r) => {
        const have = installed.split(" ");
        const php = r.entries.find((e) => e.id === "php");
        if (live) setOffer((php?.versions ?? []).filter((v) => !have.includes(v)));
      })
      .catch((e) => live && setOfferError(errorText(e)));
    return () => {
      live = false;
    };
  }, [open, machine, installing, installed]);
  const wrap = useRef<HTMLDivElement>(null);
  const v = (s: Service) => s.id.slice(4);
  const current = versions.find((s) => s.isDefault) ?? null;
  const switching = versions.find((s) => busy[s.unit] === "Switching…");
  const shown = switching ?? current ?? versions[0];
  const moving = !!busy[shown.unit] || isMoving(shown) || !!installing;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const label = current ? `PHP ${v(current)}` : "PHP";
  return (
    <div className="php-light-wrap" ref={wrap} role="listitem">
      <button
        className={`svc-light php-light ${moving ? "moving" : shown.active} ${open ? "open" : ""}`}
        title={installing ?? (switching ? `Switching to PHP ${v(switching)}…` : current ? `Default PHP: ${v(current)}` : "No default PHP")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="svc-light-led" />
        <span className="svc-light-name">{switching ? `PHP ${v(switching)}` : label}</span>
        {versions.length > 1 && <span className="php-light-more">+{versions.length - 1}</span>}
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className="php-menu" role="menu" aria-label="Default PHP version">
          <div className="php-menu-head">
            <b>Default PHP</b>
            <span>The php command and your .test sites use it.</span>
          </div>
          <div className="php-menu-list">
            {versions.map((s) => {
              const on = s.isDefault;
              const work = busy[s.unit];
              return (
                <button
                  key={s.unit}
                  role="menuitemradio"
                  aria-checked={on}
                  className={`php-opt ${on ? "on" : ""}`}
                  disabled={!!switching || !!work}
                  onClick={() => {
                    if (!on) onPick(s);
                    setOpen(false);
                  }}
                >
                  <span className="php-radio" />
                  <span className="php-opt-text">
                    <b>PHP {v(s)}</b>
                    <span>{s.version && s.version !== v(s) ? s.version : s.unit}</span>
                  </span>
                  <span className={`php-opt-state ${isUp(s) ? "up" : ""}`}>
                    {work ?? (on ? "Default" : isUp(s) ? "Running" : "Stopped")}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="php-menu-install">
            <div className="php-menu-sub">Install another version</div>
            {installing ? (
              <div className="php-installing">
                <span className="spinner" />
                <span className="php-installing-text">
                  <b>{installing}</b>
                  <code>{installLine || "Starting…"}</code>
                </span>
              </div>
            ) : offerError ? (
              <div className="php-menu-note bad">Couldn't list versions: {offerError}</div>
            ) : offer === null ? (
              <div className="php-menu-note">
                <span className="spinner" /> Asking {machine} for versions…
              </div>
            ) : offer.length === 0 ? (
              <div className="php-menu-note">Every available version is installed.</div>
            ) : (
              <div className="php-chips">
                {offer.map((ver) => (
                  <button
                    key={ver}
                    className="php-chip"
                    title={`Install PHP ${ver} with FPM and the usual Laravel extensions`}
                    disabled={!!switching}
                    onClick={() => onInstall(ver)}
                  >
                    <Plus size={12} /> {ver}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            className="php-menu-foot"
            onClick={() => {
              setOpen(false);
              onJump((current ?? versions[0]).unit);
            }}
          >
            Show PHP services
          </button>
        </div>
      )}
    </div>
  );
}

const ServiceRow = forwardRef<
  HTMLDivElement,
  {
    s: Service;
    machine: string;
    busy: string | null;
    /** Latest output line while it's being removed. */
    line: string;
    onRemove: () => void;
    logsOpen: boolean;
    onLogs: () => void;
    onAction: (a: ServiceAction) => void;
  }
>(function ServiceRow({ s, machine, busy, line, onRemove, logsOpen, onLogs, onAction }, ref) {
  const up = isUp(s);
  const moving = !!busy || isMoving(s);
  const facts = [s.version && (s.id.startsWith("php") ? `PHP ${s.version}` : s.version), up && uptime(s.since), up && mem(s.memory)].filter(Boolean);

  return (
    <div ref={ref} className={`svc ${moving ? "working" : ""} ${s.active === "failed" ? "is-failed" : ""}`}>
      {moving && <span className="progress" />}
      <div className="svc-row">
        <span className={tileClass(s.id)}>
          <ServiceIcon s={s} />
        </span>
        <div className="svc-main">
          <div className="svc-name">
            {s.name}
            {s.isDefault && (
              <span className="ver svc-default" title="The php command and your .test sites run this version">
                Default
              </span>
            )}
            {!s.enabled && <span className="ver" title="Doesn't start with the machine">Manual start</span>}
          </div>
          {busy && line ? (
            <div className="svc-facts svc-live">{line}</div>
          ) : (
            <div className="svc-facts">
              {facts.map((f, i) => (
                <span key={i}>{f}</span>
              ))}
              <code className="svc-unit">{s.unit}</code>
            </div>
          )}
        </div>
        {s.ports.length > 0 && (
          <div className="svc-ports">
            {s.ports.map((p) => (
              <span key={p.port} className={`port ${p.listening ? "open" : ""}`} title={p.listening ? `Listening on ${p.port}` : `Nothing on ${p.port}`}>
                <span className="port-dot" />
                {p.label} <b>{p.port}</b>
              </span>
            ))}
          </div>
        )}
        <span className={`state svc-state ${up ? "on" : ""} ${s.active === "failed" ? "bad" : ""} ${moving ? "working" : ""}`}>
          {moving ? <span className="spinner" /> : <span className="dot" />}
          {busy ?? stateLabel(s)}
        </span>
        <div className="svc-actions">
          {s.id === "mailpit" && up && (
            <button className="btn ghost icon" title="Open the Mailpit inbox in your browser" onClick={() => openUrl("http://localhost:8025")}>
              <External />
            </button>
          )}
          <button className={`btn ghost icon ${logsOpen ? "on" : ""}`} title={logsOpen ? "Hide log" : "Show log"} aria-pressed={logsOpen} onClick={onLogs}>
            <Logs />
          </button>
          <button className="btn ghost icon" title="Restart" disabled={moving || !up} onClick={() => onAction("restart")}>
            <Restart />
          </button>
          {s.removable && (
            <button className="btn ghost icon del" title={`Remove ${s.name}`} disabled={moving} onClick={onRemove}>
              <Trash />
            </button>
          )}
          {up ? (
            <button
              className="btn"
              disabled={moving || s.isDefault}
              title={s.isDefault ? "Your .test sites run on this version. Make another version the default first." : undefined}
              onClick={() => onAction("stop")}
            >
              <Stop size={14} /> Stop
            </button>
          ) : (
            <button className="btn primary" disabled={moving} onClick={() => onAction("start")}>
              <Play size={14} /> Start
            </button>
          )}
        </div>
      </div>
      {s.group === "database" && <Connection s={s} />}
      {logsOpen && <ServiceLog machine={machine} unit={s.unit} stamp={`${s.active}${s.since}`} />}
    </div>
  );
});

function Connection({ s }: { s: Service }) {
  const [copied, setCopied] = useState(false);
  const port = s.ports[0]?.port ?? 0;
  const user = DB_USER[s.id] ?? "root";
  const env = [`DB_CONNECTION=${DB_CONNECTION[s.id] ?? "mysql"}`, "DB_HOST=127.0.0.1", `DB_PORT=${port}`, `DB_USERNAME=${user}`, "DB_PASSWORD="].join("\n");
  const copy = async () => {
    await writeText(env).catch(() => navigator.clipboard?.writeText(env));
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  return (
    <dl className="svc-conn">
      <div>
        <dt>Host</dt>
        <dd>127.0.0.1</dd>
      </div>
      <div>
        <dt>Port</dt>
        <dd>{port}</dd>
      </div>
      <div>
        <dt>User</dt>
        <dd>{user}</dd>
      </div>
      <div>
        <dt>Password</dt>
        <dd className="soft">The one you set when installing</dd>
      </div>
      <button className="btn ghost svc-copy" onClick={copy}>
        {copied ? <Check size={14} /> : <Copy size={14} />}
        {copied ? "Copied" : "Copy .env lines"}
      </button>
    </dl>
  );
}

function ServiceLog({ machine, unit, stamp }: { machine: string; unit: string; stamp: string }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLPreElement>(null);
  const load = useCallback(async () => {
    try {
      setLines(await api.serviceLogs(machine, unit));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [machine, unit]);
  // Reload when the service changes state, so a failed start shows why.
  useEffect(() => {
    load();
  }, [load, stamp]);
  const [refreshing, refresh] = useRefresh(load);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);

  return (
    <div className="svc-log">
      <div className="svc-log-head">
        <span>
          <code>journalctl -u {unit}</code>, last 200 lines
        </span>
        <button className={`cbtn ${refreshing ? "spinning" : ""}`} disabled={refreshing} onClick={refresh}>
          <Refresh size={13} /> Reload
        </button>
      </div>
      <pre className="terminal" ref={ref}>
        {error ? (
          <span className="l-fail">{error}</span>
        ) : !lines ? (
          <span className="l-dim">Reading the journal…</span>
        ) : lines.length === 0 ? (
          <span className="l-dim">Nothing logged yet.</span>
        ) : (
          lines.map((l, i) => (
            <div key={i} className={/\b(error|fail(ed)?|fatal|panic|denied)\b/i.test(l) ? "l-fail" : ""}>
              {l}
            </div>
          ))
        )}
      </pre>
    </div>
  );
}

function AddService({
  item,
  busy,
  line,
  onInstall,
}: {
  item: (typeof ADDABLE)[number];
  busy: string | null;
  line: string;
  onInstall: (password: string | null) => void;
}) {
  const asks = "password" in item;
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState(DEFAULT_DB_PASSWORD);
  return (
    <div className={`svc-add-item ${busy ? "working" : ""}`}>
      {busy && <span className="progress" />}
      <span className={tileClass(item.catalog === "mysql" ? "mariadb" : item.catalog)}>
        <ServiceIcon s={{ id: item.catalog, group: item.group }} />
      </span>
      <div className="svc-main">
        <div className="svc-name">{item.name}</div>
        <div className="svc-add-text">{busy ? line || busy : item.text}</div>
      </div>
      {busy ? (
        <span className="state working">
          <span className="spinner" />
          Installing…
        </span>
      ) : asks && open ? (
        <div className="actions">
          <PasswordField value={pw} onChange={setPw} label={item.password} />
          <button className="btn ghost" onClick={() => setOpen(false)}>
            Cancel
          </button>
          <button className="btn primary" disabled={!validPassword(pw)} onClick={() => onInstall(pw)}>
            Install
          </button>
        </div>
      ) : (
        <button className="btn" onClick={() => (asks ? setOpen(true) : onInstall(null))}>
          <Plus size={14} /> Install
        </button>
      )}
    </div>
  );
}

/** What removing a service breaks, and what its data is. */
function removeCopy(s: Service) {
  const v = s.id.startsWith("php-") ? s.id.slice(4) : "";
  switch (s.group) {
    case "database":
      return {
        breaks: "Apps that use it can't connect until you install it again.",
        data: s.id === "postgres" ? "every database in /var/lib/postgresql" : "every database in /var/lib/mysql",
        typed: true,
      };
    case "cache":
      return { breaks: "Apps that use it for cache, queues or sessions start failing.", data: "the saved data in /var/lib/" + (s.id === "redis" ? "redis" : s.id), typed: false };
    case "mail":
      return { breaks: "Mail your projects send goes nowhere, and the Mail tab empties.", data: "every caught mail", typed: false };
    default:
      return s.id === "nginx"
        ? { breaks: "Your .test sites stop loading until you install nginx again.", data: "its config in /etc/nginx", typed: false }
        : s.isDefault
          ? { breaks: `PHP ${v} is the default: the php command and your .test sites move to the newest version left, or stop working if it's the only one.`, data: `its config in /etc/php/${v}`, typed: false }
          : { breaks: `Projects that need PHP ${v} have to use the default version instead.`, data: `its config in /etc/php/${v}`, typed: false };
  }
}

function RemoveService({
  s,
  machine,
  onCancel,
  onConfirm,
}: {
  s: Service;
  machine: string;
  onCancel: () => void;
  onConfirm: (deleteData: boolean) => void;
}) {
  const copy = removeCopy(s);
  const [wipe, setWipe] = useState(false);
  const [typed, setTyped] = useState("");
  const needsName = wipe && copy.typed;
  const ok = !needsName || typed === s.name;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="dialog remove-dialog" role="alertdialog" aria-modal="true" aria-labelledby="rm-title">
        <DialogClose onClose={() => onCancel()} />
        <span className={tileClass(s.id)}>
          <ServiceIcon s={s} size={20} />
        </span>
        <h2 id="rm-title">
          Remove {s.name} from {machine}?
        </h2>
        <p className="muted">
          Bauxite stops it and uninstalls its packages. {copy.breaks}
        </p>
        <label className={`wipe ${wipe ? "on" : ""}`}>
          <input type="checkbox" checked={wipe} onChange={(e) => setWipe(e.target.checked)} />
          <span>
            <b>Also delete its data</b>
            <span className="hint">
              {wipe
                ? `Deletes ${copy.data}. This can't be undone.`
                : `Unticked, ${copy.data} is kept, and installing ${s.name} again picks it up.`}
            </span>
          </span>
        </label>
        {needsName && (
          <label>
            <span>
              Type <strong className="confirm-name">{s.name}</strong> to delete its databases
            </span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ok && onConfirm(wipe)} spellCheck={false} autoComplete="off" autoFocus />
          </label>
        )}
        <div className="dialog-actions">
          <button className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn danger" disabled={!ok} onClick={() => onConfirm(wipe)}>
            {wipe ? `Remove ${s.name} and its data` : `Remove ${s.name}`}
          </button>
        </div>
      </div>
    </div>
  );
}
