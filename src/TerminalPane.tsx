import { api, Project } from "./api";
import CommandBar from "./CommandBar";
import { presetsFor } from "./commands";
import { Check, Refresh, Server } from "./icons";
import { useShell } from "./useShell";

/** A login shell in the machine, opened in the project folder. */
export default function TerminalPane({
  machine,
  project,
  active,
  favorites,
  favoritesScope,
  onFavorites,
  fontSize,
  lineHeight,
}: {
  fontSize: number;
  lineHeight: number;
  machine: string;
  project: Project;
  active: boolean;
  favorites: string[];
  /** Who shares the favorites: "Laravel" → every Laravel project. */
  favoritesScope: string;
  onFavorites: (list: string[]) => Promise<void>;
}) {
  const path = project.path;
  const { host, state, error, copied, runCommand, restart } = useShell({
    open: (cols, rows) => api.termOpen(machine, path, cols, rows),
    key: `${machine}\n${path}`,
    active,
    fontSize,
    lineHeight,
  });

  // The folder as the machine sees it: the Mac is mounted at /mnt/mac inside OrbStack.
  const linuxPath = path.startsWith("/mnt/mac/") ? path : `/mnt/mac${path}`;

  return (
    <div className={`console ${state}`}>
      <CommandBar
        groups={presetsFor(project)}
        favorites={favorites}
        favoritesScope={favoritesScope}
        onFavorites={onFavorites}
        run={runCommand}
        disabled={state !== "open"}
        status={
          <span className="console-state">
            <span className="console-dot" />
            {state === "starting" ? (
              <>Opening a Linux shell in {machine}…</>
            ) : state === "open" ? (
              <>
                <span className="console-machine" title={`Linux shell inside the OrbStack machine ${machine}`}>
                  <Server size={13} /> {machine}
                </span>
                <span className="console-path" title={linuxPath}>{linuxPath}</span>
              </>
            ) : (
              <>Shell ended</>
            )}
          </span>
        }
        extra={
          <>
          <span className={`copied ${copied ? "show" : ""}`} aria-live="polite">
            {copied && (
              <>
                <Check size={13} /> Copied
              </>
            )}
          </span>
          {state === "ended" && (
            <button className="cbtn" onClick={restart}>
              <Refresh size={14} /> New shell
            </button>
          )}
          </>
        }
      />
      {error && <div className="console-error">{error}</div>}
      <div className="term" ref={host} />
    </div>
  );
}
