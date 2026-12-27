import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errorText, RestartImpact, Settings, UpdateStatus } from "./api";
import { Restart } from "./icons";
import DialogClose from "./DialogClose";

/** Bauxite's own update status, kept current by the `update-status` event. */
export function useAppUpdate() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    let live = true;
    api.updateStatus().then((s) => live && setStatus(s)).catch(() => {});
    const un = listen<UpdateStatus>("update-status", ({ payload }) => setStatus(payload));
    return () => {
      live = false;
      un.then((f) => f());
    };
  }, []);
  return status;
}

const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (s < 45) return "just now";
  if (s < 3600) return rtf.format(-Math.round(s / 60), "minute");
  if (s < 86400) return rtf.format(-Math.round(s / 3600), "hour");
  return rtf.format(-Math.round(s / 86400), "day");
};

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

/** Re-renders every 30 s so "checked 3 minutes ago" stays true. */
function useTick() {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
}

/**
 * Restarts into the downloaded version, first asking when open terminals or running
 * services would be stopped. Returns the dialog to render and the action to call.
 */
export function useRestartToUpdate() {
  const [impact, setImpact] = useState<RestartImpact | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const install = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await api.updateInstall();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }, []);

  const start = useCallback(async () => {
    const i = await api.updateRestartImpact().catch(() => ({ terminals: 0, services: 0, recipes: 0, transfers: 0 }));
    if (i.terminals + i.services + i.recipes + i.transfers > 0) setImpact(i);
    else await install();
  }, [install]);

  const dialog = impact && (
    <RestartDialog impact={impact} busy={busy} error={error} onCancel={() => setImpact(null)} onConfirm={install} />
  );
  return { start, busy, error, dialog };
}

function RestartDialog({
  impact,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  impact: RestartImpact;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  const parts = [
    impact.recipes && `cut off ${impact.recipes === 1 ? "a running recipe, which can leave its server half set up" : `${impact.recipes} running recipes, which can leave their servers half set up`}`,
    impact.transfers && "cut off a database export or import, which can leave the database half imported",
    impact.terminals && `close ${impact.terminals} terminal${impact.terminals === 1 ? "" : "s"}`,
    impact.services && `stop ${impact.services} running service${impact.services === 1 ? "" : "s"}`,
  ].filter(Boolean);

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="upd-title">
        <DialogClose onClose={() => onCancel()} disabled={busy} />
        <div className="dialog-icon update">
          <Restart size={20} />
        </div>
        <h2 id="upd-title">Restart to update?</h2>
        <p className="muted">
          Restarting will {parts.join(" and ")}. Sites keep working, and auto-start brings their services back on the next
          visit.
        </p>
        {error && <div className="banner error">{error}</div>}
        <div className="dialog-actions">
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={onConfirm} disabled={busy} autoFocus>
            {busy ? <><span className="spinner light" /> Restarting…</> : "Restart now"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Sidebar card shown once a new version is downloaded (or available, with auto-update off). */
export function UpdateCard({ status }: { status: UpdateStatus | null }) {
  const restart = useRestartToUpdate();
  if (!status?.canInstall || !status.latest) return null;
  if (status.state !== "ready" && status.state !== "available") return null;
  const ready = status.state === "ready";
  return (
    <>
      <div className="update-card" role="status">
        <div className="update-card-text">
          <div className="update-card-title">{ready ? "Update ready" : "Update available"}</div>
          <div className="update-card-sub">Bauxite {status.latest}</div>
        </div>
        <button className="btn primary small" onClick={restart.start} disabled={restart.busy}>
          {restart.busy ? <span className="spinner light" /> : ready ? "Restart" : "Update"}
        </button>
      </div>
      {restart.error && !restart.dialog && <p className="update-card-error">{restart.error}</p>}
      {restart.dialog}
    </>
  );
}

/** The Updates block of the Settings page. */
export function UpdatesSettings({
  status,
  settings,
  onAutoUpdate,
}: {
  status: UpdateStatus | null;
  settings: Settings;
  onAutoUpdate: (on: boolean) => void;
}) {
  useTick();
  const restart = useRestartToUpdate();
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    await api.updateCheck().catch(() => {});
    setChecking(false);
  };
  const releases = async () => openUrl(await api.updateReleasesUrl());

  const s = status;
  const state = s?.state ?? "idle";
  const line = !s
    ? "Checking which version you have…"
    : state === "checking"
      ? "Checking for a new version…"
      : state === "downloading"
        ? `Downloading ${s.latest}${s.total ? `: ${mb(s.received)} of ${mb(s.total)}` : "…"}`
        : state === "ready"
          ? `Version ${s.latest} is downloaded. Restart Bauxite to start using it.`
          : state === "available"
            ? s.canInstall
              ? `Version ${s.latest} is out.`
              : `Version ${s.latest} is out. Development builds don't install updates.`
            : state === "error"
              ? s.error ?? "The last check failed."
              : state === "up-to-date"
                ? `You have the latest version${s.lastChecked ? `, checked ${ago(s.lastChecked)}` : ""}.`
                : "Bauxite checks for new versions every hour.";

  const action =
    state === "ready" || (state === "available" && s?.canInstall) ? (
      <button className="btn primary" onClick={restart.start} disabled={restart.busy}>
        {restart.busy ? <><span className="spinner light" /> Restarting…</> : state === "ready" ? "Restart to update" : "Update now"}
      </button>
    ) : (
      <button
        className={`btn ${checking || state === "checking" ? "spinning" : ""}`}
        onClick={check}
        disabled={checking || state === "checking" || state === "downloading"}
      >
        {checking || state === "checking" ? "Checking…" : "Check for updates"}
      </button>
    );

  return (
    <>
      <h3 className="list-title">Updates</h3>
      <div className="setting-card">
        <div className="setting">
          <div className="setting-text">
            <div className="setting-name">
              Bauxite {s?.current ?? ""}
              {s && !s.canInstall && <span className="version-tag">dev build</span>}
            </div>
            <p className={`setting-sub ${state === "error" ? "update-error" : ""}`} aria-live="polite">
              {line}
            </p>
          </div>
          <div className="update-actions">
            <button className="btn ghost" onClick={releases}>
              Release notes
            </button>
            {action}
          </div>
        </div>
        {state === "downloading" && s && (
          <div
            className="update-progress"
            role="progressbar"
            aria-label="Download progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(s.progress * 100)}
          >
            <span style={{ width: `${Math.max(2, s.progress * 100)}%` }} />
          </div>
        )}
        {restart.error && !restart.dialog && <div className="banner error update-banner">{restart.error}</div>}
        <div className="setting setting-split">
          <div className="setting-text">
            <div className="setting-name">Download updates automatically</div>
            <p className="setting-sub">
              New versions download in the background. Nothing changes until you restart Bauxite.
            </p>
          </div>
          <label className="switch big">
            <input
              type="checkbox"
              aria-label="Download updates automatically"
              checked={settings.autoUpdate}
              onChange={(e) => onAutoUpdate(e.target.checked)}
            />
            <span className="switch-track" aria-hidden />
          </label>
        </div>
      </div>
      {restart.dialog}
    </>
  );
}
