import { ReactNode, useEffect, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { api, BackupDone, BackupExported, BackupGroups, BackupInfo, BackupPreview, errorText, Settings } from "./api";
import DialogClose from "./DialogClose";
import { Check, Download, Key, Upload } from "./icons";
import { SERVERS_CHANGED } from "./remoteApi";
import { ServerPlan, summary, useEscape, WAIT } from "./serverPlan";

const FILTERS = [{ name: "Bauxite backup", extensions: ["bauxite"] }];
// Servers-only exports (.bxs) and Termy's (.json) open here too.
const IMPORT_FILTERS = [{ name: "Bauxite backup", extensions: ["bauxite", "bxs", "json"] }];

type Group = keyof BackupGroups;
const GROUPS: { id: Group; name: string }[] = [
  { id: "appearance", name: "Appearance and terminal" },
  { id: "behavior", name: "Behavior" },
  { id: "favorites", name: "Favorite commands" },
  { id: "services", name: "Auto-start per project" },
  { id: "workspace", name: "Projects folder and machine" },
  { id: "servers", name: "Servers" },
];
const ALL: BackupGroups = { appearance: true, behavior: true, favorites: true, services: true, servers: true, workspace: true };

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Everything Bauxite knows, to one encrypted file and back. */
export default function BackupSettings({ onSettings }: { onSettings: (s: Settings) => void }) {
  const [dialog, setDialog] = useState<"export" | "import" | null>(null);
  const close = () => setDialog(null);
  return (
    <>
      <h3 className="list-title">Backup</h3>
      <div className="setting-card">
        <div className="setting">
          <div className="setting-text">
            <div className="setting-name">Move to another Mac, or keep a copy</div>
            <p className="setting-sub">
              Your settings, favorite commands, and servers with their passwords, in one file encrypted with a password you choose.
            </p>
          </div>
          <div className="actions" style={{ flexWrap: "nowrap", flexShrink: 0 }}>
            <button className="btn" onClick={() => setDialog("import")}>
              <Download size={15} /> Import…
            </button>
            <button className="btn" onClick={() => setDialog("export")}>
              <Upload size={15} /> Export…
            </button>
          </div>
        </div>
      </div>
      {dialog === "export" && <ExportDialog onClose={close} />}
      {dialog === "import" && <ImportDialog onClose={close} onSettings={onSettings} />}
    </>
  );
}

function GroupRow({
  name,
  on,
  disabled = false,
  nested = false,
  onChange,
  children,
}: {
  name: string;
  on: boolean;
  disabled?: boolean;
  nested?: boolean;
  onChange: (on: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className={`transfer-row backup-row ${nested ? "nested" : ""}`}>
      <span className="transfer-main">
        <span className="transfer-title">{name}</span>
        <span className="transfer-sub">{children}</span>
      </span>
      <span className="switch">
        <input type="checkbox" aria-label={name} checked={on && !disabled} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <span className="switch-track" aria-hidden />
      </span>
    </label>
  );
}

function ExportDialog({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<BackupInfo | null>(null);
  const [include, setInclude] = useState(ALL);
  const [keys, setKeys] = useState(false);
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<(BackupExported & { file: string }) | null>(null);
  useEscape(onClose, busy);

  useEffect(() => {
    api.backupInfo().then(setInfo).catch((e) => setError(errorText(e)));
  }, []);

  const empty: Partial<Record<Group, boolean>> = info
    ? { favorites: !info.favorites, services: !info.services, servers: !info.servers }
    : {};
  const chosen = Object.fromEntries(GROUPS.map(({ id }) => [id, include[id] && !empty[id]])) as BackupGroups;
  const withKeys = keys && chosen.servers;
  const short = password.length > 0 && password.length < 8;
  const mismatch = again.length > 0 && again !== password;
  const ready = !!info && password.length >= 8 && again === password && Object.values(chosen).some(Boolean);

  const go = async () => {
    if (!ready || busy) return;
    setError(null);
    const now = new Date();
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
    const file = await save({ title: "Export backup", defaultPath: `bauxite-backup-${day}.bauxite`, filters: FILTERS });
    if (!file) return;
    setBusy(true);
    try {
      setDone({ ...(await api.backupExport(file, password, chosen, withKeys)), file });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const detail = (id: Group, i: BackupInfo): string => {
    switch (id) {
      case "appearance":
        return "Theme, text sizes, line height and server colors";
      case "behavior":
        return "Starting services, config caching and automatic updates";
      case "favorites":
        return i.favorites ? count(i.favorites, "command") : "None yet";
      case "services":
        return i.services ? `Services turned on or off in ${count(i.services, "project")}` : "None changed yet";
      case "servers":
        return i.servers
          ? `${count(i.servers, "server")} with saved passwords and keys, and each project's folder, deploy steps and log`
          : "None yet";
      case "workspace":
        return [i.projectsDir, i.machine].filter(Boolean).join(" and ") || "None chosen yet";
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="dialog transfer-dialog import" role="dialog" aria-modal="true" aria-labelledby="bx-title">
        <DialogClose onClose={() => onClose()} disabled={busy} />
        <div className="rf-head">
          <div className="dialog-icon env-blue">
            <Upload size={20} />
          </div>
          <div>
            <h2 id="bx-title">Export backup</h2>
            <p className="muted">Choose what goes in the file.</p>
          </div>
        </div>
        {done ? (
          <>
            <div className="rf-check ok">
              <Check size={15} />
              <span>
                Backup saved{done.servers > 0 && `, with ${count(done.servers, "server")}`}
                {done.keys > 0 && ` and the keys of ${count(done.keys, "server")}`}.
                <br />
                <span className="muted transfer-file">{done.file}</span>
              </span>
            </div>
            {done.unreadKeys.length > 0 && (
              <div className="rf-check warn">
                <Key size={15} />
                <span>These key files couldn't be read, so they aren't in the backup: {done.unreadKeys.join(", ")}</span>
              </div>
            )}
            <p className="muted">
              On the other Mac, open Settings, choose Import under Backup and enter the same password. Without the password the file can't be
              opened.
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
            {info && (
              <div className="transfer-list">
                {GROUPS.map(({ id, name }) => (
                  <GroupRow key={id} name={name} on={include[id]} disabled={empty[id]} onChange={(on) => setInclude((v) => ({ ...v, [id]: on }))}>
                    {detail(id, info)}
                  </GroupRow>
                ))}
                {chosen.servers && info.keyFiles.length > 0 && (
                  <GroupRow nested name="Include SSH key files" on={keys} onChange={setKeys}>
                    {info.keyFiles.join(", ")}. Without them, copy the files to the other Mac yourself.
                  </GroupRow>
                )}
              </div>
            )}
            {chosen.servers && !!info?.agentServers && (
              <p className="hint">
                {count(info.agentServers, "server")} {info.agentServers === 1 ? "signs" : "sign"} in with your SSH agent or default keys in ~/.ssh.
                Those keys aren't exported.
              </p>
            )}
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
            {chosen.servers && (
              <p className="hint transfer-note">
                <Key size={12} /> macOS may ask for your login password to let Bauxite read the saved passwords and keys.
              </p>
            )}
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

function ImportDialog({ onClose, onSettings }: { onClose: () => void; onSettings: (s: Settings) => void }) {
  const [file, setFile] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [plan, setPlan] = useState<BackupPreview | null>(null);
  const [include, setInclude] = useState(ALL);
  const [replace, setReplace] = useState<Record<string, boolean>>({});
  const [map, setMap] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<BackupDone | null>(null);
  useEscape(onClose, busy);

  const pick = async () => {
    const f = await open({ title: "Import backup", multiple: false, directory: false, filters: IMPORT_FILTERS });
    if (typeof f === "string") {
      setFile(f);
      setError(null);
    }
  };

  // The projects folder decides which projects are found, so switching it looks again.
  const preview = async (groups: BackupGroups) => {
    if (!file || !password || busy) return;
    setBusy(true);
    setError(null);
    try {
      setPlan(await api.backupPreview(file, password, groups.workspace));
      setInclude(groups);
      setMap({});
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
      const got = await api.backupImport(file, password, include, ids, chosen);
      onSettings(got.settings);
      if (got.servers) window.dispatchEvent(new Event(SERVERS_CHANGED));
      setDone(got);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const toDomains = () => {
    onClose();
    document.getElementById("local-domains")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const inFile = plan ? GROUPS.filter(({ id }) => plan[id]) : [];

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="dialog transfer-dialog import" role="dialog" aria-modal="true" aria-labelledby="bi-title">
        <DialogClose onClose={() => onClose()} disabled={busy} />
        <div className="rf-head">
          <div className="dialog-icon env-blue">
            <Download size={20} />
          </div>
          <div>
            <h2 id="bi-title">Import backup</h2>
            <p className="muted">{plan && !done ? "Choose what to bring in. Nothing you have is deleted." : "From a file exported by Bauxite."}</p>
          </div>
        </div>

        {done ? (
          <>
            <div className="rf-check ok">
              <Check size={15} />
              <span>
                Import finished.
                {done.servers && (
                  <>
                    <br />
                    <span className="muted">Servers: {summary(done.servers)}</span>
                  </>
                )}
              </span>
            </div>
            {done.sites && (
              <p className="muted">
                The other Mac used .test domains. This one needs its own certificate and DNS, so set them up under Local domains.
              </p>
            )}
            <div className="dialog-actions">
              <span className="spacer" />
              {done.sites && (
                <button className="btn" onClick={toDomains}>
                  Go to Local domains
                </button>
              )}
              <button className="btn primary" autoFocus onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : !plan ? (
          <>
            <div className="transfer-pick">
              <span className={`transfer-file ${file ? "" : "muted"}`} title={file ?? ""}>
                {file?.split("/").pop() ?? "No file chosen"}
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
                  onKeyDown={(e) => e.key === "Enter" && preview(ALL)}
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
              <button className="btn primary" onClick={() => preview(ALL)} disabled={busy || !file || !password}>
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
            <div className="transfer-list">
              {inFile.map(({ id, name }) => (
                <GroupRow
                  key={id}
                  name={name}
                  on={include[id]}
                  disabled={busy}
                  onChange={(on) => {
                    const next = { ...include, [id]: on };
                    if (id === "workspace") preview(next);
                    else setInclude(next);
                  }}
                >
                  <PlanDetail id={id} plan={plan} />
                </GroupRow>
              ))}
            </div>
            {plan.servers && include.servers && (
              <ServerPlan plan={plan.servers} projects={plan.projects} replace={replace} setReplace={setReplace} map={map} setMap={setMap} />
            )}
            {error && <div className="banner error">{error}</div>}
            <div className="dialog-actions">
              <button className="btn ghost" onClick={() => setPlan(null)} disabled={busy}>
                Back
              </button>
              <span className="spacer" />
              <button className="btn" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button className="btn primary" onClick={go} disabled={busy || !inFile.some(({ id }) => include[id])}>
                {busy ? (
                  <>
                    <span className="spinner light" /> Working…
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

function PlanDetail({ id, plan }: { id: Group; plan: BackupPreview }) {
  const same = <>Same as here</>;
  switch (id) {
    case "appearance":
    case "behavior": {
      const list = plan[id] ?? [];
      if (!list.length) return same;
      return (
        <span className="backup-changes">
          {list.map((c) => (
            <span key={c.name}>
              {c.name}: {c.from} → <b>{c.to}</b>
            </span>
          ))}
        </span>
      );
    }
    case "favorites": {
      const list = plan.favorites ?? [];
      if (!list.length) return <>You already have them all</>;
      return (
        <>
          Adds {count(list.length, "command")}: <span className="backup-cmd">{list.slice(0, 3).join(", ")}</span>
          {list.length > 3 && ` and ${list.length - 3} more`}
        </>
      );
    }
    case "services":
      return plan.services?.length ? <>Changes {plan.services.join(", ")}</> : same;
    case "servers": {
      const s = plan.servers?.servers ?? [];
      const here = s.filter((x) => x.existing).length;
      return (
        <>
          {s.length - here} new, {here} already here
        </>
      );
    }
    case "workspace": {
      const w = plan.workspace!;
      return (
        <>
          {w.projectsDir && (w.folderFound ? <>Folder: {w.projectsDir}. </> : <>{w.projectsDir} isn't on this Mac, so your folder stays. </>)}
          {w.machine &&
            (w.machineFound ? <>Machine: {w.machine}.</> : <>Machine “{w.machine}” isn't here or OrbStack isn't running, so yours stays.</>)}
          {!w.projectsDir && !w.machine && <>None chosen in the file</>}
        </>
      );
    }
  }
}
