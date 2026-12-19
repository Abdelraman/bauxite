import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, AutoKind, AutoService, AutostartStatus, errorText, Worker } from "./api";

export const AUTO_META: Record<AutoKind, { name: string }> = {
  reverb: { name: "Reverb" },
  horizon: { name: "Horizon" },
  queue: { name: "Queue worker" },
  scheduler: { name: "Scheduler" },
  pulse: { name: "Pulse" },
  vite: { name: "Vite" },
  octane: { name: "Octane" },
};

export const LOG_EVENTS = ["queue-log", "reverb-log", "autostart-log"];
export const WORKER_EVENTS = ["queue-worker", "reverb-server", "autostart-worker"];

export const since = (secs: number) => {
  const d = Math.max(0, Math.floor(Date.now() / 1000 - secs));
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)} min`;
  return `${Math.floor(d / 3600)} h ${Math.floor((d % 3600) / 60)} min`;
};

export function lineClass(l: string) {
  if (/error|exception|failed|FAIL\b|address already in use|missing|isn't installed/i.test(l)) return "l-fail";
  if (/DONE\b|ready in|Starting (secure )?server|Horizon started|Local:|APP_URL|Processing jobs/i.test(l)) return "l-done";
  if (/RUNNING|Pinging|Message (Received|Handled)/i.test(l)) return "l-run";
  return "";
}

export function stateText(w: Worker | null) {
  if (!w) return "Not running";
  if (w.running) return w.stopping ? "Stopping…" : since(w.startedAt) === "just now" ? "Started just now" : `Running ${since(w.startedAt)}`;
  return w.exit ?? "Stopped";
}

/** It ended on its own, not because someone stopped it. */
export const isFailed = (w: Worker | null) => !!w && !w.running && !!w.exit && w.exit !== "Stopped";

/** The services a project uses, kept fresh as workers start and stop. */
export function useAutoServices(path: string, enabled: boolean) {
  const [list, setList] = useState<AutoService[] | null>(null);
  const [status, setStatus] = useState<AutostartStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await api.autostartServices(path));
    } catch (e) {
      setError(errorText(e));
    }
  }, [path]);

  useEffect(() => {
    if (!enabled) return;
    load();
    api.autostartStatus().then(setStatus).catch(() => {});
    const uns = [
      listen<AutostartStatus>("autostart-status", ({ payload }) => setStatus(payload)),
      ...WORKER_EVENTS.map((ev) =>
        listen<Worker>(ev, ({ payload }) => {
          if (payload.path === path || payload.path.startsWith(`${path}#`)) load();
        }),
      ),
    ];
    return () => uns.forEach((u) => u.then((f) => f()));
  }, [path, load, enabled]);

  const toggle = useCallback(
    async (kind: AutoKind) => {
      const s = list?.find((x) => x.kind === kind);
      if (!s) return;
      setList((l) => l?.map((x) => (x.kind === kind ? { ...x, disabled: !s.disabled } : x)) ?? l);
      try {
        await api.setServiceDisabled(path, kind, !s.disabled);
      } catch (e) {
        setError(errorText(e));
        load();
      }
    },
    [list, path, load],
  );

  /** Turns every service on or off; one write at a time, so they don't overwrite each other's settings. */
  const setAll = useCallback(
    async (on: boolean) => {
      const change = (list ?? []).filter((x) => x.disabled === on).map((x) => x.kind);
      if (!change.length) return;
      setList((l) => l?.map((x) => (change.includes(x.kind) ? { ...x, disabled: !on } : x)) ?? l);
      try {
        for (const kind of change) await api.setServiceDisabled(path, kind, !on);
      } catch (e) {
        setError(errorText(e));
      }
      load();
    },
    [list, path, load],
  );

  return { list, status, error, setError, load, toggle, setAll };
}

export type AutoServices = ReturnType<typeof useAutoServices>;

/**
 * Stops a process and resolves once it has really exited, so it can be started again.
 * Listens before stopping, so a quick exit isn't missed.
 */
export async function stopAndWait(stop: () => Promise<Worker>, timeoutMs = 30000): Promise<void> {
  const exited = new Set<string>();
  let wake: (() => void) | null = null;
  const uns = WORKER_EVENTS.map((ev) =>
    listen<Worker>(ev, ({ payload }) => {
      if (!payload.running) {
        exited.add(payload.path);
        wake?.();
      }
    }),
  );
  try {
    await Promise.all(uns);
    const w = await stop();
    if (!w.running) return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("It didn't stop in time. Try again in a moment.")), timeoutMs);
      wake = () => {
        if (exited.has(w.path)) {
          clearTimeout(t);
          resolve();
        }
      };
      wake();
    });
  } finally {
    uns.forEach((u) => u.then((f) => f()));
  }
}

/** "Auto-start with site" for one service, shown in that service's own tab. */
export function AutoSwitch({ svc, autoOn, onToggle }: { svc: AutoService | undefined; autoOn: boolean; onToggle: (k: AutoKind) => void }) {
  if (!svc) return null;
  return (
    <label
      className="switch on-dark"
      title={!autoOn ? "Auto-start is off for every project" : svc.disabled ? "Opening the site leaves it alone" : "Starts when you open the site"}
    >
      <input type="checkbox" checked={!svc.disabled} disabled={!autoOn} onChange={() => onToggle(svc.kind)} />
      <span className="switch-track" aria-hidden />
      <span className="switch-label">Start with site</span>
    </label>
  );
}
