import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, Project } from "./api";
import { ChevronLeft, Cloud, Folder, Gear, Key, Logs, Plus, Rocket, TerminalIcon } from "./icons";
import RemoteDeploy from "./RemoteDeploy";
import RemoteFiles from "./RemoteFiles";
import RemoteLogs from "./RemoteLogs";
import RemoteServerForm from "./RemoteServerForm";
import RemoteTerminal from "./RemoteTerminal";
import { osShort, remoteApi, RemoteServer } from "./remoteApi";

type Sub = "terminal" | "files" | "deploy" | "logs";
const SUBS: { id: Sub; label: string; icon: typeof TerminalIcon }[] = [
  { id: "terminal", label: "Terminal", icon: TerminalIcon },
  { id: "files", label: "Files", icon: Folder },
  { id: "deploy", label: "Deploy", icon: Rocket },
  { id: "logs", label: "Logs", icon: Logs },
];

type HostKeyAsk = { server: RemoteServer; fingerprint: string; algorithm: string; retry: () => void };

const AUTH_LABEL = { agent: "SSH keys", key: "Key file", password: "Password" } as const;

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
  // Nothing connects until a server is picked from the list.
  const [current, setCurrent] = useState<string | null>(null);
  const [sub, setSub] = useState<Sub>("terminal");
  // Every server and sub-tab opened so far stays mounted, so shells and transfers survive switching.
  const [seen, setSeen] = useState<Record<string, Sub[]>>({});
  const [form, setForm] = useState<{ server: RemoteServer | null } | null>(null);
  const [hostKey, setHostKey] = useState<HostKeyAsk | null>(null);
  const [trustError, setTrustError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // Open servers, in the order they were opened: the tabs in the bar.
  const [order, setOrder] = useState<string[]>([]);
  // A red server waiting for "Connect" in the confirm dialog.
  const [confirmConnect, setConfirmConnect] = useState<RemoteServer | null>(null);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    remoteApi.servers(project.path).then(setServers).catch((e) => setError(errorText(e)));
  }, [project.path]);

  const server = servers?.find((s) => s.id === current) ?? null;

  useEffect(() => {
    if (!server) return;
    setSeen((s) => (s[server.id]?.includes(sub) ? s : { ...s, [server.id]: [...(s[server.id] ?? []), sub] }));
  }, [server?.id, sub]);

  const connect = (id: string) => {
    setMenu(false);
    setCurrent(id);
    setOrder((o) => (o.includes(id) ? o : [...o, id]));
    setSub((t) => (seen[id] ? t : "terminal"));
  };

  /** Every way of opening a server goes through here: red servers ask first (unless already open). */
  const requestConnect = (id: string) => {
    const s = servers?.find((x) => x.id === id);
    if (!s) return;
    if (s.color === "red" && !order.includes(id)) {
      setMenu(false);
      setConfirmConnect(s);
    } else connect(id);
  };

  /** Closes the server's terminals, file browser and log tail, and its SSH connection. */
  const disconnect = (id: string) => {
    setSeen(({ [id]: _, ...rest }) => rest);
    setOpen(({ [id]: _, ...rest }) => rest);
    const left = order.filter((x) => x !== id);
    setOrder(left);
    // Closing the tab on screen moves to its neighbour, or back to the list.
    if (current === id) {
      const i = order.indexOf(id);
      setCurrent(left[Math.min(i, left.length - 1)] ?? null);
    }
    remoteApi.disconnect(id).catch(() => {});
  };

  useEffect(() => {
    if (!confirmConnect) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setConfirmConnect(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmConnect]);

  // The + menu closes on a click outside it or Esc.
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setMenu(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  useEffect(() => onConnected(Object.values(open).some(Boolean)), [open, onConnected]);

  // Once a server's terminal is connected, read what system it runs (once per session; kept in remotes.json).
  const osChecked = useRef(new Set<string>());
  useEffect(() => {
    for (const [id, on] of Object.entries(open)) {
      if (!on || osChecked.current.has(id)) continue;
      osChecked.current.add(id);
      remoteApi
        .detectOs(project.path, id)
        .then(setServers)
        .catch(() => osChecked.current.delete(id));
    }
  }, [open, project.path]);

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
      onSaved={(_, list) => setServers(list)}
      onDeleted={(list) => {
        const gone = form?.server?.id;
        setServers(list);
        setForm(null);
        if (gone) disconnect(gone);
      }}
    />
  );

  if (servers.length === 0) {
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
      {server ? (
      <div className="remote-bar">
        <button className="btn ghost back-servers" onClick={() => setCurrent(null)} title="All servers">
          <ChevronLeft size={15} /> Servers
        </button>
        <div className="servers" role="tablist" aria-label="Open servers">
          {order
            .map((id) => servers.find((x) => x.id === id))
            .filter((s): s is RemoteServer => !!s)
            .map((s) => (
              <div
                key={s.id}
                role="tab"
                tabIndex={0}
                aria-selected={s.id === server.id}
                className={`server-pill env-${s.color} ${s.id === server.id ? "on" : ""}`}
                onClick={() => setCurrent(s.id)}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setCurrent(s.id)}
                onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && setForm({ server: s })}
                title={`${s.user}@${s.host}:${s.port}, ${s.remotePath}. Double-click to edit.`}
              >
                <span className="env-dot" />
                <span className="server-label">{s.label}</span>
                <span className="server-host">{s.host}</span>
                {open[s.id] && <span className="pulse" title="Terminal connected" />}
                <button className="pill-x" aria-label={`Disconnect ${s.label}`} title={`Disconnect ${s.label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    disconnect(s.id);
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          <div className="server-menu-wrap" ref={menuRef}>
            <button
              className={`server-add ${menu ? "on" : ""}`}
              onClick={() => setMenu((m) => !m)}
              title="Open another server"
              aria-haspopup="menu"
              aria-expanded={menu}
            >
              <Plus size={15} />
            </button>
            {menu && (
              <div className="server-menu" role="menu">
                {servers.filter((s) => !order.includes(s.id)).length > 0 && <div className="server-menu-title">Open another server</div>}
                {servers
                  .filter((s) => !order.includes(s.id))
                  .map((s) => (
                    <button key={s.id} role="menuitem" className={`server-menu-item env-${s.color}`} onClick={() => requestConnect(s.id)}>
                      <span className="env-dot" />
                      <span className="server-menu-text">
                        <span className="server-menu-name">
                          {s.label}
                          {s.color === "red" && <span className="server-menu-tag">Confirms first</span>}
                        </span>
                        <span className="server-menu-sub">
                          <span>
                            {s.user}@{s.host}
                            {s.port !== 22 ? `:${s.port}` : ""}
                          </span>
                          <span className="server-menu-path">{s.remotePath}</span>
                        </span>
                      </span>
                    </button>
                  ))}
                <button
                  role="menuitem"
                  className="server-menu-item add"
                  onClick={() => {
                    setMenu(false);
                    setForm({ server: null });
                  }}
                >
                  <Plus size={14} /> Add a new server…
                </button>
              </div>
            )}
          </div>
        </div>
        <span className="spacer" />
        <div className="seg small" role="tablist">
          {SUBS.map((t) => (
            <button key={t.id} role="tab" aria-selected={sub === t.id} className={sub === t.id ? "on" : ""} onClick={() => setSub(t.id)}>
              <t.icon size={14} /> {t.label}
            </button>
          ))}
        </div>
      </div>
      ) : (
        <div className="server-list">
          <div className="server-list-head">
            <h3>Servers</h3>
            <span className="count">{servers.length}</span>
            <span className="spacer" />
            <button className="btn" onClick={() => setForm({ server: null })}>
              <Plus size={15} /> Add a server
            </button>
          </div>
          <div className="list">
            {servers.map((s) => {
              const live = !!seen[s.id];
              return (
                <div
                  key={s.id}
                  className={`row server-row env-${s.color} ${live ? "connected" : ""}`}
                  title="Double-click to connect"
                  onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && requestConnect(s.id)}
                >
                  <span className="server-mark">
                    <Cloud size={18} />
                  </span>
                  <div className="row-main">
                    <div className="row-title">
                      {s.label}
                      {live && (
                        <span className="server-live">
                          <span className="pulse" /> Connected
                        </span>
                      )}
                    </div>
                    <div className="row-sub server-sub">
                      {s.os && (
                        <span className="server-os" title={s.os.pretty}>
                          {osShort(s.os)}
                        </span>
                      )}
                      <span>
                        {s.user}@{s.host}
                        {s.port !== 22 ? `:${s.port}` : ""}
                      </span>
                      <span className="server-path" title={s.remotePath}>{s.remotePath}</span>
                      <span className="server-auth">
                        <Key size={12} /> {AUTH_LABEL[s.auth]}
                      </span>
                    </div>
                  </div>
                  <div className="actions">
                    <button className="btn icon ghost" title={`Edit ${s.label}`} onClick={() => setForm({ server: s })}>
                      <Gear size={15} />
                    </button>
                    {live && (
                      <button className="btn ghost" onClick={() => disconnect(s.id)}>
                        Disconnect
                      </button>
                    )}
                    <button className={`btn ${live ? "primary" : ""}`} onClick={() => requestConnect(s.id)}>
                      {live ? "Open" : "Connect"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          <p className="hint server-list-hint">Bauxite connects only when you choose Connect or double-click a server. Each server's terminal, files and logs stay open until you disconnect.</p>
        </div>
      )}

      {servers.map((s) => {
        const subs = seen[s.id] ?? [];
        const here = s.id === server?.id;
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
      {confirmConnect && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setConfirmConnect(null)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="cc-title">
            <div className={`dialog-icon env-${confirmConnect.color}`}>
              <Cloud size={20} />
            </div>
            <h2 id="cc-title">Connect to {confirmConnect.label}?</h2>
            <p className="muted">
              Commands you run there act on <strong>{confirmConnect.user}@{confirmConnect.host}
              {confirmConnect.port !== 22 ? `:${confirmConnect.port}` : ""}</strong> in {confirmConnect.remotePath}.
            </p>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setConfirmConnect(null)}>
                Cancel
              </button>
              <button
                className="btn primary"
                autoFocus
                onClick={() => {
                  const id = confirmConnect.id;
                  setConfirmConnect(null);
                  connect(id);
                }}
              >
                Connect
              </button>
            </div>
          </div>
        </div>
      )}
      {formModal}
    </div>
  );
}
