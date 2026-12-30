import { useEffect, useRef, useState } from "react";
import { errorText } from "./api";
import { Restart } from "./icons";
import { Recipe, recipeApi, RecipeValues, ServerApp, sudoAsk } from "./recipeApi";
import { asText } from "./recipeForm";
import { formatBytes, remoteApi, ServerUse, unknownHostKey } from "./remoteApi";

type Look =
  | { at: "looking" }
  | { at: "ready"; apps: ServerApp[] }
  | { at: "sudo"; why: string }
  | { at: "hostkey"; fingerprint: string }
  | { at: "failed"; why: string };

const nameOf = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
const RUNTIMES: Record<string, string> = { "php-fpm": "PHP-FPM", "octane-swoole": "Octane on Swoole", "octane-frankenphp": "Octane on FrankenPHP" };

const NONE: RecipeValues = { app_dir: "", domains: "", certs: "", db_name: "", db_user: "", app_user: "" };
const valuesOf = (a: ServerApp): RecipeValues => ({
  app_dir: a.path,
  domains: a.domains.join(" "),
  certs: a.certs.join(" "),
  db_name: a.dbName,
  db_user: a.dbUser,
  app_user: a.userStays ? "" : a.user,
});

/** The apps found on the server: pick the one to delete, and see what goes with it. */
export default function AppPicker({
  recipe,
  server,
  values,
  fixed,
  bad,
  onPick,
}: {
  recipe: Recipe;
  server: ServerUse | null;
  values: RecipeValues;
  /** Retrying a run: its app can't be changed, and may be half gone. */
  fixed: boolean;
  bad: boolean;
  onPick: (v: RecipeValues) => void;
}) {
  const [look, setLook] = useState<Look>({ at: "looking" });
  const [sudo, setSudo] = useState("");
  const path = asText(values.app_dir);
  const latest = useRef({ path, onPick });
  latest.current = { path, onPick };
  const serverId = server?.id;

  // An earlier look must not answer for this one.
  const turn = useRef(0);
  const find = (id: string, password?: string) => {
    const mine = ++turn.current;
    setLook({ at: "looking" });
    recipeApi
      .apps(id, recipe.id, password)
      .then((apps) => {
        if (mine !== turn.current) return;
        setLook({ at: "ready", apps });
        // what was picked before may have changed, or be gone
        const now = apps.find((a) => a.path === latest.current.path);
        latest.current.onPick(now ? valuesOf(now) : NONE);
      })
      .catch((e) => {
        if (mine !== turn.current) return;
        const msg = errorText(e);
        const key = unknownHostKey(msg);
        const why = sudoAsk(msg);
        setLook(key ? { at: "hostkey", fingerprint: key.fingerprint } : why ? { at: "sudo", why } : { at: "failed", why: msg });
      });
  };
  useEffect(() => {
    if (serverId && !fixed) find(serverId);
    return () => void turn.current++;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, fixed]);

  const trust = async (fingerprint: string) => {
    if (!serverId) return;
    try {
      await remoteApi.trustHost("", serverId, fingerprint);
      find(serverId);
    } catch (e) {
      setLook({ at: "failed", why: errorText(e) });
    }
  };

  let body;
  if (fixed) {
    body = (
      <p className="app-fixed">
        <strong>{nameOf(path)}</strong> <span className="muted">{path}</span>
      </p>
    );
  } else if (!server) {
    body = <p className="muted">Choose a server to see the projects on it.</p>;
  } else if (look.at === "looking") {
    body = (
      <p className="app-look" aria-live="polite">
        <span className="spinner" /> Looking for Laravel projects on {server.label}…
      </p>
    );
  } else if (look.at === "sudo") {
    body = (
      <form
        className="rcp-check"
        onSubmit={(e) => {
          e.preventDefault();
          if (sudo) find(server.id, sudo);
        }}
      >
        <label>
          {look.why}
          <input type="password" autoFocus value={sudo} onChange={(e) => setSudo(e.target.value)} autoComplete="off" />
        </label>
        <div className="rcp-check-row">
          <span className="muted">Kept in your Keychain for this server.</span>
          <button type="submit" className="btn" disabled={!sudo}>
            Continue
          </button>
        </div>
      </form>
    );
  } else if (look.at === "hostkey") {
    body = (
      <div className="rcp-check">
        <p>First connection to {server.host}. Check that this is its key:</p>
        <code>{look.fingerprint}</code>
        <button type="button" className="btn" onClick={() => trust(look.fingerprint)}>
          Trust this server
        </button>
      </div>
    );
  } else if (look.at === "failed") {
    body = (
      <div className="rcp-check failed" role="alert">
        <p className="bad">{look.why}</p>
        <button type="button" className="btn" onClick={() => find(server.id)}>
          <Restart size={14} /> Look again
        </button>
      </div>
    );
  } else if (look.apps.length === 0) {
    body = <p className="muted">No Laravel projects on {server.label}. Bauxite looks in /var/www and in what Nginx and Supervisor run.</p>;
  } else {
    body = (
      <div className="app-list" role="radiogroup" aria-label="Project to delete">
        {look.apps.map((a) => {
          const on = a.path === path;
          return (
            <div key={a.path} className={`app ${on ? "on" : ""}`}>
              <label className="app-row">
                <input type="radio" name="rcp-app" checked={on} onChange={() => onPick(valuesOf(a))} />
                <span className="app-main">
                  <strong>{nameOf(a.path)}</strong>
                  <span className="muted">{a.domains[0] ?? "No site"}</span>
                </span>
                <span className="app-side">
                  {a.env}
                  <small>{a.size === null ? "" : formatBytes(a.size)}</small>
                </span>
              </label>
              {on && <Belongings app={a} values={values} />}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <section id="rcp-opt-app_dir" className={`rcp-sec app-pick ${bad ? "bad" : ""}`}>
      <h2>
        Project to delete
        {bad && <span className="rcp-need">Pick one</span>}
      </h2>
      {body}
    </section>
  );
}

/** What goes with the app and what stays, following the switches below it. */
function Belongings({ app: a, values }: { app: ServerApp; values: RecipeValues }) {
  const off = "you turned it off below";
  const rows: { what: string; name: string; stays?: string }[] = [
    { what: "Files", name: a.path },
    ...(a.domains.length ? [{ what: "Nginx site", name: a.domains.join(", ") }] : []),
    ...(a.certs.length ? [{ what: "Certificate", name: a.certs.join(", "), stays: values.delete_certs ? undefined : off }] : []),
    // an SQLite database is one of the files
    a.dbStays.startsWith("SQLite")
      ? { what: "Database", name: a.dbStays }
      : { what: "Database", name: a.dbName || "Not deleted", stays: a.dbStays || (values.delete_db ? undefined : off) },
    { what: "Linux user", name: a.user, stays: a.userStays || (values.delete_user ? undefined : off) },
    { what: "Runs on", name: `${RUNTIMES[a.runtime] ?? "PHP"}, with its workers, cron jobs and Redis keys` },
  ];
  return (
    <dl className="app-owns">
      {rows.map((r) => (
        <div key={r.what} className={r.stays ? "stays" : ""}>
          <dt>{r.what}</dt>
          <dd>
            {r.name}
            {r.stays && <small>Stays: {r.stays}</small>}
          </dd>
        </div>
      ))}
    </dl>
  );
}
