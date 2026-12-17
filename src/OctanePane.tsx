import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errorText, OctaneInfo, Project, QueueLogLine, Worker } from "./api";
import { Play, Restart, Refresh, Stop } from "./icons";
import { useRefresh } from "./useRefresh";
import { stopAndWait } from "./autoServices";
import { Fact } from "./VitePane";

const since = (secs: number) => {
  const d = Math.max(0, Math.floor(Date.now() / 1000 - secs));
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)} min`;
  return `${Math.floor(d / 3600)} h ${Math.floor((d % 3600) / 60)} min`;
};

const SERVER_NAME: Record<string, string> = { frankenphp: "FrankenPHP", swoole: "Swoole", openswoole: "Open Swoole", roadrunner: "RoadRunner" };

/** Octane's request line: `  200    GET /orders ........ 12.41 ms`. */
const REQUEST = /^\s*(\d{3})\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+).*?([\d.]+)\s*ms\s*$/;

function lineClass(l: string) {
  const r = l.match(REQUEST);
  if (r) {
    const s = +r[1];
    return s >= 500 ? "l-fail" : s >= 400 ? "l-warn" : "l-req";
  }
  if (/error|exception|failed|address already in use|unable to|not found|fatal/i.test(l)) return "l-fail";
  if (/server running|listening|started|reloading|workers? (started|reloaded)/i.test(l)) return "l-done";
  return "";
}

type Tally = { total: number; ok: number; redirect: number; client: number; server: number; median: number | null };

function tally(log: string[]): Tally {
  const t: Tally = { total: 0, ok: 0, redirect: 0, client: 0, server: 0, median: null };
  const ms: number[] = [];
  for (const l of log) {
    const r = l.match(REQUEST);
    if (!r) continue;
    const s = +r[1];
    t.total++;
    if (s >= 500) t.server++;
    else if (s >= 400) t.client++;
    else if (s >= 300) t.redirect++;
    else t.ok++;
    ms.push(+r[4]);
  }
  if (ms.length) {
    ms.sort((a, b) => a - b);
    t.median = ms[Math.floor(ms.length / 2)];
  }
  return t;
}

function RequestBar({ t }: { t: Tally }) {
  const parts: [keyof Tally, string, string][] = [
    ["ok", "ok", "2xx"],
    ["redirect", "redirect", "3xx"],
    ["client", "client", "4xx"],
    ["server", "server", "5xx"],
  ];
  return (
    <div className="oct-tally" aria-label={`${t.total} requests`}>
      <div className="oct-bar">
        {parts.map(([k, cls]) =>
          (t[k] as number) > 0 ? <span key={k} className={`seg-${cls}`} style={{ flexGrow: t[k] as number }} /> : null,
        )}
      </div>
      <div className="oct-legend">
        <span className="oct-total">
          <b>{t.total}</b> {t.total === 1 ? "request" : "requests"}
        </span>
        {parts.map(([k, cls, label]) =>
          (t[k] as number) > 0 ? (
            <span key={k} className={`oct-key key-${cls}`}>
              <i />
              {label} <b>{t[k] as number}</b>
            </span>
          ) : null,
        )}
        {t.median !== null && (
          <span className="oct-median" title="Median response time in this log">
            <b>{t.median < 10 ? t.median.toFixed(1) : Math.round(t.median)}</b> ms median
          </span>
        )}
      </div>
    </div>
  );
}

export default function OctanePane({
  machine,
  project,
  auto,
  server,
  active,
}: {
  machine: string;
  project: Project;
  /** The "Start with site" switch for this service, when auto-start knows it. */
  auto?: React.ReactNode;
  /** The project's Octane process, when Bauxite runs one. */
  server: Worker | null;
  active: boolean;
}) {
  const path = project.path;
  const key = `${path}#octane`;
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState<"start" | "stop" | "restart" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<OctaneInfo | null>(null);
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [, tick] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  const load = useCallback(async () => {
    try {
      setInfo(await api.octaneInfo(path));
    } catch (e) {
      setError(errorText(e));
    }
  }, [path]);
  const [refreshing, refresh] = useRefresh(load);

  useEffect(() => {
    let live: string[] = [];
    let loaded = false;
    const un = listen<QueueLogLine>("autostart-log", ({ payload }) => {
      if (payload.path !== key) return;
      if (!loaded) live.push(payload.line);
      else setLog((l) => (l.length > 1000 ? [...l.slice(-900), payload.line] : [...l, payload.line]));
    });
    api.autostartLog(path, "octane").then((lines) => {
      loaded = true;
      setLog(lines.length ? lines : live);
      live = [];
    });
    return () => {
      un.then((f) => f());
    };
  }, [path, key]);

  // Octane may download its binary on start: read the project again after.
  useEffect(() => {
    load();
  }, [load, server?.running]);

  useEffect(() => {
    if (!active || !server?.running) return;
    const t = setInterval(() => tick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, [active, server?.running]);

  const shown = useMemo(() => (onlyErrors ? log.filter((l) => lineClass(l) === "l-fail" || lineClass(l) === "l-warn") : log), [log, onlyErrors]);
  const t = useMemo(() => tally(log), [log]);

  useEffect(() => {
    const el = logRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  const start = async () => {
    setBusy("start");
    setError(null);
    setLog([]);
    stick.current = true;
    try {
      await api.autostartStart(machine, path, "octane");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setBusy("stop");
    setError(null);
    try {
      await api.autostartStop(path, "octane");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  // Stop, wait for it to exit, then start again with the same settings.
  const restart = async () => {
    setBusy("restart");
    setError(null);
    try {
      await stopAndWait(() => api.autostartStop(path, "octane"));
      setLog([]);
      stick.current = true;
      await api.autostartStart(machine, path, "octane");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const running = !!server?.running;
  // A running server reports its port in `queue`: without OCTANE_PORT each project gets its own.
  const port = (running && Number(server!.queue)) || info?.port || null;
  const url = port ? `http://${machine}.orb.local:${port}` : null;
  const serverName = info ? (SERVER_NAME[info.server] ?? info.server) : "Octane";
  const macBinary = info?.binary && info.hasBinary && !info.linuxBinary;

  return (
    <div className="queues reverb vite octane">
      {error && <div className="banner error">{error}</div>}
      {macBinary && (
        <div className="banner">
          <code>{info!.binary}</code> in {project.name} is a Mac build, which can't run in {machine}. Delete it and start Octane here: it
          downloads the Linux build.
        </div>
      )}

      <div className={`worker ${running ? "is-running" : ""}`}>
        {running && <div className="progress" />}
        <div className="worker-head">
          <div>
            <div className="worker-title">
              <span className={`state ${running ? "on" : ""}`}>
                <span className="dot" />
                {running
                  ? server!.stopping
                    ? "Stopping Octane…"
                    : since(server!.startedAt) === "just now"
                      ? `${serverName} started just now`
                      : `${serverName} running for ${since(server!.startedAt)}`
                  : server?.exit
                    ? `Octane ${server.exit.toLowerCase()}`
                    : "Octane isn't running"}
              </span>
              {running && server!.auto && (
                <span className="vite-auto" title="Started when the site was opened; stops when it goes idle">
                  auto
                </span>
              )}
            </div>
            <p className="hint">
              <code>php artisan octane:start</code> in {machine}
              {running && url && (
                <>
                  , serving{" "}
                  <button className="oct-url" onClick={() => openUrl(url)}>
                    {url}
                  </button>
                </>
              )}
            </p>
          </div>
          <div className="actions">
            {auto}
            {running && (
              <button className={`btn icon ${busy === "restart" ? "spinning" : ""}`} title="Restart Octane" disabled={!!busy || server!.stopping} onClick={restart}>
                <Restart />
              </button>
            )}
            {running ? (
              <button className="btn" disabled={busy === "stop" || server!.stopping} onClick={stop}>
                <Stop /> {server!.stopping ? "Stopping…" : "Stop Octane"}
              </button>
            ) : (
              <button className="btn primary" disabled={busy === "start"} onClick={start}>
                <Play /> {busy === "start" ? "Starting…" : "Start Octane"}
              </button>
            )}
          </div>
        </div>
        {t.total > 0 && <RequestBar t={t} />}
        <pre
          className="terminal worker-log"
          ref={logRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {shown.length === 0 ? (
            <span className="l-dim">
              {onlyErrors && log.length
                ? "No errors in this log."
                : running
                  ? `Waiting for ${serverName}…`
                  : "Opening the site starts Octane when auto-start is on, or start it here. Each request shows up in this log."}
            </span>
          ) : (
            shown.map((l, i) => (
              <div key={i} className={lineClass(l)}>
                {l}
              </div>
            ))
          )}
        </pre>
        {(log.length > 0 || (!running && server)) && (
          <div className="worker-foot">
            <label className="inline oct-filter">
              <input type="checkbox" checked={onlyErrors} onChange={(e) => setOnlyErrors(e.target.checked)} /> Errors only
            </label>
            <span className="spacer" />
            {!running && server && (
              <button
                className="btn ghost"
                onClick={() => {
                  api.autostartForget(path, "octane");
                  setLog([]);
                }}
              >
                Clear log
              </button>
            )}
          </div>
        )}
      </div>

      <h3 className="list-title">
        App server
        <span className="spacer" />
        <button
          className={`btn icon ${refreshing ? "spinning" : ""}`}
          title="Read the project files again"
          disabled={refreshing}
          aria-busy={refreshing}
          onClick={refresh}
        >
          <Refresh />
        </button>
      </h3>
      {!info ? (
        <p className="muted">Reading {project.name}/.env…</p>
      ) : (
        <div className="reverb-settings">
          <dl className="group">
            <Fact name="Server" value={`${serverName} (from ${info.serverFrom})`} />
            <Fact name="Address" value={url} copy open={running} />
            <Fact name="Octane" value={info.version ? `v${info.version}` : null} />
          </dl>
          <dl className="group">
            <Fact
              name="Binary"
              value={
                !info.binary
                  ? "PHP extension"
                  : !info.hasBinary
                    ? "Downloads on first start"
                    : info.linuxBinary
                      ? `${info.binary} (Linux)`
                      : `${info.binary} (Mac build)`
              }
              mono={!!info.binary && info.hasBinary}
            />
            <Fact name="Reload on save" value={info.canWatch ? "On (--watch)" : "Off: npm i -D chokidar"} />
          </dl>
        </div>
      )}
      <p className="hint footnote">
        Octane runs inside {machine}.{" "}
        {info?.fixedPort ? (
          <>
            It always listens on port {info.port}, from <code>OCTANE_PORT</code> in .env.
          </>
        ) : (
          <>
            Without <code>OCTANE_PORT</code> in .env, each project gets the first free port from 8000.
          </>
        )}{" "}
        Opening the site starts it with the other services and stops it after 15 idle minutes. The <code>{project.host ?? ".test"}</code> site
        itself still goes through nginx and PHP-FPM, so open the address above to reach Octane.
      </p>
    </div>
  );
}
