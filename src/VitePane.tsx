import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { api, errorText, Project, QueueLogLine, ViteInfo, Worker } from "./api";
import { Check, Copy, External, Play, Restart, Refresh, Stop } from "./icons";
import { useRefresh } from "./useRefresh";
import { stopAndWait } from "./autoServices";

const since = (secs: number) => {
  const d = Math.max(0, Math.floor(Date.now() / 1000 - secs));
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)} min`;
  return `${Math.floor(d / 3600)} h ${Math.floor((d % 3600) / 60)} min`;
};

/** A line of Vite output, coloured by what happened. */
function lineClass(l: string) {
  if (/error|failed|EADDRINUSE|ENOENT|isn't installed|missing|Cannot find/i.test(l)) return "l-fail";
  if (/ready in|➜\s+(Local|Network|APP_URL)|LARAVEL v/i.test(l)) return "l-done";
  if (/hmr update|page reload|Adding Linux builds|^>/i.test(l)) return "l-run";
  return "";
}

export function Fact({ name, value, mono, copy, open }: { name: string; value: string | null; mono?: boolean; copy?: boolean; open?: boolean }) {
  const [copied, setCopied] = useState(false);
  const doCopy = async () => {
    if (!value) return;
    await writeText(value).catch(() => navigator.clipboard?.writeText(value));
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  return (
    <div className="setting">
      <dt>{name}</dt>
      <dd className={value ? "" : "unset"}>
        <span className={`val ${mono ? "mono" : ""}`}>{value ?? "—"}</span>
        {copy && value && (
          <button className="btn icon ghost sm" title={copied ? "Copied" : `Copy ${name.toLowerCase()}`} onClick={doCopy}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
        )}
        {open && value && (
          <button className="btn icon ghost sm" title={`Open ${value}`} onClick={() => openUrl(value)}>
            <External size={14} />
          </button>
        )}
      </dd>
    </div>
  );
}

export default function VitePane({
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
  /** The project's Vite process, when Bauxite runs one. */
  server: Worker | null;
  active: boolean;
}) {
  const path = project.path;
  const key = `${path}#vite`;
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState<"start" | "stop" | "restart" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<ViteInfo | null>(null);
  const [, tick] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  const load = useCallback(async () => {
    try {
      setInfo(await api.viteInfo(path));
    } catch (e) {
      setError(errorText(e));
    }
  }, [path]);
  const [refreshing, refresh] = useRefresh(load);

  // The log so far (Vite may have been started by a site visit), then live lines.
  useEffect(() => {
    let live: string[] = [];
    let loaded = false;
    const un = listen<QueueLogLine>("autostart-log", ({ payload }) => {
      if (payload.path !== key) return;
      // Vite writes public/hot once it's ready: read it again.
      if (/ready in/i.test(payload.line)) setTimeout(load, 400);
      if (!loaded) live.push(payload.line);
      else setLog((l) => (l.length > 1000 ? [...l.slice(-900), payload.line] : [...l, payload.line]));
    });
    api.autostartLog(path, "vite").then((lines) => {
      loaded = true;
      setLog(lines.length ? lines : live);
      live = [];
    });
    return () => {
      un.then((f) => f());
    };
  }, [path, key, load]);

  // public/hot changes when the server starts or stops.
  useEffect(() => {
    load();
  }, [load, server?.running]);

  useEffect(() => {
    if (!active || !server?.running) return;
    const t = setInterval(() => tick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, [active, server?.running]);

  useEffect(() => {
    const el = logRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [log]);

  const start = async () => {
    setBusy("start");
    setError(null);
    setLog([]);
    stick.current = true;
    try {
      await api.autostartStart(machine, path, "vite");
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
      await api.autostartStop(path, "vite");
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
      await stopAndWait(() => api.autostartStop(path, "vite"));
      setLog([]);
      stick.current = true;
      await api.autostartStart(machine, path, "vite");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const running = !!server?.running;
  const local = [...log].reverse().map((l) => l.match(/Local:\s+(\S+)/)?.[1]).find(Boolean) ?? null;
  const devUrl = info?.hotUrl ?? local;
  const staleHot = !running && !!info?.hotUrl;

  return (
    <div className="queues reverb vite">
      {error && <div className="banner error">{error}</div>}
      {info && !info.hasNodeModules && (
        <div className="banner">
          {project.name} has no <code>node_modules</code> yet. Run <code>npm install</code> in the Terminal tab first.
        </div>
      )}
      {staleHot && (
        <div className="banner">
          <code>public/hot</code> still points at <code>{info!.hotUrl}</code>, but Vite isn't running, so pages load no CSS or JS. Start Vite,
          or delete <code>public/hot</code> to use the built assets.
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
                    ? "Stopping Vite…"
                    : since(server!.startedAt) === "just now"
                      ? "Vite started just now"
                      : `Vite running for ${since(server!.startedAt)}`
                  : server?.exit
                    ? `Vite ${server.exit.toLowerCase()}`
                    : "Vite isn't running"}
              </span>
              {running && server!.auto && (
                <span className="vite-auto" title="Started when the site was opened; stops when it goes idle">
                  auto
                </span>
              )}
            </div>
            <p className="hint">
              <code>npm run dev</code>
              {info?.devScript && (
                <>
                  {" "}
                  (<code>{info.devScript}</code>)
                </>
              )}{" "}
              in {machine}
              {running && devUrl && (
                <>
                  , serving <code>{devUrl}</code>
                </>
              )}
            </p>
          </div>
          <div className="actions">
            {auto}
            {running && (
              <button className={`btn icon ${busy === "restart" ? "spinning" : ""}`} title="Restart Vite" disabled={!!busy || server!.stopping} onClick={restart}>
                <Restart />
              </button>
            )}
            {running ? (
              <button className="btn" disabled={busy === "stop" || server!.stopping} onClick={stop}>
                <Stop /> {server!.stopping ? "Stopping…" : "Stop Vite"}
              </button>
            ) : (
              <button className="btn primary" disabled={busy === "start" || info?.hasNodeModules === false} onClick={start}>
                <Play /> {busy === "start" ? "Starting…" : "Start Vite"}
              </button>
            )}
          </div>
        </div>
        <pre
          className="terminal worker-log"
          ref={logRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {log.length === 0 ? (
            <span className="l-dim">
              {running
                ? "Waiting for Vite…"
                : "Start Vite for hot reloading while you work. Opening the site starts it too, when auto-start is on."}
            </span>
          ) : (
            log.map((l, i) => (
              <div key={i} className={lineClass(l)}>
                {l}
              </div>
            ))
          )}
        </pre>
        {!running && server && (
          <div className="worker-foot">
            <button
              className="btn ghost"
              onClick={() => {
                api.autostartForget(path, "vite");
                setLog([]);
              }}
            >
              Clear log
            </button>
          </div>
        )}
      </div>

      <h3 className="list-title">
        Dev server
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
        <p className="muted">Reading {project.name}/package.json…</p>
      ) : (
        <div className="reverb-settings">
          <dl className="group">
            <Fact name="Assets load from" value={running || info.hotUrl ? devUrl : "public/build (built assets)"} copy={running} open={running && !!devUrl} />
            <Fact name="Hot file" value={info.hotUrl ? "public/hot" : null} mono />
          </dl>
          <dl className="group">
            <Fact name="Vite" value={info.viteVersion ? `v${info.viteVersion}` : null} />
            <Fact name="Config" value={info.configFile} mono />
            <Fact name="dev script" value={info.devScript} mono />
          </dl>
        </div>
      )}
      <p className="hint footnote">
        Vite runs inside {machine}. Before it starts, Bauxite adds the Linux builds of native modules your Mac's <code>node_modules</code> lacks
        (without touching package.json) and points Vite at the <code>.test</code> certificate, so HMR works over https.
      </p>
    </div>
  );
}
