import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText } from "./api";
import { dbApi, DbInfo, DbLogin, DbTable, loginAsked, short } from "./dbApi";
import DbBrowse from "./DbBrowse";
import DbSql from "./DbSql";
import DbStructure from "./DbStructure";
import DbTransfer from "./DbTransfer";
import { Database, Key, Layers, Refresh, Search } from "./icons";
import { RemoteServer, unknownHostKey } from "./remoteApi";
import "./database.css";

type Props = {
  /** The project (its path), or { path: "" } on the Servers page. */
  project: { path: string };
  server: RemoteServer;
  active: boolean;
  onHostKey: (fingerprint: string, algorithm: string, retry: () => void) => void;
};
type View = "browse" | "structure" | "sql" | "transfer";
const VIEWS: [View, string][] = [["browse", "Browse"], ["structure", "Structure"], ["sql", "SQL"], ["transfer", "Import and export"]];

/** The server's MariaDB or MySQL: the project's own database from its `.env`, or all of them as root. */
export default function RemoteDatabase({ project, server, active, onHostKey }: Props) {
  const api = useMemo(() => dbApi(project.path, server.id), [project.path, server.id]);
  // With no project folder there's no .env to read.
  const hasEnv = project.path !== "" && server.remotePath !== "~";
  const [info, setInfo] = useState<DbInfo | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [database, setDatabase] = useState("");
  const [tables, setTables] = useState<DbTable[] | null>(null);
  const [table, setTable] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const [view, setView] = useState<View>("browse");
  const [seen, setSeen] = useState<View[]>([]);
  const [switching, setSwitching] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  /** Goes up to make the open table read its rows or structure again. */
  const [fresh, setFresh] = useState(0);
  const seq = useRef(0);

  const connect = async (login: DbLogin) => {
    const n = ++seq.current;
    setOpening(true);
    setError(null);
    try {
      const i = await api.open(login);
      if (n !== seq.current) return;
      const first = i.database && i.databases.includes(i.database) ? i.database : i.databases.find((d) => !["mysql", "sys"].includes(d)) ?? i.databases[0] ?? "";
      setInfo(i);
      setAsking(null);
      setDatabase((d) => (d && i.databases.includes(d) ? d : first));
    } catch (e) {
      if (n !== seq.current) return;
      const msg = errorText(e);
      const hk = unknownHostKey(msg);
      const why = loginAsked(msg);
      if (hk) onHostKey(hk.fingerprint, hk.algorithm, () => connect(login));
      else if (why === "" && login.kind === "auto") return connect({ kind: "root", password: null });
      else if (why !== null) setAsking(why);
      else setError(msg);
    } finally {
      if (n === seq.current) setOpening(false);
    }
  };

  useEffect(() => {
    if (active && !info && asking === null && !error && !opening) connect({ kind: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, info]);

  /** Takes errors that mean the database isn't open anymore (the server was disconnected): opens it again. */
  const onError = useCallback((msg: string) => {
    if (loginAsked(msg) === null) return false;
    setInfo(null);
    setTables(null);
    return true;
  }, []);

  const loadTables = useCallback(async () => {
    if (!database) return setTables([]);
    try {
      const t = await api.tables(database);
      setTables(t);
      setTable((x) => (x && t.some((y) => y.name === x) ? x : t[0]?.name ?? null));
    } catch (e) {
      const msg = errorText(e);
      if (!onError(msg)) setError(msg);
    }
  }, [api, database, onError]);

  useEffect(() => {
    if (!info) return;
    setTables(null);
    loadTables();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info?.user, info?.kind, database, !!info]);

  /** Reads everything again: the databases, the tables and what's open. Filters, page and typed SQL stay. */
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      // the open session is reused, whoever is logged in
      const i = await api.open({ kind: "auto" });
      setInfo(i);
      if (database && !i.databases.includes(database)) {
        // it's gone: the new choice loads its own tables
        setDatabase(i.database && i.databases.includes(i.database) ? i.database : i.databases[0] ?? "");
      } else {
        await loadTables();
        setFresh((n) => n + 1);
      }
    } catch (e) {
      const msg = errorText(e);
      const hk = unknownHostKey(msg);
      if (hk) onHostKey(hk.fingerprint, hk.algorithm, refresh);
      else if (!onError(msg)) setError(msg);
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => setSeen((s) => (s.includes(view) ? s : [...s, view])), [view]);

  const allow = async (on: boolean) => {
    setSwitching(true);
    setError(null);
    try {
      await api.setWrites(on);
      setInfo((i) => i && { ...i, writes: on });
    } catch (e) {
      const msg = errorText(e);
      if (!onError(msg)) setError(msg);
    } finally {
      setSwitching(false);
    }
  };

  if (asking !== null)
    return (
      <Login
        why={asking}
        busy={opening}
        hasEnv={hasEnv}
        server={server}
        onLogin={connect}
        onCancel={info ? () => setAsking(null) : undefined}
      />
    );
  if (!info)
    return (
      <div className="empty">
        <Database size={28} />
        {error ? (
          <>
            <h2>Can't open the database</h2>
            <p className="muted db-why">{error}</p>
            <div className="actions">
              <button className="btn primary" onClick={() => connect({ kind: "auto" })}>Try again</button>
              <button className="btn" onClick={() => { setError(null); setAsking(""); }}>Log in another way</button>
            </div>
          </>
        ) : (
          <>
            <span className="spinner" />
            <p className="muted">Opening the database on {server.label}…</p>
          </>
        )}
      </div>
    );

  const q = find.trim().toLowerCase();
  const listed = (tables ?? []).filter((t) => t.name.toLowerCase().includes(q));
  const current = tables?.find((t) => t.name === table) ?? null;
  const key = `${info.kind}|${info.user}|${database}|${table}`;
  const noTable = tables && !current && (
    <div className="db-none">{database ? `${database} has no tables yet. Import a dump, or create one from SQL.` : "There are no databases here yet."}</div>
  );

  return (
    <div className={`db env-${server.color}`}>
      <div className={`db-guard ${info.writes ? "open" : ""}`}>
        <Key size={14} />
        <strong>{info.writes ? "Changes allowed" : "Read-only"}</strong>
        <span>{info.writes ? "Queries can change this database." : "Queries that change anything are refused."}</span>
        <span className="spacer" />
        <button className="btn small" disabled={switching} onClick={() => allow(!info.writes)}>
          {info.writes ? "Make read-only" : "Allow changes"}
        </button>
      </div>
      <div className="db-body">
        <aside className="db-side">
          <label className="db-name">
            <Database size={15} />
            <span>
              {info.databases.length > 1 ? (
                <select value={database} onChange={(e) => setDatabase(e.target.value)} aria-label="Database">
                  {info.databases.map((d) => <option key={d}>{d}</option>)}
                </select>
              ) : (
                <strong>{database || "No database"}</strong>
              )}
              <small title={info.version}>{info.user}{info.kind === "env" ? ", from .env" : ""}</small>
            </span>
          </label>
          <div className="db-side-tools">
            <label className="db-find">
              <Search size={13} />
              <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find a table" aria-label="Find a table" spellCheck={false} />
            </label>
          </div>
          <div className="db-tables">
            {!tables && <div className="db-wait"><span className="spinner" /></div>}
            {listed.map((t) => (
              <button
                key={t.name}
                className={t.name === table ? "on" : ""}
                aria-current={t.name === table}
                title={t.name}
                onClick={() => {
                  setTable(t.name);
                  if (view === "sql") setView("browse");
                }}
              >
                <span>{t.name}</span>
                <em>{t.view ? <Layers size={12} /> : short(t.rows)}</em>
              </button>
            ))}
            {tables && tables.length > 0 && listed.length === 0 && <p className="muted">No table matches.</p>}
          </div>
          <button className="db-switch" onClick={() => (info.kind === "root" && hasEnv ? connect({ kind: "auto" }) : setAsking(""))} disabled={opening}>
            <Key size={13} /> {opening ? "Logging in…" : info.kind === "root" && hasEnv ? "Back to the project's login" : "Log in as someone else"}
          </button>
        </aside>
        <div className="db-main">
          <div className="db-tabs" role="tablist">
            {VIEWS.map(([id, label]) => (
              <button key={id} role="tab" aria-selected={view === id} className={view === id ? "on" : ""} onClick={() => setView(id)}>{label}</button>
            ))}
            <span className="spacer" />
            <button className={`btn small db-refresh ${refreshing ? "spinning" : ""}`} disabled={refreshing} aria-label="Refresh" title="Refresh: read the databases, tables and rows again" onClick={refresh}>
              <Refresh size={13} /> <span>Refresh</span>
            </button>
          </div>
          {error && <div className="banner error db-banner">{error}</div>}
          {view === "browse" && (noTable || (current && <DbBrowse key={key} api={api} database={database} table={current} fresh={fresh} writes={info.writes} onError={onError} />))}
          {view === "structure" && (noTable || (current && <DbStructure key={key} api={api} database={database} table={current.name} fresh={fresh} onError={onError} />))}
          {seen.includes("sql") && (
            <div className="db-keep" hidden={view !== "sql"}>
              <DbSql api={api} server={server} database={database} writes={info.writes} onError={onError} onChanged={refresh} />
            </div>
          )}
          {seen.includes("transfer") && (
            <div className="db-keep" hidden={view !== "transfer"}>
              {database ? (
                <DbTransfer key={database} api={api} server={server} database={database} tables={tables ?? []} table={table} writes={info.writes} active={active && view === "transfer"} onError={onError} onChanged={loadTables} />
              ) : (
                noTable
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Login({
  why,
  busy,
  hasEnv,
  server,
  onLogin,
  onCancel,
}: {
  why: string;
  busy: boolean;
  hasEnv: boolean;
  server: RemoteServer;
  onLogin: (l: DbLogin) => void;
  onCancel?: () => void;
}) {
  const [how, setHow] = useState<"root" | "custom">("root");
  const [password, setPassword] = useState("");
  const [f, setF] = useState({ user: "", password: "", host: "localhost", port: "3306", database: "" });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <form
      className="db-login"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        onLogin(how === "root" ? { kind: "root", password: password || null } : { kind: "custom", ...f, port: Number(f.port) || null });
      }}
    >
      <h2>Log in to the database</h2>
      {why && <div className="banner error">{why}</div>}
      <div className="seg small" role="tablist">
        <button type="button" role="tab" aria-selected={how === "root"} className={how === "root" ? "on" : ""} onClick={() => setHow("root")}>As root</button>
        <button type="button" role="tab" aria-selected={how === "custom"} className={how === "custom" ? "on" : ""} onClick={() => setHow("custom")}>Another user</button>
      </div>
      {how === "root" ? (
        <label>
          Root password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus autoComplete="off" />
          <span className="hint">Shows every database on {server.label}. Leave it empty to use the saved password, or if root needs none.</span>
        </label>
      ) : (
        <>
          <div className="db-two">
            <label>User<input value={f.user} onChange={set("user")} autoFocus spellCheck={false} autoCapitalize="off" /></label>
            <label>Password<input type="password" value={f.password} onChange={set("password")} autoComplete="off" /></label>
          </div>
          <div className="db-two">
            <label>Host, as the server sees it<input value={f.host} onChange={set("host")} spellCheck={false} /></label>
            <label>Port<input value={f.port} onChange={set("port")} inputMode="numeric" /></label>
          </div>
          <label>Database (optional)<input value={f.database} onChange={set("database")} spellCheck={false} /></label>
        </>
      )}
      <span className="hint">Passwords are saved in your Keychain.</span>
      <div className="actions">
        <button className="btn primary" disabled={busy || (how === "custom" && !f.user.trim())}>
          {busy && <span className="spinner light" />} Log in
        </button>
        {hasEnv && <button type="button" className="btn" disabled={busy} onClick={() => onLogin({ kind: "env" })}>Use the project's .env</button>}
        {onCancel && <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}
