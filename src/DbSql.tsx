import { useEffect, useRef, useState } from "react";
import { errorText } from "./api";
import { DbApi, DbRun } from "./dbApi";
import DbGrid from "./DbGrid";
import DialogClose from "./DialogClose";
import { Clock, Play, Stop } from "./icons";
import { RemoteServer } from "./remoteApi";

type Props = {
  api: DbApi;
  server: RemoteServer;
  database: string;
  writes: boolean;
  onError: (e: string) => boolean;
  /** Something may have changed. */
  onChanged: () => void;
};

export default function DbSql({ api, server, database, writes, onError, onChanged }: Props) {
  const [sql, setSql] = useState("");
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<DbRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ sql: string; list: DbRun["confirm"] } | null>(null);
  const [past, setPast] = useState<string[] | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!past) return;
    const away = (e: MouseEvent) => !menu.current?.contains(e.target as Node) && setPast(null);
    window.addEventListener("mousedown", away);
    return () => window.removeEventListener("mousedown", away);
  }, [past]);

  useEffect(() => {
    if (!ask) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setAsk(null);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [ask]);

  const run = async (text: string, confirmed = false) => {
    if (busy || !text.trim()) return;
    setAsk(null);
    setBusy(true);
    setError(null);
    setOut(null);
    try {
      const r = await api.run(database, text, confirmed);
      if (r.confirm.length) setAsk({ sql: text, list: r.confirm });
      else {
        setOut(r);
        if (writes) onChanged();
      }
    } catch (e) {
      const msg = errorText(e);
      if (!onError(msg)) setError(msg);
    } finally {
      setBusy(false);
    }
  };
  /** The selected part, or all of it. */
  const text = () => {
    const el = box.current;
    return el && el.selectionEnd > el.selectionStart ? el.value.slice(el.selectionStart, el.selectionEnd) : sql;
  };

  return (
    <div className="db-view">
      <textarea
        ref={box}
        className="db-editor"
        value={sql}
        onChange={(e) => setSql(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            run(text());
          }
        }}
        placeholder={"SELECT * FROM users\nWHERE email LIKE '%@example.com';"}
        aria-label="SQL"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
      />
      <div className="db-tools">
        {busy ? (
          <button className="btn small" onClick={() => api.stop().catch((e) => setError(errorText(e)))}>
            <Stop size={13} /> Stop
          </button>
        ) : (
          <button className="btn small primary" disabled={!sql.trim()} onClick={() => run(text())}>
            <Play size={13} /> Run
          </button>
        )}
        <span className="hint">{busy ? "Running…" : "⌘ Return runs the selection, or everything."}</span>
        <span className="spacer" />
        <div className="db-pick" ref={menu}>
          <button className="btn small" aria-expanded={!!past} onClick={() => (past ? setPast(null) : api.history().then((h) => setPast(h.reverse()), () => setPast([])))}>
            <Clock size={13} /> History
          </button>
          {past && (
            <div className="db-menu db-past">
              {past.length === 0 && <p className="muted">Queries you run show up here.</p>}
              {past.map((p, i) => (
                <button
                  key={i}
                  title={p}
                  onClick={() => {
                    setSql(p);
                    setPast(null);
                    box.current?.focus();
                  }}
                >
                  {p.replace(/\s+/g, " ").slice(0, 160)}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      {error && <div className="banner error db-banner">{error}</div>}
      {out && (
        <div className={`db-results ${out.results.length === 1 ? "one" : ""}`}>
          {out.results.map((r, i) => (
            <section key={i}>
              <div className="db-result-head">
                {out.results.length > 1 && <code title={r.sql}>{r.sql.replace(/\s+/g, " ").slice(0, 90)}</code>}
                <span className={r.error && !out.stopped ? "bad" : ""}>
                  {r.error
                    ? out.stopped ? "Stopped" : r.error
                    : r.affected !== null
                      ? `Done, ${r.affected.toLocaleString("en")} row${r.affected === 1 ? "" : "s"} affected`
                      : `${r.more ? "First " : ""}${r.rows.length.toLocaleString("en")} row${r.rows.length === 1 ? "" : "s"}${r.more ? "; there are more" : ""}`}
                  {!r.error && ` in ${r.ms.toLocaleString("en")} ms`}
                </span>
              </div>
              {r.columns.length > 0 && !r.error && <DbGrid columns={r.columns} rows={r.rows} />}
            </section>
          ))}
        </div>
      )}
      {ask && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setAsk(null)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="db-ask">
            <DialogClose onClose={() => setAsk(null)} />
            <h2 id="db-ask">Run this on {server.label}?</h2>
            <div className="db-asks">
              {ask.list.map((x, i) => (
                <div key={i}>
                  <strong>{x.why}</strong>
                  <pre>{x.sql.slice(0, 600)}</pre>
                </div>
              ))}
            </div>
            <p className="muted">
              In <strong>{database || "no database"}</strong> on {server.host}. This can't be undone.
            </p>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setAsk(null)} autoFocus>Cancel</button>
              <button className="btn danger" onClick={() => run(ask.sql, true)}>Run it</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
