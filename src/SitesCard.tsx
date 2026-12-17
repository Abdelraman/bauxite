import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, errorText, SiteCheck, SitesProgress, SitesStatus } from "./api";
import { Check, Globe, Refresh, Reveal } from "./icons";

/** Which checks each setup step settles. */
const STEP_CHECKS: Record<SitesProgress["step"], string[]> = {
  cert: ["ca"],
  trust: ["trust"],
  dns: ["dns"],
  resolver: ["resolver", "lookup"],
  machine: ["machine", "https"],
};

type Live = "running" | "failed" | "done";

/** `https://<folder>.test` for the projects folder: DNS, certificate and nginx, as one chain of checks. */
export default function SitesCard({ projectsDir }: { projectsDir: string | null }) {
  const [status, setStatus] = useState<SitesStatus | null>(null);
  const [busy, setBusy] = useState<"setup" | "check" | null>(null);
  const [live, setLive] = useState<Record<string, Live>>({});
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setBusy("check");
    try {
      setStatus(await api.sitesStatus());
    } catch (e) {
      setError(errorText(e));
    } finally {
      if (!quiet) setBusy(null);
    }
  }, []);

  useEffect(() => {
    refresh(true);
    const un = [
      listen<SitesProgress>("sites-progress", ({ payload: p }) => {
        const state: Live = p.state === "running" ? "running" : p.state === "failed" ? "failed" : "done";
        setLive((l) => Object.fromEntries([...Object.entries(l), ...STEP_CHECKS[p.step].map((id) => [id, state])]));
        if (p.state === "failed" && p.message) setError(p.message);
      }),
      // The watcher rebuilt the certificate for a new or removed folder.
      listen("sites-applied", () => refresh(true)),
    ];
    return () => un.forEach((u) => u.then((f) => f()));
  }, [refresh]);

  const setup = async () => {
    setBusy("setup");
    setError(null);
    setLive({});
    try {
      setStatus(await api.sitesSetup());
      setLive({});
    } catch (e) {
      setError(errorText(e));
      refresh(true);
    } finally {
      setBusy(null);
    }
  };

  const revealCa = async () => {
    try {
      await revealItemInDir(await api.sitesCaPath());
    } catch (e) {
      setError(errorText(e));
    }
  };

  const checks = status?.checks ?? [];
  const failing = checks.filter((c) => !c.ok).length;
  const ready = !!status?.enabled && checks.length > 0 && failing === 0;
  const folder = projectsDir?.replace(/^\/Users\/[^/]+/, "~") ?? "your projects folder";

  const summary = !status
    ? "Checking…"
    : ready
      ? `${status.hosts.length} ${status.hosts.length === 1 ? "site" : "sites"} served over HTTPS. New folders are added on their own.`
      : status.enabled
        ? `${failing} of ${checks.length} checks need attention.`
        : `Every folder in ${folder} opens at https://<folder>.test, with a certificate your browser trusts.`;

  const action = status?.enabled ? (ready ? null : "Fix") : "Set up";

  return (
    <div className={`setting-card sites-card ${ready ? "is-ready" : ""}`}>
      <div className="sites-head">
        <div className="sites-mark" aria-hidden>
          <Globe size={20} />
        </div>
        <div className="setting-text">
          <div className="sites-title">
            <span>
              https://<span className="sites-var">folder</span>.test
            </span>
            {ready && <span className="sites-pill">On</span>}
          </div>
          <p className="setting-sub">{summary}</p>
        </div>
        <div className="actions">
          <button
            className="btn icon"
            aria-label="Check again"
            title="Check again"
            disabled={!!busy}
            onClick={() => refresh()}
          >
            <span className={busy === "check" ? "spin-icon" : ""}>
              <Refresh size={15} />
            </span>
          </button>
          {action && (
            <button className="btn primary" disabled={!!busy || !status} onClick={setup}>
              {busy === "setup" && <span className="spinner light" aria-hidden />}
              {busy === "setup" ? "Setting up…" : action}
            </button>
          )}
        </div>
      </div>

      {error && <div className="sites-error" role="alert">{error}</div>}

      <ol className="sites-chain" aria-label="How a .test address reaches your site">
        {checks.map((c) => (
          <ChainStep key={c.id} check={c} live={live[c.id]} idle={!status?.enabled} />
        ))}
      </ol>

      <div className="sites-foot">
        <p>
          {status?.enabled
            ? "Firefox keeps its own certificate list: import the Bauxite CA there to trust it."
            : "macOS asks for your password twice: once to trust Bauxite's certificate, once to route .test to it."}
          {status?.legacyDnsmasq && (
            <>
              {" "}
              The old dnsmasq from orb-dev is still running; Bauxite doesn't need it (<code>brew services stop dnsmasq</code>).
            </>
          )}
        </p>
        {checks.some((c) => c.id === "ca" && c.ok) && (
          <button className="btn ghost" onClick={revealCa}>
            <Reveal size={14} /> Show certificate
          </button>
        )}
      </div>
    </div>
  );
}

/** `idle`: before the first setup, a missing link is just not done yet, not an error. */
function ChainStep({ check, live, idle }: { check: SiteCheck; live?: Live; idle: boolean }) {
  const state =
    live === "running" ? "running" : live === "failed" ? "bad" : live === "done" || check.ok ? "ok" : idle ? "todo" : "bad";
  return (
    <li className={`chain-step ${state}`}>
      <span className="chain-node" aria-hidden>
        {state === "ok" && <Check size={11} />}
        {state === "running" && <span className="chain-pulse" />}
      </span>
      <span className="chain-label">{check.label}</span>
      <span className="chain-detail">
        {state === "running" ? "Working…" : state === "ok" ? "" : state === "todo" ? "" : check.detail ?? "Needs attention"}
      </span>
      <span className="sr-only">{state === "ok" ? "OK" : state === "running" ? "In progress" : state === "todo" ? "Not set up" : "Not OK"}</span>
    </li>
  );
}
