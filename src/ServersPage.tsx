import { useEffect, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { api, errorText, Project } from "./api";
import { Check, Download, Key, Upload } from "./icons";
import RemotePane from "./RemotePane";
import { Imported, ImportPlan, remoteApi } from "./remoteApi";
import DialogClose from "./DialogClose";
import { ServerPlan, summary, useEscape, WAIT } from "./serverPlan";

const FILTERS = [{ name: "Bauxite servers", extensions: ["bxs"] }];
// Termy's host exports are .json; a full backup from Settings (.bauxite) has servers too.
const IMPORT_FILTERS = [{ name: "Bauxite or Termy export", extensions: ["bxs", "json", "bauxite"] }];

/**
 * Every server, in one place: add them once, link projects to them, open a terminal
 * or files on any of them, and move them all to another Mac in one encrypted file.
 */
export default function ServersPage({
  hidden,
  fontSize,
  lineHeight,
}: {
  hidden: boolean;
  fontSize: number;
  lineHeight: number;
}) {
  const [dialog, setDialog] = useState<"export" | "import" | null>(null);
  // Bumped after an import so the list reloads.
  const [version, setVersion] = useState(0);

  return (
    <section className="servers-page" hidden={hidden}>
      <header className="page-head servers-head">
        <div>
          <h1>Servers</h1>
          <p className="lead">Add a server once and use it in any project. Each project keeps its own folder, deploy steps and logs there.</p>
        </div>
        <div className="actions">
          <button className="btn" onClick={() => setDialog("import")} title="Bring in servers exported from Bauxite on another Mac, or from Termy">
            <Download size={15} /> Import…
          </button>
          <button className="btn" onClick={() => setDialog("export")} title="Save every server to one encrypted file">
            <Upload size={15} /> Export…
          </button>
        </div>
      </header>
      <RemotePane key={version} project={null} active={!hidden} fontSize={fontSize} lineHeight={lineHeight} />
      {dialog === "export" && <ExportDialog onClose={() => setDialog(null)} />}
      {dialog === "import" && (
        <ImportDialog
          onClose={() => setDialog(null)}
          onImported={() => setVersion((v) => v + 1)}
        />
      )}
    </section>
  );
}

function ExportDialog({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ count: number; file: string } | null>(null);
  useEscape(onClose, busy);

  const short = password.length > 0 && password.length < 8;
  const mismatch = again.length > 0 && again !== password;
  const ready = password.length >= 8 && again === password;

  const go = async () => {
    if (!ready) return;
    setError(null);
    const file = await save({ title: "Export servers", defaultPath: "bauxite-servers.bxs", filters: FILTERS });
    if (!file) return;
    setBusy(true);
    try {
      const count = await remoteApi.exportTo(file, password);
      setDone({ count, file });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="dialog transfer-dialog" role="dialog" aria-modal="true" aria-labelledby="ex-title">
        <DialogClose onClose={() => onClose()} disabled={busy} />
        <div className="rf-head">
          <div className="dialog-icon env-blue">
            <Upload size={20} />
          </div>
          <div>
            <h2 id="ex-title">Export servers</h2>
            <p className="muted">One encrypted file to move them to another Mac.</p>
          </div>
        </div>
        {done ? (
          <>
            <div className="rf-check ok">
              <Check size={15} />
              <span>
                Saved {done.count} server{done.count === 1 ? "" : "s"} to
                <br />
                <span className="muted transfer-file">{done.file}</span>
              </span>
            </div>
            <p className="muted">
              On the other Mac, open Servers, choose Import and enter the same password. Keep the password somewhere safe: without it the file
              can't be opened.
            </p>
            <div className="dialog-actions">
              <span className="spacer" />
              <button className="btn primary" autoFocus onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="muted">
              One file with every server, its saved password or key, and each project's folder, deploy steps and log file. It's encrypted
              with the password you choose here.
            </p>
            <label>
              Password
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus autoComplete="new-password" />
              {short && <span className="hint bad">At least 8 characters.</span>}
            </label>
            <label>
              Password again
              <input
                type="password"
                value={again}
                onChange={(e) => setAgain(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && go()}
                autoComplete="new-password"
              />
              {mismatch && <span className="hint bad">The passwords don't match.</span>}
            </label>
            <p className="hint transfer-note">
              <Key size={12} /> macOS may ask for your login password to let Bauxite read the saved passwords and keys.
            </p>
            {error && <div className="banner error">{error}</div>}
            <div className="dialog-actions">
              <span className="spacer" />
              <button className="btn" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button className="btn primary" onClick={go} disabled={busy || !ready}>
                {busy ? (
                  <>
                    <span className="spinner light" /> Exporting…
                  </>
                ) : (
                  "Export…"
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function ImportDialog({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const [file, setFile] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [replace, setReplace] = useState<Record<string, boolean>>({});
  // Project folder name → chosen project path ("" waits for a project of that name).
  const [map, setMap] = useState<Record<string, string>>({});
  const [projects, setProjects] = useState<Project[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Imported | null>(null);
  useEscape(onClose, busy);

  useEffect(() => {
    api.projects().then(setProjects).catch(() => {});
  }, []);

  const pick = async () => {
    const f = await open({ title: "Import servers", multiple: false, directory: false, filters: IMPORT_FILTERS });
    if (typeof f === "string") {
      setFile(f);
      setPlan(null);
      setError(null);
    }
  };

  const preview = async () => {
    if (!file || !password) return;
    setBusy(true);
    setError(null);
    try {
      setPlan(await remoteApi.importPreview(file, password));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const go = async () => {
    if (!file || !plan) return;
    setBusy(true);
    setError(null);
    try {
      const chosen = Object.fromEntries(Object.entries(map).filter(([, p]) => p !== WAIT));
      const ids = Object.entries(replace).filter(([, on]) => on).map(([id]) => id);
      setDone(await remoteApi.importFrom(file, password, ids, chosen));
      onImported();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const fileName = file?.split("/").pop();

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="dialog transfer-dialog import" role="dialog" aria-modal="true" aria-labelledby="im-title">
        <DialogClose onClose={() => onClose()} disabled={busy} />
        <div className="rf-head">
          <div className="dialog-icon env-blue">
            <Download size={20} />
          </div>
          <div>
            <h2 id="im-title">Import servers</h2>
            <p className="muted">From Bauxite on another Mac, or from Termy.</p>
          </div>
        </div>

        {done ? (
          <>
            <div className="rf-check ok">
              <Check size={15} />
              <span>
                {summary(done)}
                {done.waiting > 0 && (
                  <>
                    <br />
                    <span className="muted">
                      Servers for projects that aren't here yet will join them when you add a project with that folder name.
                    </span>
                  </>
                )}
              </span>
            </div>
            <div className="dialog-actions">
              <span className="spacer" />
              <button className="btn primary" autoFocus onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : !plan ? (
          <>
            <p className="muted">
              Choose a file exported from Bauxite on another Mac, or a Termy hosts export, and enter the password it was exported with.
            </p>
            <div className="transfer-pick">
              <span className={`transfer-file ${file ? "" : "muted"}`} title={file ?? ""}>
                {fileName ?? "No file chosen"}
              </span>
              <button className="btn" onClick={pick}>
                Choose file…
              </button>
            </div>
            {file && (
              <label>
                Password
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && preview()}
                  autoFocus
                  autoComplete="off"
                />
              </label>
            )}
            {error && <div className="banner error">{error}</div>}
            <div className="dialog-actions">
              <span className="spacer" />
              <button className="btn" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button className="btn primary" onClick={preview} disabled={busy || !file || !password}>
                {busy ? (
                  <>
                    <span className="spinner light" /> Opening…
                  </>
                ) : (
                  "Next"
                )}
              </button>
            </div>
          </>
        ) : (
          <>
            <ServerPlan plan={plan} projects={projects} replace={replace} setReplace={setReplace} map={map} setMap={setMap} />

            {error && <div className="banner error">{error}</div>}
            <div className="dialog-actions">
              <button className="btn ghost" onClick={() => setPlan(null)} disabled={busy}>
                Back
              </button>
              <span className="spacer" />
              <button className="btn" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button className="btn primary" onClick={go} disabled={busy}>
                {busy ? (
                  <>
                    <span className="spinner light" /> Importing…
                  </>
                ) : (
                  "Import"
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
