// What importing servers would do, shown by the Servers page's import and by Settings' full backup.
import { Dispatch, SetStateAction, useEffect } from "react";
import { Check, Cloud, Key } from "./icons";
import type { Imported, ImportPlan } from "./remoteApi";

/** A project that waits until a folder with its name is added. */
export const WAIT = "";

export function useEscape(onClose: () => void, busy: boolean) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
}

type Setter<T> = Dispatch<SetStateAction<T>>;

export function ServerPlan({
  plan,
  projects,
  replace,
  setReplace,
  map,
  setMap,
}: {
  plan: ImportPlan;
  projects: { name: string; path: string }[];
  /** File server id → replace the one here. */
  replace: Record<string, boolean>;
  setReplace: Setter<Record<string, boolean>>;
  /** Project folder name → chosen project path, or WAIT. */
  map: Record<string, string>;
  setMap: Setter<Record<string, string>>;
}) {
  const missing = plan.projects.filter((p) => !p.path);
  const found = plan.projects.filter((p) => p.path);
  return (
    <>
      <div className="transfer-section">
        <h3>
          Servers <span className="count">{plan.servers.length}</span>
        </h3>
        <div className="transfer-list">
          {plan.servers.map((s) => (
            <div key={s.id} className={`transfer-row env-${s.color}`}>
              <span className="env-dot" />
              <div className="transfer-main">
                <div className="transfer-title">
                  {s.label}
                  {s.hasSecret && (
                    <span className="transfer-tag" title="Its password or key comes too">
                      <Key size={11} /> sign-in
                    </span>
                  )}
                </div>
                <div className="transfer-sub">{s.address}</div>
                {s.missingKey && (!s.existing || replace[s.id]) && (
                  <div className="transfer-warn">Its key {s.missingKey} isn't on this Mac. Copy it here, or edit the server after importing.</div>
                )}
              </div>
              {s.existing ? (
                <label className="switch transfer-choice" title={`You already have this server as “${s.existingLabel}”. Turn on to replace it with the one in the file.`}>
                  <input
                    type="checkbox"
                    aria-label={`Replace ${s.existingLabel}`}
                    checked={!!replace[s.id]}
                    onChange={(e) => setReplace((r) => ({ ...r, [s.id]: e.target.checked }))}
                  />
                  <span className="switch-track" aria-hidden />
                  <span className="switch-label">{replace[s.id] ? "Replace yours" : "Keep yours"}</span>
                </label>
              ) : (
                <span className="transfer-state new">New</span>
              )}
            </div>
          ))}
        </div>
      </div>

      {plan.projects.length > 0 && (
        <div className="transfer-section">
          <h3>
            Projects <span className="count">{plan.projects.length}</span>
          </h3>
          <div className="transfer-list">
            {found.map((p) => (
              <div key={p.name} className="transfer-row">
                <Check size={14} />
                <div className="transfer-main">
                  <div className="transfer-title">{p.name}</div>
                  <div className="transfer-sub">{p.path}</div>
                </div>
                <span className="transfer-state ok">Found</span>
              </div>
            ))}
            {missing.map((p) => (
              <div key={p.name} className="transfer-row missing">
                <Cloud size={14} />
                <div className="transfer-main">
                  <div className="transfer-title">{p.name}</div>
                  <div className="transfer-sub">Not on this Mac</div>
                </div>
                <select value={map[p.name] ?? WAIT} onChange={(e) => setMap((m) => ({ ...m, [p.name]: e.target.value }))}>
                  <option value={WAIT}>Wait for “{p.name}”</option>
                  {projects.map((x) => (
                    <option key={x.path} value={x.path}>
                      Use {x.name}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          {missing.length > 0 && (
            <p className="hint">
              A waiting project gets its servers as soon as you add a project with that folder name, or pick another project now.
            </p>
          )}
        </div>
      )}
    </>
  );
}

export function summary(d: Imported): string {
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const parts = [];
  if (d.added) parts.push(`added ${n(d.added, "server")}`);
  if (d.replaced) parts.push(`replaced ${d.replaced}`);
  if (d.kept) parts.push(`kept ${d.kept} you already had`);
  if (d.linked) parts.push(`linked ${n(d.linked, "project server")}`);
  if (d.waiting) parts.push(`${d.waiting} waiting for their project`);
  const text = parts.join(", ") || "Nothing new to import";
  return text.charAt(0).toUpperCase() + text.slice(1) + ".";
}
