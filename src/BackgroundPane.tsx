import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, AutoKind, AutoService, errorText, Project, QueueLogLine } from "./api";
import { AUTO_META, isFailed, LOG_EVENTS, lineClass, since, stopAndWait } from "./autoServices";
import { Play, Restart, Stop } from "./icons";

const ABOUT: Partial<Record<AutoKind, string>> = {
  horizon: "Horizon runs and balances the queue workers itself, so it takes the place of a plain queue:work worker.",
  scheduler: "Runs the tasks in routes/console.php (or the console kernel) when they're due, like a cron entry would.",
  pulse: "Moves the entries Pulse buffers in Redis into the database, so the Pulse dashboard has data.",
};

/** A tab for a background process that has nothing else to show: Horizon, the scheduler or Pulse. */
export default function BackgroundPane({
  machine,
  project,
  svc,
  auto,
  onChanged,
  active,
}: {
  machine: string;
  project: Project;
  svc: AutoService;
  /** The "Start with site" switch. */
  auto?: React.ReactNode;
  /** Read the service list again after starting or stopping. */
  onChanged: () => void;
  active: boolean;
}) {
  const path = project.path;
  const meta = AUTO_META[svc.kind];
  const w = svc.worker;
  const running = !!w?.running;
  const failed = isFailed(w);
  const [busy, setBusy] = useState<"start" | "stop" | "restart" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [, tick] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  // The log so far (a site visit may have started it), then live lines.
  useEffect(() => {
    let live: string[] = [];
    let loaded = false;
    const uns = LOG_EVENTS.map((ev) =>
      listen<QueueLogLine>(ev, ({ payload }) => {
        if (payload.path !== svc.key) return;
        if (!loaded) live.push(payload.line);
        else setLog((l) => (l.length > 1000 ? [...l.slice(-900), payload.line] : [...l, payload.line]));
      }),
    );
    api.autostartLog(path, svc.kind).then((lines) => {
      loaded = true;
      setLog(lines.length ? lines : live);
      live = [];
    });
    return () => uns.forEach((u) => u.then((f) => f()));
  }, [path, svc.key, svc.kind]);

  useEffect(() => {
    if (!active || !running) return;
    const t = setInterval(() => tick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, [active, running]);

  useEffect(() => {
    const el = logRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [log]);

  const act = async (what: "start" | "stop" | "restart") => {
    setBusy(what);
    setError(null);
    try {
      if (what !== "start") await stopAndWait(() => api.autostartStop(path, svc.kind));
      if (what !== "stop") {
        setLog([]);
        stick.current = true;
        await api.autostartStart(machine, path, svc.kind);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
      onChanged();
    }
  };

  return (
    <div className="queues reverb vite">
      {error && <div className="banner error">{error}</div>}

      <div className={`worker ${running ? "is-running" : ""}`}>
        {running && <div className="progress" />}
        <div className="worker-head">
          <div>
            <div className="worker-title">
              <span className={`state ${running ? "on" : ""} ${failed ? "bad" : ""}`}>
                <span className="dot" />
                {busy === "restart"
                  ? `Restarting ${meta.name}…`
                  : running
                    ? w!.stopping
                      ? `Stopping ${meta.name}…`
                      : since(w!.startedAt) === "just now"
                        ? `${meta.name} started just now`
                        : `${meta.name} running for ${since(w!.startedAt)}`
                    : w?.exit
                      ? `${meta.name} ${w.exit.toLowerCase()}`
                      : `${meta.name} isn't running`}
              </span>
              {running && w!.auto && (
                <span className="vite-auto" title="Started when the site was opened; stops when it goes idle">
                  auto
                </span>
              )}
            </div>
            <p className="hint">
              <code>{svc.command}</code> in {machine}
            </p>
          </div>
          <div className="actions">
            {auto}
            {running && (
              <button className="btn icon" title={`Restart ${meta.name}`} disabled={!!busy || w!.stopping} onClick={() => act("restart")}>
                <Restart />
              </button>
            )}
            {running ? (
              <button className="btn" disabled={!!busy || w!.stopping} onClick={() => act("stop")}>
                <Stop /> {w!.stopping || busy === "stop" ? "Stopping…" : "Stop"}
              </button>
            ) : (
              <button className="btn primary" disabled={!!busy} onClick={() => act("start")}>
                <Play /> {busy ? "Starting…" : `Start ${meta.name}`}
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
              {running ? "Waiting for output…" : `Start ${meta.name} to see its output here. Opening the site starts it too, when auto-start is on.`}
            </span>
          ) : (
            log.map((l, i) => (
              <div key={i} className={lineClass(l)}>
                {l}
              </div>
            ))
          )}
        </pre>
        {!running && w && (
          <div className="worker-foot">
            <button
              className="btn ghost"
              onClick={async () => {
                await api.autostartForget(path, svc.kind);
                setLog([]);
                onChanged();
              }}
            >
              Clear log
            </button>
          </div>
        )}
      </div>

      <p className="hint footnote">
        {ABOUT[svc.kind]} Bauxite found it from <code>{svc.reason}</code>.
      </p>
    </div>
  );
}
