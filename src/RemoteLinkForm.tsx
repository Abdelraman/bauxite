import { useEffect, useState } from "react";
import { errorText, isLaravel, Project } from "./api";
import { Check, Cloud, Plus, Search } from "./icons";
import { osShort, remoteApi, RemoteServer, ServerUse } from "./remoteApi";
import DialogClose from "./DialogClose";

const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? p;

/** Links a saved server to the project: pick it, then say where the project lives on it. */
export default function RemoteLinkForm({
  project,
  choices,
  onLinked,
  onNew,
  onClose,
}: {
  project: Project;
  /** Saved servers not linked to this project yet. */
  choices: ServerUse[];
  onLinked: (s: RemoteServer) => void;
  /** Add a server that isn't saved yet instead. */
  onNew: () => void;
  onClose: () => void;
}) {
  const laravel = isLaravel(project.kind);
  const [picked, setPicked] = useState<string | null>(choices.length === 1 ? choices[0].id : null);
  // A root login is usually the whole server, not one app: no folder (the home folder) by default.
  const defaultFolder = (id: string | null) => (choices.find((c) => c.id === id)?.user === "root" ? "" : `/var/www/${project.name}`);
  const [folder, setFolder] = useState(() => defaultFolder(picked));
  const [folderTouched, setFolderTouched] = useState(false);
  const [steps, setSteps] = useState("");
  const [logFile, setLogFile] = useState(laravel ? "storage/logs/laravel.log" : "");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (laravel) remoteApi.defaultSteps(project.hasOctane, project.hasHorizon).then((d) => setSteps(d.join("\n"))).catch(() => {});
  }, [laravel]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const server = choices.find((c) => c.id === picked);
  const hasFolder = folder.trim() !== "";
  const home = server?.user === "root" ? "/root" : `/home/${server?.user}`;
  const pick = (id: string) => {
    setPicked(id);
    if (!folderTouched) setFolder(defaultFolder(id));
  };
  const q = query.trim().toLowerCase();
  const shown = q
    ? choices.filter((c) =>
        [c.label, c.host, c.user, `${c.user}@${c.host}`, c.os?.pretty ?? "", ...c.projects.map(baseName)].some((t) => t.toLowerCase().includes(q)),
      )
    : choices;

  const link = async () => {
    if (!server) return;
    setBusy(true);
    setError(null);
    try {
      // The server's own fields go back unchanged; only this project's part is new.
      const { projects: _p, waiting: _w, ...base } = server;
      const res = await remoteApi.save(project.path, {
        ...base,
        // No folder: the home folder, with nothing to deploy or tail there.
        remotePath: folder.trim(),
        deploySteps: hasFolder ? steps.split("\n") : [],
        logFile: hasFolder ? logFile.trim() : "",
      });
      onLinked(res.server);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="dialog remote-form link-form" role="dialog" aria-modal="true" aria-labelledby="lf-title">
        <DialogClose onClose={() => onClose()} disabled={busy} />
        <div className="rf-head">
          <div className={`dialog-icon env-${server?.color ?? "blue"}`}>
            <Cloud size={20} />
          </div>
          <div>
            <h2 id="lf-title">Add a server to {project.name}</h2>
            <p className="muted">Pick one of your saved servers, then tell Bauxite where {project.name} lives on it.</p>
          </div>
        </div>

        {choices.length > 1 && (
          <label className="link-search">
            <Search size={14} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && shown.length === 1) pick(shown[0].id);
              }}
              placeholder="Search by name, address or project"
              aria-label="Search servers"
              spellCheck={false}
              autoFocus
            />
          </label>
        )}

        <div className="link-choices" role="radiogroup" aria-label="Server">
          {!q && (
            <button type="button" className="link-choice new" onClick={onNew}>
              <Plus size={15} />
              <span className="link-choice-text">
                <span className="link-choice-name">New server</span>
                <span className="link-choice-sub">One that isn't saved yet</span>
              </span>
            </button>
          )}
          {shown.map((c) => (
            <button
              key={c.id}
              type="button"
              role="radio"
              aria-checked={picked === c.id}
              className={`link-choice env-${c.color} ${picked === c.id ? "on" : ""}`}
              onClick={() => pick(c.id)}
            >
              <span className="env-dot" />
              <span className="link-choice-text">
                <span className="link-choice-name">
                  {c.label}
                  {c.os && <span className="server-os">{osShort(c.os)}</span>}
                </span>
                <span className="link-choice-sub">
                  {c.user}@{c.host}
                  {c.port !== 22 ? `:${c.port}` : ""}
                  {c.projects.length > 0 && <> · {c.projects.map(baseName).join(", ")}</>}
                </span>
              </span>
              {picked === c.id && <Check size={15} />}
            </button>
          ))}
          {q && shown.length === 0 && (
            <div className="link-none">
              No saved server matches “{query.trim()}”.{" "}
              <button type="button" className="linkish" onClick={onNew}>
                Add a new server
              </button>
            </div>
          )}
        </div>

        {server && (
          <>
            <label>
              <span className="rf-label-row">
                {project.name}'s folder on {server.label}
                <span className="hint">Optional</span>
              </span>
              <input
                value={folder}
                onChange={(e) => {
                  setFolder(e.target.value);
                  setFolderTouched(true);
                }}
                placeholder={home}
                spellCheck={false}
                autoFocus
              />
              <span className="hint">
                {hasFolder
                  ? "Terminals open here, and Deploy runs here."
                  : `Empty for a whole-server login: terminals and files open in the home folder, ${home}.`}
              </span>
            </label>
            {hasFolder && (
            <details className="rf-more" open={steps !== ""}>
              <summary>Deploy and logs</summary>
              <label>
                <span className="rf-label-row">
                  Deploy steps, one command per line, run in the project folder
                  <button type="button" className="linkish" onClick={() => remoteApi.defaultSteps(project.hasOctane, project.hasHorizon).then((d) => setSteps(d.join("\n")))}>
                    Use Laravel steps
                  </button>
                </span>
                <textarea value={steps} onChange={(e) => setSteps(e.target.value)} rows={5} spellCheck={false} placeholder="git pull --ff-only" />
              </label>
              <label>
                Log file
                <input value={logFile} onChange={(e) => setLogFile(e.target.value)} placeholder="storage/logs/laravel.log" spellCheck={false} />
              </label>
            </details>
            )}
          </>
        )}

        {error && <div className="banner error">{error}</div>}

        <div className="dialog-actions">
          <span className="spacer" />
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={link} disabled={busy || !server}>
            {busy ? (
              <>
                <span className="spinner light" /> Adding…
              </>
            ) : (
              "Add and connect"
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
