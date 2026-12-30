import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { errorText } from "./api";
import { Logs, Pencil, Play, Stop, Trash } from "./icons";
import { remoteApi, RemoteServer, TailEnd, TailOutput, unknownHostKey } from "./remoteApi";
import { useRemoteLook } from "./remoteTheme";
import { Copied } from "./copySelect";
import { useLogTerm } from "./useLogTerm";

type Props = {
  /** The project (its path), or { path: "" } on the Servers page. */
  project: { path: string };
  server: RemoteServer;
  active: boolean;
  fontSize: number;
  lineHeight: number;
  onEdit: () => void;
  onHostKey: (fingerprint: string, algorithm: string, retry: () => void) => void;
};

/** Follows the server's log file (`tail -F`) while the tab is open. */
export default function RemoteLogs(props: Props) {
  if (!props.server.logFile) {
    return (
      <div className="empty">
        <Logs size={28} />
        <h2>No log file set</h2>
        <p className="muted">Choose a file to follow, like storage/logs/laravel.log.</p>
        <button className="btn primary" onClick={props.onEdit}>
          <Pencil size={14} /> Set log file
        </button>
      </div>
    );
  }
  return <LogFollower {...props} />;
}

function LogFollower({
  project,
  server,
  active,
  fontSize,
  lineHeight,
  onHostKey,
}: Props) {
  const [following, setFollowing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { theme, slab } = useRemoteLook(server);
  const log = useLogTerm({ active, fontSize, lineHeight, nowrap: true, theme });
  const file = server.logFile;
  const fullPath = !file ? "" : file.startsWith("/") || file.startsWith("~") ? file : `${server.remotePath.replace(/\/$/, "")}/${file}`;

  useEffect(() => {
    const unOut = listen<TailOutput>("remote-tail", ({ payload }) => payload.serverId === server.id && payload.project === server.project && log.write(payload.data));
    const unEnd = listen<TailEnd>("remote-tail-end", ({ payload }) => {
      if (payload.serverId !== server.id || payload.project !== server.project) return;
      setFollowing(false);
      if (payload.error) setError(payload.error);
    });
    return () => {
      unOut.then((f) => f());
      unEnd.then((f) => f());
      remoteApi.tailStop(project.path, server.id).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id]);

  const start = async (again = true): Promise<void> => {
    setError(null);
    log.clear();
    try {
      await remoteApi.tailStart(project.path, server.id);
      setFollowing(true);
    } catch (e) {
      const msg = errorText(e);
      // The previous tail is still winding down after a Stop: try once more.
      if (msg === "Already running") {
        if (again) {
          await new Promise((r) => setTimeout(r, 400));
          return start(false);
        }
        // Still streaming (e.g. started twice): it's following, nothing went wrong.
        setFollowing(true);
        return;
      }
      const hk = unknownHostKey(msg);
      if (hk) onHostKey(hk.fingerprint, hk.algorithm, () => start());
      else setError(msg);
    }
  };

  // Follow while the tab is open; stop when leaving it so nothing streams in the background.
  useEffect(() => {
    if (!file) return;
    if (active) start();
    else remoteApi.tailStop(project.path, server.id).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, file, server.id]);

  return (
    <div className={`console log-console ${slab.className} ${following ? "open" : "ended"}`} style={slab.style}>
      <div className="console-head">
        <span className="console-state">
          <span className="console-dot" />
          {following ? "Following" : "Stopped"}
          <span className="console-path" title={fullPath}>{fullPath}</span>
        </span>
        <span className="spacer" />
        <Copied show={log.copied} />
        <span className="console-env">{server.label}</span>
        <button className="cbtn" onClick={() => log.clear()} title="Clear">
          <Trash size={14} /> Clear
        </button>
        {following ? (
          <button className="cbtn" onClick={() => remoteApi.tailStop(project.path, server.id)}>
            <Stop size={14} /> Stop
          </button>
        ) : (
          <button className="cbtn" onClick={() => start()}>
            <Play size={14} /> Follow
          </button>
        )}
      </div>
      {error && <div className="console-error">{error}</div>}
      <div className="term" ref={log.host} />
    </div>
  );
}
