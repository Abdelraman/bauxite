import { useEffect, useRef } from "react";
import { errorText } from "./api";
import { Check, Cloud, Refresh } from "./icons";
import { REMOTE_IO, remoteApi, RemoteServer, unknownHostKey } from "./remoteApi";
import { remoteSlab, remoteTheme } from "./remoteTheme";
import { useShell } from "./useShell";

/** An SSH shell on the server, opened in the project's folder there. No one-click commands: nothing runs on a live server by a stray click. */
export default function RemoteTerminal({
  project,
  server,
  active,
  fontSize,
  lineHeight,
  onHostKey,
  onState,
}: {
  /** The project (its path), or { path: "" } on the Servers page. */
  project: { path: string };
  server: RemoteServer;
  active: boolean;
  fontSize: number;
  lineHeight: number;
  /** The server's host key isn't trusted yet: ask, then call `retry`. */
  onHostKey: (fingerprint: string, algorithm: string, retry: () => void) => void;
  onState?: (open: boolean) => void;
}) {
  const restartRef = useRef<() => void>(() => {});
  const { host, state, error, copied, restart } = useShell({
    io: REMOTE_IO,
    suggestFor: server.id,
    theme: remoteTheme(server),
    endedText: "disconnected",
    open: async (cols, rows) => {
      try {
        return await remoteApi.shellOpen(project.path, server.id, cols, rows);
      } catch (e) {
        const msg = errorText(e);
        const hk = unknownHostKey(msg);
        if (hk) {
          onHostKey(hk.fingerprint, hk.algorithm, () => restartRef.current());
          throw new Error(`Waiting for you to trust ${server.host}'s host key.`);
        }
        throw e;
      }
    },
    // Reconnect when the server's connection settings change.
    key: `${server.id}\n${server.host}:${server.port}\n${server.user}\n${server.auth}\n${server.keyPath}\n${server.remotePath}`,
    active,
    fontSize,
    lineHeight,
  });
  restartRef.current = restart;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  useEffect(() => onStateRef.current?.(state === "open"), [state]);

  const slab = remoteSlab(server);
  return (
    <div className={`console ${slab.className} ${state}`} style={slab.style}>
      <div className="console-head">
        <span className="console-state">
          <span className="console-dot" />
          {state === "starting" ? (
            <>Connecting to {server.user}@{server.host}…</>
          ) : state === "open" ? (
            <>
              <span className="console-machine" title={`SSH to ${server.user}@${server.host}:${server.port}`}>
                <Cloud size={13} /> {server.user}@{server.host}
              </span>
              <span className="console-path" title={server.remotePath}>{server.remotePath}</span>
            </>
          ) : (
            <>Disconnected from {server.host}</>
          )}
        </span>
        <span className="spacer" />
        <span className={`copied ${copied ? "show" : ""}`} aria-live="polite">
          {copied && (
            <>
              <Check size={13} /> Copied
            </>
          )}
        </span>
        <span className="console-env">{server.label}</span>
        {state === "ended" && (
          <button className="cbtn" onClick={restart}>
            <Refresh size={14} /> Reconnect
          </button>
        )}
      </div>
      {error && <div className="console-error">{error}</div>}
      <div className="term" ref={host} />
    </div>
  );
}
