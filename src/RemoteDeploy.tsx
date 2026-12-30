import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { errorText } from "./api";
import { Check, Pencil, Restart, Rocket, Stop } from "./icons";
import { DeployEvent, remoteApi, RemoteServer, risky, StepState, unknownHostKey } from "./remoteApi";
import RemoteGitAccess from "./RemoteGitAccess";
import { useRemoteLook } from "./remoteTheme";
import { Copied } from "./copySelect";
import { useLogTerm } from "./useLogTerm";
import DialogClose from "./DialogClose";

type Props = {
  /** The project (its path), or { path: "" } on the Servers page. */
  project: { path: string };
  server: RemoteServer;
  active: boolean;
  fontSize: number;
  lineHeight: number;
  onEdit: () => void;
  onHostKey: (fingerprint: string, algorithm: string, retry: () => void) => void;
  /** Set by a server row's Deploy: start at once (already confirmed there). `n` tells repeated requests apart. */
  autoStart?: { from: number; n: number } | null;
  onAutoStarted?: () => void;
};

/** Runs the server's deploy steps in order, stopping at the first failure; retry picks up from there. */
export default function RemoteDeploy(props: Props) {
  if (props.server.deploySteps.length === 0) {
    return (
      <div className="empty">
        <Rocket size={28} />
        <h2>No deploy steps yet</h2>
        <p className="muted">Add the commands that put a new version live, like git pull and php artisan migrate --force.</p>
        <button className="btn primary" onClick={props.onEdit}>
          <Pencil size={14} /> Add deploy steps
        </button>
      </div>
    );
  }
  return <DeployRunner {...props} />;
}

function DeployRunner({
  project,
  server,
  active,
  fontSize,
  lineHeight,
  onEdit,
  onHostKey,
  autoStart,
  onAutoStarted,
}: Props) {
  const steps = server.deploySteps;
  const [states, setStates] = useState<(StepState | null)[]>([]);
  const [codes, setCodes] = useState<(number | null)[]>([]);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Extract<DeployEvent, { kind: "done" }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<number | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const { theme, slab } = useRemoteLook(server);
  const log = useLogTerm({ active, fontSize, lineHeight, nowrap: true, theme });

  // Resolves once the output listener is in place, so an auto-started deploy loses none of it.
  const listening = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    const un = listen<DeployEvent>("remote-deploy", ({ payload: e }) => {
      if (e.serverId !== server.id || e.project !== server.project) return;
      if (e.kind === "output") log.write(e.data);
      else if (e.kind === "step") {
        setStates((s) => Object.assign([...s], { [e.index]: e.state }));
        setCodes((c) => Object.assign([...c], { [e.index]: e.code }));
      } else {
        setRunning(false);
        setResult(e);
      }
    });
    listening.current = un;
    return () => {
      un.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id]);

  useEffect(() => {
    if (!running || startedAt === null) return;
    const t = setInterval(() => setElapsed(Date.now() - startedAt), 500);
    return () => clearInterval(t);
  }, [running, startedAt]);

  const start = async (from: number) => {
    setConfirm(null);
    setError(null);
    setResult(null);
    if (from === 0) {
      log.clear();
      setStates([]);
      setCodes([]);
    } else {
      setStates((s) => s.map((x, i) => (i >= from ? null : x)));
    }
    log.write(`\x1b[2m${new Date().toLocaleTimeString()}  Deploying to ${server.label} (${server.user}@${server.host})${from ? `, from step ${from + 1}` : ""}\x1b[0m\r\n`);
    setRunning(true);
    setStartedAt(Date.now());
    setElapsed(0);
    try {
      await remoteApi.deploy(project.path, server.id, from);
    } catch (e) {
      setRunning(false);
      const msg = errorText(e);
      const hk = unknownHostKey(msg);
      if (hk) onHostKey(hk.fingerprint, hk.algorithm, () => start(from));
      else setError(msg);
    }
  };

  // The request already handled, so effects running twice (StrictMode, re-renders) never deploy twice.
  const handled = useRef<number | null>(null);
  useEffect(() => {
    if (!autoStart || handled.current === autoStart.n) return;
    handled.current = autoStart.n;
    onAutoStarted?.();
    if (!running) listening.current.then(() => start(autoStart.from));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart?.n]);

  const ask = (from: number) => (risky(server) ? setConfirm(from) : start(from));
  const failedAt = result && !result.ok ? result.failedAt : null;
  const secs = Math.round(elapsed / 1000);

  return (
    <div className={`deploy env-${server.color}`}>
      <aside className="deploy-side">
        <div className="deploy-actions">
          {running ? (
            <button className="btn" onClick={() => remoteApi.deployStop(project.path, server.id)}>
              <Stop size={14} /> Stop
            </button>
          ) : (
            <button className="btn primary" onClick={() => ask(0)}>
              <Rocket size={15} /> Deploy to {server.label}
            </button>
          )}
          <button className="btn icon ghost" title="Edit deploy steps" onClick={onEdit} disabled={running}>
            <Pencil size={14} />
          </button>
        </div>

        <ol className="steps">
          {steps.map((cmd, i) => {
            const st = states[i] ?? null;
            return (
              <li key={i} className={`step ${st ?? "pending"}`}>
                <span className="step-mark" aria-label={st ?? "pending"}>
                  {st === "running" ? <span className="spinner" /> : st === "ok" ? <Check size={12} /> : st === "failed" ? "!" : i + 1}
                </span>
                <code className="step-cmd" title={cmd}>{cmd}</code>
                {st === "failed" && codes[i] != null && <span className="step-code">exit {codes[i]}</span>}
              </li>
            );
          })}
        </ol>

        <div className="deploy-status" aria-live="polite">
          {running && <span className="muted">Running for {secs}s</span>}
          {result?.ok && (
            <span className="deploy-ok">
              <Check size={14} /> Deployed in {secs}s
            </span>
          )}
          {result?.stopped && <span className="muted">Stopped at step {(failedAt ?? 0) + 1}</span>}
          {result && !result.ok && !result.stopped && failedAt !== null && <span className="deploy-bad">Step {failedAt + 1} failed</span>}
          {failedAt !== null && !running && (
            <button className="btn" onClick={() => ask(failedAt)}>
              <Restart size={14} /> Retry from step {failedAt + 1}
            </button>
          )}
        </div>
        {error && <div className="banner error">{error}</div>}
        {steps.some((c) => /\bgit\b/.test(c)) && <RemoteGitAccess project={project} server={server} onHostKey={onHostKey} />}
      </aside>

      <div className={`console log-console ${slab.className}`} style={slab.style}>
        <div className="console-head">
          <span className="console-state">
            <span className={`console-dot ${running ? "live" : ""}`} />
            {running ? <>Deploying to {server.host}…</> : result ? <>Last deploy output</> : <>Output appears here when you deploy</>}
          </span>
          <span className="spacer" />
          <Copied show={log.copied} />
          <span className="console-env">{server.label}</span>
        </div>
        <div className="term" ref={log.host} />
      </div>

      {confirm !== null && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setConfirm(null)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dep-title">
            <DialogClose onClose={() => setConfirm(null)} />
            <div className={`dialog-icon env-${server.color}`}>
              <Rocket size={20} />
            </div>
            <h2 id="dep-title">Deploy to {server.label}?</h2>
            <p className="muted">
              Runs {confirm === 0 ? `all ${steps.length} steps` : `steps ${confirm + 1}–${steps.length}`} on{" "}
              <strong>{server.host}</strong> in {server.remotePath}.
            </p>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setConfirm(null)}>
                Cancel
              </button>
              <button className="btn primary" autoFocus onClick={() => start(confirm)}>
                Deploy
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
