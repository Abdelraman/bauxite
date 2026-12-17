import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { EnvCacheEvent } from "./api";

type Toast = EnvCacheEvent & { id: number };

const LINGER_MS = { done: 2600, failed: 9000 } as const;

/** Bottom-right notes for `.env` → `php artisan config:cache` runs, one per project. */
export default function EnvToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const seq = useRef(0);

  useEffect(() => {
    const drop = (path: string) => {
      clearTimeout(timers.current.get(path));
      timers.current.delete(path);
      setToasts((t) => t.filter((x) => x.path !== path));
    };
    const un = listen<EnvCacheEvent>("env-cache", ({ payload: e }) => {
      clearTimeout(timers.current.get(e.path));
      setToasts((t) => {
        const old = t.find((x) => x.path === e.path);
        const next = { ...e, id: old?.id ?? ++seq.current };
        return old ? t.map((x) => (x.path === e.path ? next : x)) : [...t, next];
      });
      if (e.state !== "running") timers.current.set(e.path, setTimeout(() => drop(e.path), LINGER_MS[e.state]));
    });
    const all = timers.current;
    return () => {
      un.then((f) => f());
      all.forEach(clearTimeout);
    };
  }, []);

  const close = (path: string) => {
    clearTimeout(timers.current.get(path));
    setToasts((t) => t.filter((x) => x.path !== path));
  };

  if (!toasts.length) return null;
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.state}`} role={t.state === "failed" ? "alert" : "status"}>
          <span className="toast-icon" aria-hidden>
            {t.state === "running" ? <span className="toast-spin" /> : t.state === "done" ? "✓" : "!"}
          </span>
          <div className="toast-text">
            <div className="toast-title">
              {t.state === "running"
                ? `Caching config for ${t.name}…`
                : t.state === "done"
                  ? `Config cached for ${t.name}`
                  : `config:cache failed in ${t.name}`}
            </div>
            <div className="toast-sub">
              {t.state === "failed" && t.message ? t.message : ".env changed → artisan config:cache"}
            </div>
          </div>
          {t.state !== "running" && (
            <button className="toast-close" aria-label="Dismiss" onClick={() => close(t.path)}>
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
