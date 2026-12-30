import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, Project } from "./api";
import { Check, ChevronDown, ChevronLeft, Folder, Minus, Pencil, Restart, Stop } from "./icons";
import { recipeApi, RecipeEvent, RecipeRun } from "./recipeApi";
import { duration, numbers } from "./recipeForm";
import { formatBytes, newServer, ServerUse } from "./remoteApi";
import { useRemoteLook } from "./remoteTheme";
import { Copied } from "./copySelect";
import { useLogTerm } from "./useLogTerm";

type Props = {
  id: string;
  active: boolean;
  servers: ServerUse[];
  fontSize: number;
  lineHeight: number;
  onBack: () => void;
  /** Opens the settings: to retry from a step, or (null) to run it all again. */
  onSetup: (run: RecipeRun, from: number | null) => void;
};

/** One run: the plan turned into a timeline, beside the server's output. */
export default function RecipeRunView({ id, active, servers, fontSize, lineHeight, onBack, onSetup }: Props) {
  const [run, setRun] = useState<RecipeRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [now, setNow] = useState(Date.now());
  // When the running step was first seen here: its own clock.
  const stepSeen = useRef<{ i: number; at: number } | null>(null);
  const server = servers.find((s) => s.id === run?.serverId);
  const { theme, slab } = useRemoteLook(server ?? { ...newServer(), color: "gray", label: run?.serverLabel ?? "" });
  const log = useLogTerm({ active, fontSize, lineHeight, nowrap: true, theme });

  useEffect(() => {
    let live = true;
    // Events that arrive before the snapshot wait for it, then those it already has are dropped.
    let seq = -1;
    let early: RecipeEvent[] = [];
    const take = (e: RecipeEvent) => {
      if (e.seq <= seq) return;
      seq = e.seq;
      if (e.kind === "output") log.write(e.data);
      else setRun(e.run);
    };
    const un = listen<RecipeEvent>("recipe-run", ({ payload: e }) => {
      if (e.runId !== id || !live) return;
      if (seq < 0) early.push(e);
      else take(e);
    });
    un.then(() => recipeApi.run(id))
      .then((s) => {
        if (!live) return;
        log.write(s.log);
        setRun(s.run);
        seq = s.seq;
        early.forEach(take);
        early = [];
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
      un.then((f) => f());
      log.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const running = run?.state === "running";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  const at = run ? run.steps.findIndex((s) => s.state === "running") : -1;
  if (at >= 0 && stepSeen.current?.i !== at) stepSeen.current = { i: at, at: Date.now() };

  const nums = numbers(run?.steps.map((s) => s.state === "skipped") ?? []);
  const total = nums.filter((n) => n !== null).length;
  const done = run?.steps.filter((s) => s.state === "ok").length ?? 0;
  // The first step that didn't finish: where a retry starts.
  const from = run ? run.steps.findIndex((s) => s.state !== "ok" && s.state !== "skipped") : -1;
  const took = run ? duration((run.endedAt ?? now) - run.startedAt) : "";

  const title = !run
    ? "Loading…"
    : {
        pending: "Starting",
        running: `Running on ${run.serverLabel}`,
        ok: `Finished on ${run.serverLabel}`,
        failed: `Failed on ${run.serverLabel}`,
        stopped: `Stopped on ${run.serverLabel}`,
        skipped: "",
      }[run.state];

  return (
    <>
      <button type="button" className="back" onClick={onBack}>
        <ChevronLeft size={16} /> Recipes
      </button>
      <header className="rcp-run-head">
        <div>
          <h1>{title}</h1>
          <p className="muted" aria-live="polite">
            {run && (
              <>
                {run.recipeName}
                {running ? `, ${took} so far. You can leave this page, it carries on.` : `, ${took}`}
              </>
            )}
          </p>
        </div>
        <div className="actions">
          {running && (
            <button
              type="button"
              className="btn"
              disabled={stopping}
              onClick={() => {
                setStopping(true);
                recipeApi.stop(run.serverId).catch((e) => {
                  setError(errorText(e));
                  setStopping(false);
                });
              }}
            >
              <Stop size={14} /> {stopping ? "Stopping…" : "Stop"}
            </button>
          )}
          {run && !running && server && (
            <button type="button" className="btn" onClick={() => onSetup(run, null)}>
              <Pencil size={14} /> {run.state !== "ok" ? "Start over" : run.recipeId === "laravel-delete" ? "Delete another" : "Run again"}
            </button>
          )}
          {run && !running && run.state !== "ok" && from >= 0 && server && (
            <button type="button" className="btn primary" onClick={() => onSetup(run, from)}>
              <Restart size={14} /> Retry from step {nums[from]}
            </button>
          )}
        </div>
      </header>
      <div className={`rcp-bar ${run?.state ?? ""}`} role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
        <span style={{ transform: `scaleX(${total ? done / total : 0})` }} />
      </div>
      {error && <div className="banner error">{error}</div>}
      {run?.message && <div className="banner error">{run.message}</div>}
      {run?.notes.map((n) => (
        <div key={n} className="banner">
          {n}
        </div>
      ))}
      {run?.state === "ok" && run.link && run.savedServer && <LinkApp run={run} servers={servers} />}

      <div className="rcp-live">
        <ol className="steps rcp-steps">
          {run?.upload && (
            <li className="rcp-upload">
              Uploading {run.upload.name}
              <span className="transfer-bar">
                <span style={{ width: `${run.upload.total ? (run.upload.sent / run.upload.total) * 100 : 0}%` }} />
              </span>
              <small className="muted">
                {formatBytes(run.upload.sent)} of {formatBytes(run.upload.total)}
              </small>
            </li>
          )}
          {run?.steps.map((s, i) => (
            <li key={i} className={`step ${s.state === "skipped" ? "off" : s.state}`} aria-current={s.state === "running" ? "step" : undefined}>
              <span className="step-mark" title={s.state}>
                {s.state === "running" ? <span className="spinner" /> : s.state === "ok" ? <Check size={12} /> : s.state === "failed" ? "!" : s.state === "skipped" ? <Minus size={11} /> : nums[i]}
              </span>
              <span className="rcp-step-title">{s.title}</span>
              <time>
                {s.state === "running" && stepSeen.current
                  ? duration(Math.max(0, now - stepSeen.current.at))
                  : s.state === "skipped"
                    ? "Skipped"
                    : s.duration !== null
                      ? duration(s.duration)
                      : ""}
              </time>
            </li>
          ))}
        </ol>
        <div className={`console log-console ${slab.className}`} style={slab.style}>
          <div className="console-head">
            <span className="console-state">
              <span className={`console-dot ${running ? "live" : ""}`} />
              {at >= 0 ? (
                <b>
                  Step {nums[at]} of {total}
                </b>
              ) : running ? (
                "Preparing…"
              ) : (
                "Output"
              )}
            </span>
            <span className="spacer" />
            <Copied show={log.copied} />
            <span className="console-env">{run?.serverLabel}</span>
          </div>
          <div className="term" ref={log.host} />
        </div>
      </div>
    </>
  );
}

const folder = (p: string) => p.split("/").filter(Boolean).pop() ?? p;

/** Ties the app the run deployed to its project here, so Deploy, Logs and Files work on it. */
function LinkApp({ run, servers }: { run: RecipeRun; servers: ServerUse[] }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [path, setPath] = useState("");
  const [guessed, setGuessed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [linked, setLinked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const app = servers.find((s) => s.id === run.savedServer);

  useEffect(() => {
    api.projects().then(setProjects).catch(() => {});
    recipeApi
      .suggestProject(run.id)
      .then((p) => {
        if (!p) return;
        setPath((now) => now || p);
        setGuessed(true);
      })
      .catch(() => {});
  }, [run.id]);

  const there = linked ?? app?.projects[0] ?? null;
  if (there) {
    return (
      <div className="rcp-link done">
        <Check size={18} />
        <div>
          <strong>
            {folder(there)} is linked to {app?.label ?? "its server"}
          </strong>
          <p className="muted">
            Deploy it from the project's Remote tab. If the repository is private, set up Git access there first: the token you gave isn't kept on the server.
          </p>
        </div>
      </div>
    );
  }
  // the server was deleted since
  if (servers.length > 0 && !app) return null;
  return (
    <div className="rcp-link">
      <Folder size={18} />
      <div>
        <strong>Link it to a project</strong>
        <p className="muted">
          {guessed ? `${folder(path)} has the same repository. ` : ""}Linking fills in the folder, deploy steps and log for you.
        </p>
        {error && <p className="bad">{error}</p>}
      </div>
      <span className="rcp-select">
        <select aria-label="Project" value={path} onChange={(e) => setPath(e.target.value)}>
          <option value="">Choose a project…</option>
          {projects.map((p) => (
            <option key={p.path} value={p.path}>
              {p.name}
            </option>
          ))}
        </select>
        <ChevronDown size={14} />
      </span>
      <button
        type="button"
        className="btn primary"
        disabled={!path || busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await recipeApi.linkProject(run.id, path);
            setLinked(path);
          } catch (e) {
            setError(errorText(e));
          }
          setBusy(false);
        }}
      >
        {busy ? "Linking…" : "Link project"}
      </button>
    </div>
  );
}
