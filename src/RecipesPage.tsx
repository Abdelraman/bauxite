import { useCallback, useEffect, useState } from "react";
import { errorText } from "./api";
import { ChevronRight } from "./icons";
import RecipeRunView from "./RecipeRun";
import RecipeSetup from "./RecipeSetup";
import { Recipe, recipeApi, RecipeCategory, RecipeRun, useRecipeRuns } from "./recipeApi";
import { ago, Draft, duration, numbers, supports } from "./recipeForm";
import { remoteApi, ServerUse } from "./remoteApi";
import "./recipes.css";

const GROUPS: { id: RecipeCategory; title: string }[] = [
  { id: "setup", title: "Set up a server" },
  { id: "deploy", title: "Deploy an app" },
  { id: "maintain", title: "Keep it up to date" },
  { id: "delete", title: "Delete an app" },
];

/** What a row says next to the name; the full description is on the recipe itself. */
const SHORT: Record<string, string> = {
  lemp: "PHP-FPM, Nginx and MariaDB tuned to the server, with optional swap, Redis, Composer and HTTPS",
  laravel: "Its own user, database and .env, then Nginx, HTTPS, queues, Reverb, Octane and the scheduler",
  "db-import": "A .sql, .gz, .zip, .xz or .zst dump from this Mac into a database on the server",
  "php-update": "Every installed PHP version to its newest patch, then restarts what runs on it",
  "laravel-delete": "Its files, database, Nginx site, certificates, workers, cron and user, with a backup first",
};

type View =
  | { at: "list" }
  | { at: "setup"; recipe: Recipe; resume?: { run: RecipeRun; from: number } }
  | { at: "run"; id: string };

/** Recipes: pick one, fill in its settings for a server, and follow it as it runs. */
export default function RecipesPage({
  hidden,
  fontSize,
  lineHeight,
  request,
}: {
  hidden: boolean;
  fontSize: number;
  lineHeight: number;
  /** A server's "Run recipe": pick that server. `n` tells repeated requests apart. */
  request: { serverId: string; n: number } | null;
}) {
  const [recipes, setRecipes] = useState<Recipe[] | null>(null);
  const [servers, setServers] = useState<ServerUse[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ at: "list" });
  const [serverId, setServerId] = useState<string | null>(null);
  // Kept while its run is on screen, so a retry has the secrets that are never saved.
  const [draft, setDraft] = useState<Draft | null>(null);
  const runs = useRecipeRuns();

  const loadServers = useCallback(() => {
    remoteApi.allServers().then(setServers).catch((e) => setError(errorText(e)));
  }, []);
  useEffect(() => {
    recipeApi.list().then(setRecipes).catch((e) => setError(errorText(e)));
  }, []);
  // Servers change on other pages, and a finished run can add one.
  const finished = runs.filter((r) => r.state !== "running").length;
  useEffect(() => {
    if (!hidden) loadServers();
  }, [hidden, finished, loadServers]);

  useEffect(() => {
    if (!request) return;
    setServerId(request.serverId);
    setView({ at: "list" });
  }, [request]);

  const server = servers.find((s) => s.id === serverId) ?? null;
  const running = runs.filter((r) => r.state === "running");
  const past = runs.filter((r) => r.state !== "running" && (!server || r.serverId === server.id)).slice(0, 8);

  if (view.at === "run") {
    return (
      <section className="rcp-page rcp-fixed" hidden={hidden}>
        <RecipeRunView
          key={view.id}
          id={view.id}
          active={!hidden}
          servers={servers}
          fontSize={fontSize}
          lineHeight={lineHeight}
          onBack={() => setView({ at: "list" })}
          onSetup={(run, from) => {
            const recipe = recipes?.find((r) => r.id === run.recipeId);
            if (!recipe) return;
            setServerId(run.serverId);
            setView({ at: "setup", recipe, resume: from === null ? undefined : { run, from } });
          }}
        />
      </section>
    );
  }

  if (view.at === "setup") {
    return (
      <section className="rcp-page" hidden={hidden}>
        <RecipeSetup
          key={view.recipe.id}
          recipe={view.recipe}
          servers={servers}
          serverId={serverId}
          onServer={setServerId}
          draft={draft}
          onDraft={setDraft}
          resume={view.resume ?? null}
          onBack={() => setView(view.resume ? { at: "run", id: view.resume.run.id } : { at: "list" })}
          onStarted={(id) => setView({ at: "run", id })}
        />
      </section>
    );
  }

  return (
    <section className="rcp-page" hidden={hidden}>
      <header className="page-head">
        <div>
          <h1>Recipes</h1>
          <p className="lead">Set up a server, put an app on it, keep it up to date, or delete an app. You see every step before it runs.</p>
        </div>
      </header>
      {error && <div className="banner error">{error}</div>}
      {server && (
        <div className={`rcp-for env-${server.color}`}>
          <span className="env-dot" />
          <span>
            Pick a recipe for <strong>{server.label}</strong>
          </span>
          <button type="button" className="linkish" onClick={() => setServerId(null)}>
            Any server
          </button>
        </div>
      )}

      {running.length > 0 && (
        <div className="rcp-group">
          <h2>Running now</h2>
          {running.map((r) => (
            <RunRow key={r.id} run={r} onOpen={() => setView({ at: "run", id: r.id })} />
          ))}
        </div>
      )}

      {GROUPS.map((g) => {
        const mine = recipes?.filter((r) => r.category === g.id) ?? [];
        if (mine.length === 0) return null;
        return (
          <div className="rcp-group" key={g.id}>
            <h2>{g.title}</h2>
            {mine.map((r) => {
              const no = server && supports(r, server.os) === false;
              return (
                <button key={r.id} type="button" className="rcp-row" onClick={() => setView({ at: "setup", recipe: r })}>
                  <span className="rcp-row-main">
                    <strong>{r.name}</strong>
                    <span className="muted">{SHORT[r.id] ?? r.description}</span>
                  </span>
                  <span className={`rcp-row-side ${no ? "bad" : ""}`}>{no ? "Needs Ubuntu or Debian" : `${r.steps.length} steps`}</span>
                  <ChevronRight size={16} />
                </button>
              );
            })}
          </div>
        );
      })}

      {past.length > 0 && (
        <div className="rcp-group">
          <h2>{server ? `Recent runs on ${server.label}` : "Recent runs"}</h2>
          {past.map((r) => (
            <RunRow key={r.id} run={r} onOpen={() => setView({ at: "run", id: r.id })} />
          ))}
        </div>
      )}
    </section>
  );
}

const STATE_TEXT: Record<RecipeRun["state"], string> = {
  pending: "Waiting",
  running: "Running",
  ok: "Finished",
  failed: "Failed",
  stopped: "Stopped",
  skipped: "Skipped",
};

function RunRow({ run, onOpen }: { run: RecipeRun; onOpen: () => void }) {
  const i = run.steps.findIndex((s) => s.state === "running" || s.state === "failed" || s.state === "stopped");
  const at = run.steps[i];
  const nums = numbers(run.steps.map((s) => s.state === "skipped"));
  return (
    <button type="button" className="rcp-row slim" onClick={onOpen}>
      <span className={`rcp-state ${run.state}`} aria-hidden>
        {run.state === "running" && <span className="spinner" />}
      </span>
      <span className="rcp-row-main">
        <strong>{run.recipeName}</strong>
        <span className="muted">
          {run.serverLabel}
          {at ? `, step ${nums[i]} of ${nums.filter((n) => n !== null).length}: ${at.title}` : ""}
        </span>
      </span>
      <span className={`rcp-row-side ${run.state === "failed" ? "bad" : ""}`}>
        {STATE_TEXT[run.state]}
        {run.state === "ok" && run.endedAt ? ` in ${duration(run.endedAt - run.startedAt)}` : ""}
        {run.state !== "running" && <small>{ago(run.startedAt)}</small>}
      </span>
      <ChevronRight size={16} />
    </button>
  );
}
