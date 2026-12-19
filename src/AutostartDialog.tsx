import { useEffect, useRef, useState } from "react";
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
  onSetAll,
  onClose,
}: {
  path: string;
  name: string;
  host: string | null;
  list: AutoService[];
  /** Auto-start is on in Settings. */
  autoOn: boolean;
  onToggle: (k: AutoKind) => void;
  onSetAll: (on: boolean) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Horizon always comes first: it's the one that starts by default.
  const rows = [...list].sort((a, b) => Number(b.kind === "horizon") - Number(a.kind === "horizon"));
  const on = list.filter((s) => !s.disabled).length;
  const mixed = on > 0 && on < list.length;
  // The master switch shows "some on" as a half state; only a DOM property can set that.
  const masterRef = useRef<HTMLInputElement>(null);
  // Every render: a click clears it in the DOM even when the state stays mixed.
  useEffect(() => {
    if (masterRef.current) masterRef.current.indeterminate = mixed;
  });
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
            Starts with {host ? <code>{host}</code> : "the site"}, stops after 15 idle minutes.
          </p>
        </div>

        {!autoOn && <div className="banner">Auto-start is off for every project. Turn it on in Settings to use these.</div>}

        <ul className="as-list">
          <li className={`as-master ${on === 0 ? "off" : ""}`}>
            <div className="as-text">
              <div className="as-name">All services</div>
              <div className="as-reason">
                {on === list.length ? "Everything starts with the site" : on === 0 ? "Nothing starts with the site" : `${on} of ${list.length} start with the site`}
              </div>
            </div>
            <div className="as-meter" aria-hidden>
              {rows.map((s) => (
                <span key={s.kind} className={s.disabled ? "" : "on"} />
              ))}
            </div>
            <label className="switch big" title={on === list.length ? "Turn every service off" : "Turn every service on"}>
              <input
                ref={masterRef}
                type="checkbox"
                checked={on === list.length}
                disabled={!autoOn}
                onChange={() => onSetAll(on !== list.length)}
                aria-label="Start every service with the site"
                aria-checked={mixed ? "mixed" : on === list.length}
              />
              <span className="switch-track" aria-hidden />
            </label>
          </li>
          {rows.map((s) => {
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
            Switching one off doesn't stop it if it's already running.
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
