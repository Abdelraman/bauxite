import { useCallback, useEffect, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { openUrl } from "@tauri-apps/plugin-opener";
import { errorText } from "./api";
import { Check, Copy, External, Key, Refresh } from "./icons";
import { GitAccess, remoteApi, RemoteServer, unknownHostKey } from "./remoteApi";
import DialogClose from "./DialogClose";

const PROVIDER = { github: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket", other: "your Git host" } as const;

/** One line on why git can't pull yet (or why setup can't start). */
function statusLine(g: GitAccess): { tone: "ok" | "warn" | "bad"; text: string } {
  switch (g.access) {
    case "ok":
      return g.remote?.tokenInUrl
        ? { tone: "warn", text: "git pull works, but a token is saved in the remote URL" }
        : { tone: "ok", text: "git pull works without a token" };
    case "needs-token":
      return { tone: "warn", text: "git pull asks for a username and token" };
    case "denied":
      return { tone: "warn", text: `${g.remote?.host ?? "The Git host"} doesn't accept this server's SSH key` };
    case "host-key":
      return { tone: "warn", text: `The server hasn't trusted ${g.remote?.host ?? "the Git host"} yet` };
    case "not-found":
      return { tone: "warn", text: "The repository isn't reachable with this server's access" };
    case "timeout":
      return { tone: "bad", text: `${g.remote?.host ?? "The Git host"} didn't answer in time` };
    case "no-folder":
      return { tone: "bad", text: "The project folder isn't on the server" };
    case "no-repo":
      return { tone: "bad", text: "The project folder isn't a git repository" };
    case "no-remote":
      return { tone: "bad", text: "The repository has no origin remote" };
    default:
      return { tone: "bad", text: "git couldn't reach the repository" };
  }
}

type Props = {
  /** The project (its path), or { path: "" } on the Servers page. */
  project: { path: string };
  server: RemoteServer;
  onHostKey: (fingerprint: string, algorithm: string, retry: () => void) => void;
};

/** Sets up a read-only deploy key so the server's git pull never asks for a token. */
export default function RemoteGitAccess({ project, server, onHostKey }: Props) {
  const [git, setGit] = useState<GitAccess | null>(null);
  const [busy, setBusy] = useState<"check" | "create" | "connect" | null>("check");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [justConnected, setJustConnected] = useState(false);

  const call = useCallback(
    async (kind: "check" | "create" | "connect") => {
      setBusy(kind);
      setError(null);
      try {
        const fn = kind === "check" ? remoteApi.gitAccess : kind === "create" ? remoteApi.gitCreateKey : remoteApi.gitConnect;
        const g = await fn(project.path, server.id);
        setGit(g);
        if (kind === "connect") setJustConnected(true);
      } catch (e) {
        const msg = errorText(e);
        const hk = unknownHostKey(msg);
        if (hk) onHostKey(hk.fingerprint, hk.algorithm, () => call(kind));
        else setError(msg);
      } finally {
        setBusy(null);
      }
    },
    [project.path, server.id, onHostKey],
  );

  useEffect(() => {
    call("check");
  }, [call]);

  useEffect(() => {
    if (!confirm) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setConfirm(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirm]);

  const copy = async (text: string) => {
    try {
      await writeText(text);
    } catch {
      await navigator.clipboard?.writeText(text);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const remote = git?.remote ?? null;
  const key = git?.key ?? null;
  const status = git ? statusLine(git) : null;
  // Setup is offered whenever there's a remote and git isn't cleanly working through it.
  const canSetUp = !!remote && !!git && (git.access !== "ok" || remote.tokenInUrl) && !["no-folder", "no-repo", "no-remote"].includes(git.access);
  const done = git?.access === "ok" && !remote?.tokenInUrl;
  const step = !key ? 1 : 2;
  const provider = remote ? PROVIDER[remote.provider] : "";

  const keyWell = key && (
    <div className="ga-key">
      <code className="ga-key-text" title={key.publicKey}>{key.publicKey}</code>
      <button className={`btn small ga-copy ${copied ? "done" : ""}`} onClick={() => copy(key.publicKey)}>
        {copied ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
      </button>
    </div>
  );

  return (
    <section className="ga" aria-labelledby={`ga-${server.id}`}>
      <div className="ga-head">
        <Key size={14} />
        <h3 id={`ga-${server.id}`}>Git access</h3>
        <button className="btn icon ghost ga-refresh" title="Check again" onClick={() => call("check")} disabled={!!busy}>
          {busy === "check" ? <span className="spinner" /> : <Refresh size={13} />}
        </button>
      </div>

      {!git && busy === "check" && <p className="ga-status muted">Checking how git reaches the repository…</p>}

      {status && (
        <p className={`ga-status ${status.tone}`} aria-live="polite">
          <span className="ga-dot" />
          {status.text}
        </p>
      )}

      {remote && (
        <code className="ga-remote" title={remote.url}>
          {remote.url}
        </code>
      )}

      {done && (
        <div className="ga-done">
          {justConnected && !key?.inUse && <p className="ga-note">Switched origin to SSH.</p>}
          {key?.inUse && (
            <>
              <p className="ga-note">
                {justConnected ? "Switched origin to SSH. Deploys now pull with" : "Through"} the deploy key in <code>{key.path}</code>.{" "}
                <button className="linkish" onClick={() => setShowKey((s) => !s)}>
                  {showKey ? "Hide key" : "Show key"}
                </button>
              </p>
              {showKey && keyWell}
            </>
          )}
        </div>
      )}

      {canSetUp && remote && (
        <ol className="ga-steps">
          <li className={`ga-step ${key ? "ok" : "now"}`}>
            <span className="step-mark">{key ? <Check size={12} /> : 1}</span>
            <div className="ga-step-body">
              <span className="ga-step-title">Create a deploy key on the server</span>
              {key ? (
                <span className="ga-step-sub">
                  <code>{key.path}</code>
                </span>
              ) : (
                <>
                  <span className="ga-step-sub">The private key stays on {server.host}. Only the public half is shown here.</span>
                  <button className="btn primary small" onClick={() => call("create")} disabled={!!busy}>
                    {busy === "create" ? <span className="spinner" /> : <Key size={13} />} Create key
                  </button>
                </>
              )}
            </div>
          </li>

          <li className={`ga-step ${step === 2 ? "now" : "pending"}`}>
            <span className="step-mark">2</span>
            <div className="ga-step-body">
              <span className="ga-step-title">Add it to {provider}</span>
              {key && (
                <>
                  {keyWell}
                  {remote.keysUrl && (
                    <button className="btn small" onClick={() => openUrl(remote.keysUrl!).catch(() => window.open(remote.keysUrl!, "_blank"))}>
                      <External size={12} /> Open deploy keys for {remote.path}
                    </button>
                  )}
                  <span className="ga-step-sub">Paste the key and leave “Allow write access” off. The server only needs to read.</span>
                </>
              )}
            </div>
          </li>

          <li className={`ga-step ${step === 2 ? "now" : "pending"}`}>
            <span className="step-mark">3</span>
            <div className="ga-step-body">
              <span className="ga-step-title">Check the key and switch to SSH</span>
              {key && (
                <button className="btn primary small" onClick={() => setConfirm(true)} disabled={!!busy}>
                  {busy === "connect" ? <span className="spinner" /> : <Check size={13} />} {busy === "connect" ? "Checking…" : "Check key"}
                </button>
              )}
            </div>
          </li>
        </ol>
      )}

      {error && <div className="banner error ga-error">{error}</div>}
      {git?.detail && !done && !error && git.access !== "needs-token" && <pre className="ga-detail">{git.detail}</pre>}

      {confirm && remote && key && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setConfirm(false)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="ga-confirm">
            <DialogClose onClose={() => setConfirm(false)} />
            <div className={`dialog-icon env-${server.color}`}>
              <Key size={20} />
            </div>
            <h2 id="ga-confirm">Switch {server.label} to the deploy key?</h2>
            <p className="muted">
              Bauxite checks the key can read <strong>{remote.path}</strong> first. Nothing changes if it can't. If it works, the
              repository in {server.remotePath} is updated:
            </p>
            <div className="ga-change">
              {remote.scheme === "https" && (
                <>
                  <span className="muted">origin</span>
                  <code className="ga-from">{remote.url}</code>
                  <span className="muted" />
                  <code className="ga-to">{remote.sshUrl}</code>
                </>
              )}
              <span className="muted">ssh</span>
              <code className="ga-to">uses {key.path}</code>
            </div>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setConfirm(false)}>
                Cancel
              </button>
              <button
                className="btn primary"
                autoFocus
                onClick={() => {
                  setConfirm(false);
                  call("connect");
                }}
              >
                Check and switch
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
