import { useCallback, useEffect, useState } from "react";
import { errorText, Project } from "./api";
import { Cloud, Folder, Gear, Logs, Plus, Rocket, TerminalIcon } from "./icons";
import RemoteDeploy from "./RemoteDeploy";
import RemoteFiles from "./RemoteFiles";
import RemoteLogs from "./RemoteLogs";
import RemoteServerForm from "./RemoteServerForm";
import RemoteTerminal from "./RemoteTerminal";
import { remoteApi, RemoteServer } from "./remoteApi";

type Sub = "terminal" | "files" | "deploy" | "logs";
const SUBS: { id: Sub; label: string; icon: typeof TerminalIcon }[] = [
  { id: "terminal", label: "Terminal", icon: TerminalIcon },
  { id: "files", label: "Files", icon: Folder },
  { id: "deploy", label: "Deploy", icon: Rocket },
  { id: "logs", label: "Logs", icon: Logs },
];

type HostKeyAsk = { server: RemoteServer; fingerprint: string; algorithm: string; retry: () => void };

const lastKey = (path: string) => `bauxite.remote.${path}`;

/** The project's servers: pick one, then work on it through SSH. */
export default function RemotePane({
  project,
  active,
  fontSize,
  lineHeight,
  onConnected,
}: {
  project: Project;
  active: boolean;
  fontSize: number;
  lineHeight: number;
  /** Some remote terminal of this project is connected. */
  onConnected: (on: boolean) => void;
}) {
  const [servers, setServers] = useState<RemoteServer[] | null>(null);
  const [current, setCurrent] = useState<string | null>(() => localStorage.getItem(lastKey(project.path)));
  const [sub, setSub] = useState<Sub>("terminal");
  // Every server and sub-tab opened so far stays mounted, so shells and transfers survive switching.
  const [seen, setSeen] = useState<Record<string, Sub[]>>({});
  const [form, setForm] = useState<{ server: RemoteServer | null } | null>(null);
  const [hostKey, setHostKey] = useState<HostKeyAsk | null>(null);
  const [trustError, setTrustError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    remoteApi.servers(project.path).then(setServers).catch((e) => setError(errorText(e)));
  }, [project.path]);

  const server = servers?.find((s) => s.id === current) ?? servers?.[0] ?? null;

  useEffect(() => {
    if (!server) return;
    localStorage.setItem(lastKey(project.path), server.id);
    setSeen((s) => (s[server.id]?.includes(sub) ? s : { ...s, [server.id]: [...(s[server.id] ?? []), sub] }));
  }, [server?.id, sub, project.path]);

  useEffect(() => onConnected(Object.values(open).some(Boolean)), [open, onConnected]);

  const askHostKey = useCallback(
    (srv: RemoteServer) => (fingerprint: string, algorithm: string, retry: () => void) => {
      setTrustError(null);
      setHostKey((h) => h ?? { server: srv, fingerprint, algorithm, retry });
    },
    [],
  );

  const trust = async () => {
    if (!hostKey) return;
    try {
      await remoteApi.trustHost(project.path, hostKey.server.id, hostKey.fingerprint);
      const retry = hostKey.retry;
      setHostKey(null);
      retry();
    } catch (e) {
      setTrustError(errorText(e));
    }
  };

  if (servers === null) {
    return error ? <div className="banner error">{error}</div> : <div className="remote-loading"><span className="spinner" /></div>;
  }

  const formModal = form && (
    <RemoteServerForm
      project={project}
      server={form.server}
      onClose={() => setForm(null)}
      onSaved={(s, list) => {
        setServers(list);
        setCurrent(s.id);
      }}
      onDeleted={(list) => {
        setServers(list);
        setForm(null);
        setCurrent(list[0]?.id ?? null);
      }}
    />
  );

  if (servers.length === 0 || !server) {
    return (
      <>
        <div className="empty remote-empty">
          <Cloud size={30} />
          <h2>Connect {project.name} to its server</h2>
          <p className="muted">
            Add the server it runs on to open a terminal there, browse and upload files, deploy, and follow its logs.
            You can add more than one, like Production and Staging.
          </p>
          <button className="btn primary" onClick={() => setForm({ server: null })}>
            <Plus size={15} /> Add a server
          </button>
        </div>
        {formModal}
      </>
    );
  }

  return (
    <div className="remote">
      <div className="remote-bar">
        <div className="servers" role="tablist" aria-label="Servers">
          {servers.map((s) => (
            <button
              key={s.id}
              role="tab"
              aria-selected={s.id === server.id}
              className={`server-pill env-${s.color} ${s.id === server.id ? "on" : ""}`}
              onClick={() => setCurrent(s.id)}
              onDoubleClick={() => setForm({ server: s })}
              title={`${s.user}@${s.host}:${s.port}, ${s.remotePath}`}
            >
              <span className="env-dot" />
              <span className="server-label">{s.label}</span>
              <span className="server-host">{s.host}</span>
              {open[s.id] && <span className="pulse" title="Terminal connected" />}
            </button>
          ))}
          <button className="server-add" onClick={() => setForm({ server: null })} title="Add a server">
            <Plus size={15} />
          </button>
        </div>
        <span className="spacer" />
        <div className="seg small" role="tablist">
          {SUBS.map((t) => (
            <button key={t.id} role="tab" aria-selected={sub === t.id} className={sub === t.id ? "on" : ""} onClick={() => setSub(t.id)}>
              <t.icon size={14} /> {t.label}
            </button>
          ))}
        </div>
        <button className="btn icon ghost" title={`Edit ${server.label}`} onClick={() => setForm({ server })}>
          <Gear size={15} />
        </button>
      </div>

      {servers.map((s) => {
        const subs = seen[s.id] ?? [];
        const here = s.id === server.id;
        const shown = (t: Sub) => here && sub === t;
        const onHostKey = askHostKey(s);
        return (
          <div key={s.id} className="remote-body" hidden={!here}>
            {subs.includes("terminal") && (
              <div className="remote-panel panel-terminal" hidden={!shown("terminal")}>
                <RemoteTerminal
                  project={project}
                  server={s}
                  active={active && shown("terminal")}
                  fontSize={fontSize}
                  lineHeight={lineHeight}
                  onHostKey={onHostKey}
                  onState={(on) => setOpen((o) => (o[s.id] === on ? o : { ...o, [s.id]: on }))}
                />
              </div>
            )}
            {subs.includes("files") && (
              <div className="remote-panel" hidden={!shown("files")}>
                <RemoteFiles project={project} server={s} active={active && shown("files")} onHostKey={onHostKey} />
              </div>
            )}
            {subs.includes("deploy") && (
              <div className="remote-panel" hidden={!shown("deploy")}>
                <RemoteDeploy
                  project={project}
                  server={s}
                  active={active && shown("deploy")}
                  fontSize={fontSize}
                  lineHeight={lineHeight}
                  onEdit={() => setForm({ server: s })}
                  onHostKey={onHostKey}
                />
              </div>
            )}
            {subs.includes("logs") && (
              <div className="remote-panel panel-terminal" hidden={!shown("logs")}>
                <RemoteLogs
                  project={project}
                  server={s}
                  active={active && shown("logs")}
                  fontSize={fontSize}
                  lineHeight={lineHeight}
                  onEdit={() => setForm({ server: s })}
                  onHostKey={onHostKey}
                />
              </div>
            )}
          </div>
        );
      })}

      {hostKey && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setHostKey(null)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="hk-title">
            <div className={`dialog-icon env-${hostKey.server.color}`}>
              <Cloud size={20} />
            </div>
            <h2 id="hk-title">Trust {hostKey.server.host}?</h2>
            <p className="muted">
              This is the first connection to this server. Check that its {hostKey.algorithm} fingerprint matches before
              trusting it. Bauxite saves it to ~/.ssh/known_hosts and warns you if it ever changes.
            </p>
            <code className="fingerprint">{hostKey.fingerprint}</code>
            {trustError && <div className="banner error">{trustError}</div>}
            <div className="dialog-actions">
              <button className="btn" onClick={() => setHostKey(null)}>
                Cancel
              </button>
              <button className="btn primary" autoFocus onClick={trust}>
                Trust and connect
              </button>
            </div>
          </div>
        </div>
      )}
      {formModal}
    </div>
  );
}
