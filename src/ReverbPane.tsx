import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { api, errorText, Project, QueueLogLine, ReverbConfig, Worker } from "./api";
import { Check, Copy, Play, Restart, Refresh, Stop } from "./icons";
import { useRefresh } from "./useRefresh";
import { stopAndWait } from "./autoServices";

const since = (secs: number) => {
  const d = Math.max(0, Math.floor(Date.now() / 1000 - secs));
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)} min`;
  return `${Math.floor(d / 3600)} h ${Math.floor((d % 3600) / 60)} min`;
};

/** A line of `reverb:start --debug` output, coloured by what happened. */
function lineClass(l: string) {
  if (/error|exception|failed|address already in use/i.test(l)) return "l-fail";
  if (/Starting (secure )?server|Connection Established/i.test(l)) return "l-done";
  if (/Message (Received|Handled)|Pruning|Pinging|Ping/i.test(l)) return "l-run";
  return "";
}

/** One setting from .env: its value, or a quiet dash when it isn't set. */
function Setting({ name, envKey, value, copy }: { name: string; envKey: string; value: string | null; copy?: boolean }) {
  const [copied, setCopied] = useState(false);
  const doCopy = async () => {
    if (!value) return;
    await writeText(value).catch(() => navigator.clipboard?.writeText(value));
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  return (
    <div className="setting">
      <dt>
        {name} <code>{envKey}</code>
      </dt>
      <dd className={value ? "" : "unset"}>
        <span className="val">{value ?? "Not set"}</span>
        {copy && value && (
          <button className="btn icon ghost sm" title={copied ? "Copied" : `Copy ${name.toLowerCase()}`} onClick={doCopy}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
        )}
      </dd>
    </div>
  );
}

export default function ReverbPane({
  machine,
  project,
  auto,
  server,
  onServer,
}: {
  machine: string;
  project: Project;
  /** The "Start with site" switch for this service, when auto-start knows it. */
  auto?: React.ReactNode;
  server: Worker | null;
  onServer: (w: Worker | null) => void;
}) {
  const path = project.path;
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState<"start" | "stop" | "restart" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [config, setConfig] = useState<ReverbConfig | null>(null);
  const logRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  // The log so far (the server may have been started earlier), then live lines.
  useEffect(() => {
    let live: string[] = [];
    let loaded = false;
    const un = listen<QueueLogLine>("reverb-log", ({ payload }) => {
      if (payload.path !== path) return;
      if (!loaded) live.push(payload.line);
      else setLog((l) => (l.length > 1000 ? [...l.slice(-900), payload.line] : [...l, payload.line]));
    });
    api.reverbLog(path).then((lines) => {
      loaded = true;
      setLog(lines.length ? lines : live);
      live = [];
    });
    return () => {
      un.then((f) => f());
    };
  }, [path]);

  useEffect(() => {
    const el = logRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [log]);

  const load = useCallback(async () => {
    try {
      setConfig(await api.reverbConfig(path));
    } catch (e) {
      setError(errorText(e));
    }
  }, [path]);
  useEffect(() => {
    load();
  }, [load]);
  const [refreshing, refresh] = useRefresh(load);

  const start = async () => {
    setBusy("start");
    setError(null);
    setLog([]);
    try {
      onServer(await api.reverbStart(machine, path));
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
      onServer(await api.reverbStop(path));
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
      await stopAndWait(() => api.reverbStop(path));
      onServer(await api.reverbStart(machine, path));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const running = !!server?.running;
  const port = config?.serverPort ?? 8080;
  const listenAt = `${config?.tls ? "wss" : "ws"}://${machine}.orb.local:${port}`;
  const notReverb = config?.hasEnv && config.broadcastConnection !== "reverb";
  const clientUrl =
    config?.host && `${config.scheme === "https" ? "wss" : "ws"}://${config.host}${config.port ? `:${config.port}` : ""}`;

  return (
    <div className="queues reverb">
      {error && <div className="banner error">{error}</div>}
      {config && !config.hasEnv && (
        <div className="banner">
          {project.name} has no <code>.env</code> file yet. Reverb reads its app ID, key and port from it.
        </div>
      )}
      {notReverb && (
        <div className="banner">
          Broadcasting uses <code>{config.broadcastConnection ?? "nothing"}</code>, so events won't reach Reverb. Set{" "}
          <code>BROADCAST_CONNECTION=reverb</code> in <code>.env</code>.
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
                    ? "Stopping the server…"
                    : since(server!.startedAt) === "just now"
                      ? "Server started just now"
                      : `Server running for ${since(server!.startedAt)}`
                  : server?.exit
                    ? `Server ${server.exit.toLowerCase()}`
                    : "Server isn't running"}
              </span>
            </div>
            <p className="hint">
              <code>php artisan reverb:start --debug</code> in {machine}
              {running && (
                <>
                  , listening on <code>{listenAt}</code>
                </>
              )}
            </p>
          </div>
          <div className="actions">
            {auto}
            {running && (
              <button className={`btn icon ${busy === "restart" ? "spinning" : ""}`} title="Restart server" disabled={!!busy || server!.stopping} onClick={restart}>
                <Restart />
              </button>
            )}
            {running ? (
              <button className="btn" disabled={busy === "stop" || server!.stopping} onClick={stop}>
                <Stop /> {server!.stopping ? "Stopping…" : "Stop server"}
              </button>
            ) : (
              <button className="btn primary" disabled={busy === "start"} onClick={start}>
                <Play /> {busy === "start" ? "Starting…" : "Start server"}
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
              {running ? "Waiting for connections…" : "Start the server to accept WebSocket connections. Connections and messages show here."}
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
                api.reverbForget(path);
                onServer(null);
                setLog([]);
              }}
            >
              Clear log
            </button>
          </div>
        )}
      </div>

      <h3 className="list-title">
        Settings from .env
        <span className="spacer" />
        <button
          className={`btn icon ${refreshing ? "spinning" : ""}`}
          title="Read .env again"
          disabled={refreshing}
          aria-busy={refreshing}
          onClick={refresh}
        >
          <Refresh />
        </button>
      </h3>
      {!config ? (
        <p className="muted">Reading {project.name}/.env…</p>
      ) : (
        <div className="reverb-settings">
          <dl className="group">
            <Setting name="App ID" envKey="REVERB_APP_ID" value={config.appId} copy />
            <Setting name="App key" envKey="REVERB_APP_KEY" value={config.appKey} copy />
            <Setting name="App secret" envKey="REVERB_APP_SECRET" value={config.hasSecret ? "Set (hidden)" : null} />
          </dl>
          <dl className="group">
            <Setting name="Clients connect to" envKey="REVERB_HOST, _PORT, _SCHEME" value={clientUrl || null} copy />
            <Setting
              name="Server listens on"
              envKey="REVERB_SERVER_HOST, _PORT"
              value={`${config.serverHost}:${config.serverPort}${config.tls ? " (TLS)" : ""}`}
            />
            <Setting name="Broadcasting" envKey="BROADCAST_CONNECTION" value={config.broadcastConnection} />
          </dl>
        </div>
      )}
    </div>
  );
}
