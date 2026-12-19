import { useEffect, useState } from "react";
import { api, AutoKind, AutoService, errorText } from "./api";
import { Activity, Bolt, Broadcast, Clock, Gauge, Layers, Play, Stop } from "./icons";
import { AUTO_META, stopAndWait } from "./autoServices";
import DialogClose from "./DialogClose";

const ICON: Record<AutoKind, typeof Play> = {
  reverb: Broadcast,
  horizon: Layers,
  queue: Layers,
  scheduler: Clock,
  pulse: Activity,
  vite: Bolt,
  octane: Gauge,
};

/** Every service a project's site can start, with one switch each. */
export default function AutostartDialog({
  path,
  name,
  host,
  list,
  autoOn,
  onToggle,
  onClose,
}: {
  path: string;
  name: string;
  host: string | null;
  list: AutoService[];
  /** Auto-start is on in Settings. */
  autoOn: boolean;
  onToggle: (k: AutoKind) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const on = list.filter((s) => !s.disabled).length;
  const running = list.filter((s) => s.worker?.running);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stopAll = async () => {
    setStopping(true);
    setError(null);
    const results = await Promise.allSettled(running.map((s) => stopAndWait(() => api.autostartStop(path, s.kind))));
    const failed = results.flatMap((r, i) => (r.status === "rejected" ? [`${AUTO_META[running[i].kind].name}: ${errorText(r.reason)}`] : []));
    if (failed.length) setError(failed.join("\n"));
    setStopping(false);
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog autostart-dialog" role="dialog" aria-modal="true" aria-labelledby="as-title">
        <DialogClose onClose={onClose} />
        <div className="dialog-icon as-icon">
          <Play size={18} />
        </div>
        <div className="as-intro">
          <h2 id="as-title">Auto-start for {name}</h2>
          <p className="muted">
            When you open {host ? <code>{host}</code> : "the site"}, Bauxite starts what's switched on here, and stops
            it after 15 minutes without a visit.
          </p>
        </div>

        {!autoOn && <div className="banner">Auto-start is off for every project. Turn it on in Settings to use these.</div>}

        <ul className="as-list">
          {list.map((s) => {
            const Icon = ICON[s.kind];
            const running = !!s.worker?.running;
            return (
              <li key={s.kind} className={s.disabled ? "off" : ""}>
                <span className="as-svc-icon">
                  <Icon size={16} />
                </span>
                <div className="as-text">
                  <div className="as-name">
                    {AUTO_META[s.kind].name}
                    {running && (
                      <span className="as-running">
                        <span className="pulse" /> Running
                      </span>
                    )}
                  </div>
                  <code className="as-cmd">{s.command}</code>
                  <div className="as-reason">{s.reason}</div>
                </div>
                <label className="switch big" title={s.disabled ? "Opening the site leaves it alone" : "Starts when you open the site"}>
                  <input
                    type="checkbox"
                    checked={!s.disabled}
                    disabled={!autoOn}
                    onChange={() => onToggle(s.kind)}
                    aria-label={`Start ${AUTO_META[s.kind].name} with the site`}
                  />
                  <span className="switch-track" aria-hidden />
                </label>
              </li>
            );
          })}
        </ul>

        {error && <div className="banner error as-error">{error}</div>}

        <div className="dialog-actions as-foot">
          <span className="muted">
            {on} of {list.length} start with the site. Turning one off doesn't stop it if it's already running.
          </span>
          <div className="as-foot-btns">
            {(running.length > 0 || stopping) && (
              <button
                className="btn del"
                onClick={stopAll}
                disabled={stopping}
                title={`Stop ${running.map((s) => AUTO_META[s.kind].name).join(", ")}`}
              >
                {stopping ? (
                  <>
                    <span className="spinner" /> Stopping…
                  </>
                ) : (
                  <>
                    <Stop /> Stop all <span className="count-chip off">{running.length}</span>
                  </>
                )}
              </button>
            )}
            <button className="btn primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
