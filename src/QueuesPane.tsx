import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, Project, QueueAction, QueueLogLine, QueueState, Worker } from "./api";
import { Play, Restart, Refresh, Stop } from "./icons";
import { useRefresh } from "./useRefresh";
import { stopAndWait } from "./autoServices";

const since = (secs: number) => {
  const d = Math.max(0, Math.floor(Date.now() / 1000 - secs));
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)} min`;
  return `${Math.floor(d / 3600)} h ${Math.floor((d % 3600) / 60)} min`;
};

/** A line of `queue:work` output, coloured by its status word. */
function lineClass(l: string) {
  if (/\bFAIL\b|ERROR|Exception/.test(l)) return "l-fail";
  if (/\bDONE\b/.test(l)) return "l-done";
  if (/\bRUNNING\b/.test(l)) return "l-run";
  return "";
}

export default function QueuesPane({
  machine,
  project,
  auto,
  worker,
  onWorker,
}: {
  machine: string;
  project: Project;
  /** The "Start with site" switch for this service, when auto-start knows it. */
  auto?: React.ReactNode;
  worker: Worker | null;
  onWorker: (w: Worker | null) => void;
}) {
  const path = project.path;
  const [queue, setQueue] = useState("");
  const [tries, setTries] = useState(1);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [state, setState] = useState<QueueState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [confirmFlush, setConfirmFlush] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  // The log so far (the worker may have been started earlier), then live lines.
  useEffect(() => {
    let live: string[] = [];
    let loaded = false;
    const un = listen<QueueLogLine>("queue-log", ({ payload }) => {
      if (payload.path !== path) return;
      if (!loaded) live.push(payload.line);
      else setLog((l) => (l.length > 1000 ? [...l.slice(-900), payload.line] : [...l, payload.line]));
    });
    api.queueLog(path).then((lines) => {
      loaded = true;
      setLog(lines.length ? lines : live);
      live = [];
    });
    return () => {
      un.then((f) => f());
    };
  }, [path]);

  useEffect(() => {
    if (worker?.queue) setQueue(worker.queue);
  }, [worker?.queue]);

  useEffect(() => {
    const el = logRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [log]);

  const load = useCallback(async () => {
    try {
      setState(await api.queueState(machine, path));
      setStateError(null);
    } catch (e) {
      setStateError(errorText(e));
    }
  }, [machine, path]);
  useEffect(() => {
    load();
  }, [load]);
  const [refreshing, refresh] = useRefresh(load);

  // While a worker runs, jobs move: keep the numbers fresh.
  useEffect(() => {
    if (!worker?.running) return;
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [worker?.running, load]);

  const start = async () => {
    setBusy("start");
    setError(null);
    setLog([]);
    try {
      onWorker(await api.queueStart(machine, path, queue.trim() || null, tries));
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
      onWorker(await api.queueStop(path));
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
      await stopAndWait(() => api.queueStop(path));
      setLog([]);
      onWorker(await api.queueStart(machine, path, worker?.queue ?? (queue.trim() || null), tries));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const act = async (action: QueueAction, id: string | null = null) => {
    setBusy(id ? `${action}:${id}` : action);
    setError(null);
    setNotice(null);
    try {
      const out = await api.queueAction(machine, path, action, id);
      setNotice(out.split("\n").filter(Boolean).pop() ?? "Done");
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
      setConfirmFlush(false);
    }
  };

  const running = !!worker?.running;
  const failed = state?.failed ?? [];

  return (
    <div className="queues">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner">{notice}</div>}

      <div className={`worker ${running ? "is-running" : ""}`}>
        {running && <div className="progress" />}
        <div className="worker-head">
          <div>
            <div className="worker-title">
              <span className={`state ${running ? "on" : ""}`}>
                <span className="dot" />
                {running
                  ? worker!.stopping
                    ? "Stopping after the current job…"
                    : since(worker!.startedAt) === "just now"
                      ? "Worker started just now"
                      : `Worker running for ${since(worker!.startedAt)}`
                  : worker?.exit
                    ? `Worker ${worker.exit.toLowerCase()}`
                    : "No worker running"}
              </span>
            </div>
            <p className="hint">
              <code>
                php artisan queue:work{(running ? worker!.queue : queue.trim()) ? ` --queue=${running ? worker!.queue : queue.trim()}` : ""} --tries={tries}
              </code>{" "}
              in {machine}
            </p>
          </div>
          <div className="actions">
            {auto}
            {running && (
              <button className={`btn icon ${busy === "restart" ? "spinning" : ""}`} title="Restart worker" disabled={!!busy || worker!.stopping} onClick={restart}>
                <Restart />
              </button>
            )}
            {!running && (
              <>
                <label className="inline">
                  Queue
                  <input
                    placeholder="default"
                    value={queue}
                    onChange={(e) => setQueue(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && start()}
                  />
                </label>
                <label className="inline">
                  Tries
                  <input
                    className="num"
                    type="number"
                    min={1}
                    max={25}
                    value={tries}
                    onChange={(e) => setTries(Math.min(25, Math.max(1, Number(e.target.value) || 1)))}
                  />
                </label>
              </>
            )}
            {running ? (
              <button className="btn" disabled={busy === "stop" || worker!.stopping} onClick={stop}>
                <Stop /> {worker!.stopping ? "Stopping…" : "Stop worker"}
              </button>
            ) : (
              <button className="btn primary" disabled={busy === "start"} onClick={start}>
                <Play /> {busy === "start" ? "Starting…" : "Start worker"}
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
            <span className="l-dim">{running ? "Waiting for jobs…" : "Start a worker to process jobs. Its output shows here."}</span>
          ) : (
            log.map((l, i) => (
              <div key={i} className={lineClass(l)}>
                {l}
              </div>
            ))
          )}
        </pre>
        {!running && worker && (
          <div className="worker-foot">
            <button
              className="btn ghost"
              onClick={() => {
                api.queueForget(path);
                onWorker(null);
                setLog([]);
              }}
            >
              Clear log
            </button>
          </div>
        )}
      </div>

      <div className="stats">
        <div className="stat">
          <dt>Connection</dt>
          <dd>{state?.connection ?? "—"}</dd>
        </div>
        <div className="stat">
          <dt>Pending{queue.trim() ? "" : " (default queue)"}</dt>
          <dd>{state?.pending ?? "—"}</dd>
        </div>
        <div className={`stat ${failed.length ? "bad" : ""}`}>
          <dt>Failed</dt>
          <dd>{state ? failed.length : "—"}</dd>
        </div>
        <button
          className={`btn icon ${refreshing ? "spinning" : ""}`}
          title="Refresh"
          disabled={refreshing}
          aria-busy={refreshing}
          onClick={refresh}
        >
          <Refresh />
        </button>
      </div>

      {stateError && <div className="banner error">{stateError}</div>}
      {state?.error && <div className="banner error">Couldn't boot {project.name}: {state.error}</div>}
      {state?.failedError && <div className="banner">Failed jobs aren't available: {state.failedError}</div>}

      <h3 className="list-title">
        Failed jobs <span className="count">{failed.length}</span>
        <span className="spacer" />
        {failed.length > 0 && (
          <span className="actions">
            <button className="btn" disabled={!!busy} onClick={() => act("retry-all")}>
              {busy === "retry-all" ? "Retrying…" : "Retry all"}
            </button>
            {confirmFlush ? (
              <>
                <button className="btn ghost" onClick={() => setConfirmFlush(false)}>
                  Cancel
                </button>
                <button className="btn danger" disabled={!!busy} onClick={() => act("flush")}>
                  {busy === "flush" ? "Deleting…" : `Delete ${failed.length} failed`}
                </button>
              </>
            ) : (
              <button className="btn del" disabled={!!busy} onClick={() => setConfirmFlush(true)}>
                Delete all
              </button>
            )}
          </span>
        )}
      </h3>
      {!state && !stateError ? (
        <p className="muted">Reading the queue from {project.name}…</p>
      ) : failed.length === 0 ? (
        <div className="empty slim">
          <p className="muted">No failed jobs.</p>
        </div>
      ) : (
        <div className="list">
          {failed.map((j) => (
            <div key={j.id} className="row failed-job">
              <div className="row-main">
                <div className="row-title">
                  <span className="job-name">{j.job ?? "Unknown job"}</span>
                  {j.queue && <span className="ver">{j.queue}</span>}
                </div>
                {j.error && (
                  <div className="job-error" title={j.error}>
                    {j.error}
                  </div>
                )}
                <div className="row-sub">
                  Failed {j.failedAt} <code className="job-id">{j.id}</code>
                </div>
              </div>
              <div className="row-actions">
                <button className="btn ghost" disabled={!!busy} onClick={() => act("retry", j.id)}>
                  {busy === `retry:${j.id}` ? "Retrying…" : "Retry"}
                </button>
                <button className="btn ghost del" disabled={!!busy} onClick={() => act("forget", j.id)}>
                  {busy === `forget:${j.id}` ? "Deleting…" : "Delete"}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
