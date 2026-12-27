import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { downloadDir } from "@tauri-apps/api/path";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { errorText } from "./api";
import { DbApi, DbTable, DbTransfer as Progress } from "./dbApi";
import DialogClose from "./DialogClose";
import { Check, Download, Reveal, Stop, Upload } from "./icons";
import { formatBytes, RemoteServer } from "./remoteApi";

type Props = {
  api: DbApi;
  server: RemoteServer;
  database: string;
  tables: DbTable[];
  table: string | null;
  writes: boolean;
  active: boolean;
  onError: (e: string) => boolean;
  onChanged: () => void;
};

const PHASE = {
  exporting: "Exporting",
  backup: "Backing up the current database",
  uploading: "Uploading",
  importing: "Importing on the server",
} as const;
const base = (p: string) => p.split("/").pop() ?? p;
const today = () => new Date().toLocaleDateString("sv");

export default function DbTransfer({ api, server, database, tables, table, writes, active, onError, onChanged }: Props) {
  const [only, setOnly] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const [backup, setBackup] = useState(true);
  const [ask, setAsk] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [now, setNow] = useState<Progress | null>(null);
  const [error, setError] = useState<{ kind: Progress["kind"]; text: string } | null>(null);

  useEffect(() => {
    const un = listen<Progress>("db-transfer", ({ payload: p }) => {
      if (p.serverId !== server.id || p.project !== (server.project ?? "")) return;
      setNow(p);
      if (p.done && p.kind === "import") {
        onChanged();
        if (!p.error && !p.stopped) setFile(null);
        setReplace(false);
      }
    });
    return () => void un.then((f) => f());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id, server.project]);

  const running = !!now && !now.done;
  const taking = active && writes && !running;
  useEffect(() => {
    if (!taking) return;
    const un = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "enter" || payload.type === "over") setDropping(true);
      else {
        setDropping(false);
        if (payload.type === "drop" && payload.paths[0]) setFile(payload.paths[0]);
      }
    });
    return () => {
      setDropping(false);
      un.then((f) => f());
    };
  }, [taking]);

  useEffect(() => {
    if (!ask) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setAsk(false);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [ask]);

  const start = async (kind: Progress["kind"], f: () => Promise<void>) => {
    setError(null);
    setNow(null);
    try {
      await f();
    } catch (e) {
      const text = errorText(e);
      if (!onError(text)) setError({ kind, text });
    }
  };
  const one = only && table ? table : null;
  const doExport = async () => {
    const to = await save({ title: "Export to", defaultPath: `${await downloadDir().catch(() => "~/Downloads")}/${one ? `${database}-${one}` : database}-${today()}.sql.gz` });
    if (to) start("export", () => api.export(database, one ? [one] : [], to));
  };
  const doImport = async () => {
    setAsk(false);
    if (!file) return;
    start("import", async () => api.import({ database, file, replace, backupDir: replace && backup ? await downloadDir() : null }));
  };
  const pick = async () => {
    const f = await open({ title: "Choose a database dump", multiple: false });
    if (typeof f === "string") setFile(f);
  };

  const size = tables.reduce((n, t) => n + (one && t.name !== one ? 0 : t.bytes), 0);
  const status = (kind: Progress["kind"]) => (
    <>
      {error?.kind === kind && <div className="banner error">{error.text}</div>}
      {now?.kind === kind && <Status p={now} onStop={() => api.stopTransfer().catch(() => {})} />}
    </>
  );

  return (
    <div className="db-transfer">
      <section>
        <h3>Export</h3>
        <p className="muted">Saves a compressed .sql.gz file to your Mac.</p>
        <div className="db-choice">
          <label><input type="radio" name={`what-${server.id}`} checked={!one} onChange={() => setOnly(false)} /> The whole database, about {formatBytes(tables.reduce((n, t) => n + t.bytes, 0))} on the server</label>
          <label className={table ? "" : "off"}><input type="radio" name={`what-${server.id}`} disabled={!table} checked={!!one} onChange={() => setOnly(true)} /> {table ? <>Only the table {table}{one && `, about ${formatBytes(size)}`}</> : "Only one table (choose it on the left)"}</label>
        </div>
        <button className="btn primary" disabled={running} onClick={doExport}><Download size={14} /> Export…</button>
        {status("export")}
      </section>
      <section>
        <h3>Import</h3>
        {writes ? (
          <>
            <button className={`db-drop ${dropping ? "over" : ""}`} onClick={pick} disabled={running}>
              <Upload size={18} />
              <strong><bdi>{file ? base(file) : "Drop a database dump here, or choose one"}</bdi></strong>
              <span>{file ? "Click to choose another" : ".sql, .gz, .zip, .bz2, .xz or .zst"}</span>
            </button>
            {tables.length > 0 && (
              <div className="db-choice">
                <label><input type="checkbox" checked={replace} disabled={running} onChange={(e) => setReplace(e.target.checked)} /> Delete the {tables.length} table{tables.length === 1 ? "" : "s"} in {database} first</label>
                <label className={replace ? "" : "off"}><input type="checkbox" checked={backup} disabled={!replace || running} onChange={(e) => setBackup(e.target.checked)} /> Save a backup to Downloads before deleting</label>
              </div>
            )}
            <button className="btn primary" disabled={!file || running || (tables.length > 0 && !replace)} onClick={() => (replace ? setAsk(true) : doImport())}>
              <Upload size={14} /> Import into {database}
            </button>
          </>
        ) : (
          <p className="muted">This server is read-only. Choose Allow changes above to import into it.</p>
        )}
        {status("import")}
      </section>
      {ask && file && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setAsk(false)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="db-imp">
            <DialogClose onClose={() => setAsk(false)} />
            <h2 id="db-imp">Replace {database} on {server.label}?</h2>
            <p className="muted">
              Every table in <strong>{database}</strong> on {server.host} is deleted, then <strong><bdi>{base(file)}</bdi></strong> is imported.{" "}
              {backup ? "A backup is saved to Downloads first; if that fails, nothing is deleted." : "There's no backup, so this can't be undone."}
            </p>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setAsk(false)} autoFocus>Cancel</button>
              <button className="btn danger" onClick={doImport}>Replace and import</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Status({ p, onStop }: { p: Progress; onStop: () => void }) {
  const reveal = p.file && (p.done || p.kind === "import") && (
    <button className="btn small" onClick={() => revealItemInDir(p.file!)}><Reveal size={13} /> Show in Finder</button>
  );
  if (p.done) {
    const half = p.kind === "import" && (p.phase === "importing");
    return (
      <div className={`banner ${p.error ? "error" : ""} db-status`}>
        <div>
          {p.error ? (
            <>
              <strong>{p.kind === "export" ? "The export failed" : "The import failed"}</strong>
              <pre>{p.error}</pre>
              {half && <span>The database may be partly imported.</span>}
            </>
          ) : p.stopped ? (
            <strong>Stopped{half ? ". The database may be partly imported." : ""}</strong>
          ) : (
            <strong className="ok"><Check size={14} /> {p.kind === "export" ? `Saved ${base(p.file ?? "")}` : "Imported"}</strong>
          )}
          {p.kind === "import" && p.file && <span>Backup: {base(p.file)}</span>}
        </div>
        {reveal}
      </div>
    );
  }
  const share = p.total > 0 ? Math.min(1, p.transferred / p.total) : null;
  return (
    <div className="db-progress">
      <div>
        <strong>{p.phase === "importing" && share === 1 ? "Finishing on the server" : PHASE[p.phase]}</strong>
        <span>{share !== null ? `${Math.floor(share * 100)}%, ${formatBytes(p.transferred)} of ${formatBytes(p.total)}` : p.transferred > 0 ? formatBytes(p.transferred) : ""}</span>
        <button className="btn small" onClick={onStop}><Stop size={13} /> Stop</button>
      </div>
      <div className={`db-meter ${share === null ? "unknown" : ""}`} role="progressbar" aria-valuenow={share === null ? undefined : Math.round(share * 100)}>
        <i style={share === null ? undefined : { width: `${share * 100}%` }} />
      </div>
    </div>
  );
}
