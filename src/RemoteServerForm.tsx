import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { errorText, isLaravel, Project } from "./api";
import { Check, Cloud, Key, Trash } from "./icons";
import DialogClose from "./DialogClose";
import {
  newServer,
  REMOTE_COLORS,
  remoteApi,
  RemoteAuth,
  RemoteServer,
  RemoteTest,
  ServerUse,
  SshHost,
  unknownHostKey,
} from "./remoteApi";

const AUTH: { value: RemoteAuth; label: string }[] = [
  { value: "agent", label: "My SSH keys" },
  { value: "key", label: "Private key" },
  { value: "password", label: "Password" },
];

type Check_ =
  | { state: "idle" }
  | { state: "testing" }
  | { state: "ok"; result: RemoteTest }
  | { state: "hostkey"; fingerprint: string; algorithm: string }
  | { state: "error"; message: string };

/**
 * Adds a server or edits one; saving also tests the connection. In a project it also
 * holds the project's folder, deploy steps and log file, and links the server to it.
 * On the Servers page (no project) it's the address and login only.
 */
export default function RemoteServerForm({
  project,
  server,
  usage,
  onSaved,
  onDeleted,
  onClose,
}: {
  project: Project | null;
  server: RemoteServer | null;
  /** Who uses the server (to say what an edit or delete reaches). */
  usage?: ServerUse;
  onSaved: (s: RemoteServer, list: RemoteServer[]) => void;
  onDeleted: (list: RemoteServer[]) => void;
  onClose: () => void;
}) {
  const editing = !!server;
  const path = project?.path ?? "";
  // Other projects that share this server's address and login.
  const others = (usage?.projects ?? []).filter((p) => p !== server?.project).map((p) => p.split("/").pop() ?? p);
  const elsewhere = [...others, ...(usage?.waiting ?? [])];
  const [s, setS] = useState<RemoteServer>(() => server ?? newServer());
  const [steps, setSteps] = useState(() => (server?.deploySteps ?? []).join("\n"));
  const [secret, setSecret] = useState("");
  // A key file path, or pasted private key text (sent once, then kept only in the Keychain).
  const [keyInput, setKeyInput] = useState(() => server?.keyPath ?? "");
  const [hasSecret, setHasSecret] = useState(false);
  const [hosts, setHosts] = useState<SshHost[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<Check_>({ state: "idle" });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const saved = useRef<RemoteServer | null>(server);
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => {
    first.current?.focus();
    remoteApi.sshConfigHosts().then(setHosts).catch(() => {});
    if (server) remoteApi.hasSecret(server.id).then(setHasSecret).catch(() => {});
    else if (project && isLaravel(project.kind)) {
      remoteApi.defaultSteps(!!project?.hasOctane, !!project?.hasHorizon).then((d) => setSteps(d.join("\n"))).catch(() => {});
      setS((x) => ({ ...x, logFile: "storage/logs/laravel.log", remotePath: `/var/www/${project.name}` }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const set = <K extends keyof RemoteServer>(k: K, v: RemoteServer[K]) => {
    setS((x) => ({ ...x, [k]: v }));
    setCheck({ state: "idle" });
  };

  const importHost = (alias: string) => {
    const h = hosts.find((x) => x.alias === alias);
    if (!h) return;
    setS((x) => ({
      ...x,
      host: h.host,
      user: h.user ?? x.user,
      port: h.port ?? 22,
      ...(h.identityFile ? { auth: "key" as const, keyPath: h.identityFile } : { auth: "agent" as const }),
    }));
    if (h.identityFile) setKeyInput(h.identityFile);
  };

  const chooseKey = async () => {
    const picked = await open({ title: "Choose your private key", defaultPath: "~/.ssh", multiple: false, directory: false });
    if (typeof picked === "string") setKeyInput(picked);
  };

  // "~" is how a saved link with no folder comes back; show it as empty.
  const folder = s.remotePath === "~" ? "" : s.remotePath;
  const hasFolder = folder.trim() !== "";
  const home = s.user.trim() === "root" ? "/root" : `/home/${s.user.trim() || "user"}`;

  const keyTrim = keyInput.trim();
  const keyPasted = /-----BEGIN|^(ssh-|ecdsa-)/.test(keyTrim);
  const keyLooksPublic = /^(ssh-|ecdsa-)|PUBLIC KEY/.test(keyTrim);

  const test = async (srv: RemoteServer) => {
    setCheck({ state: "testing" });
    try {
      const result = await remoteApi.test(path, srv.id);
      setCheck({ state: "ok", result });
    } catch (e) {
      const msg = errorText(e);
      const hk = unknownHostKey(msg);
      setCheck(hk ? { state: "hostkey", ...hk } : { state: "error", message: msg });
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (s.auth === "key" && keyLooksPublic) {
        throw new Error("That's the public key (the .pub file). Paste the private key: it starts with -----BEGIN OPENSSH PRIVATE KEY-----");
      }
      const keyFields =
        s.auth !== "key" ? {} : keyPasted ? { keyPath: null } : keyTrim ? { keyPath: keyTrim, keySaved: false } : { keyPath: null };
      const res = await remoteApi.save(
        path,
        // No folder: a whole-server login, with nothing to deploy or tail.
        { ...s, ...keyFields, deploySteps: hasFolder ? steps.split("\n") : [], logFile: hasFolder ? s.logFile : "" },
        secret || undefined,
        s.auth === "key" && keyPasted ? keyTrim : undefined,
      );
      saved.current = res.server;
      setS(res.server);
      setSteps(res.server.deploySteps.join("\n"));
      if (secret) setHasSecret(true);
      setSecret("");
      setKeyInput(res.server.keyPath ?? "");
      onSaved(res.server, res.servers);
      await test(res.server);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const trust = async () => {
    if (check.state !== "hostkey" || !saved.current) return;
    try {
      await remoteApi.trustHost(path, saved.current.id, check.fingerprint);
      await test(saved.current);
    } catch (e) {
      setCheck({ state: "error", message: errorText(e) });
    }
  };

  const remove = async () => {
    if (!server) return;
    setBusy(true);
    try {
      onDeleted(await remoteApi.remove(path, server.id));
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const secretLabel = s.auth === "password" ? "Password" : "Key passphrase";
  const needsSecret = s.auth === "password" && !hasSecret;
  const needsKey = s.auth === "key" && !keyTrim && !s.keySaved;

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="dialog remote-form" role="dialog" aria-modal="true" aria-labelledby="rf-title">
        <DialogClose onClose={() => onClose()} disabled={busy} />
        <div className="rf-head">
          <div className={`dialog-icon env-${s.color}`}>
            <Cloud size={20} />
          </div>
          <div>
            <h2 id="rf-title">{editing ? `Edit ${server!.label}` : project ? "New server" : "Add a server"}</h2>
            <p className="muted">
              {project
                ? `Where ${project.name} runs. It's saved under Servers too, so other projects can use it.`
                : "Saved once; link any project to it from the project's Remote tab."}
            </p>
          </div>
        </div>

        {!editing && hosts.length > 0 && (
          <label>
            Fill in from ~/.ssh/config
            <select defaultValue="" onChange={(e) => importHost(e.target.value)}>
              <option value="" disabled>
                Choose a host…
              </option>
              {hosts.map((h) => (
                <option key={h.alias} value={h.alias}>
                  {h.alias}
                  {h.alias !== h.host ? ` (${h.host})` : ""}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="rf-row">
          <label className="grow">
            Name
            <input ref={first} value={s.label} onChange={(e) => set("label", e.target.value)} placeholder="Production" />
          </label>
          <div className="rf-colors" role="radiogroup" aria-label="Colour">
            {REMOTE_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={s.color === c}
                aria-label={c}
                className={`swatch env-${c} ${s.color === c ? "on" : ""}`}
                onClick={() => set("color", c)}
              />
            ))}
          </div>
        </div>

        <div className="rf-row">
          <label className="grow">
            Host
            <input value={s.host} onChange={(e) => set("host", e.target.value)} placeholder="203.0.113.10 or app.example.com" spellCheck={false} />
          </label>
          <label className="rf-port">
            Port
            <input
              type="number"
              min={1}
              max={65535}
              value={s.port}
              onChange={(e) => set("port", Number(e.target.value) || 22)}
            />
          </label>
          <label className="rf-user">
            User
            <input value={s.user} onChange={(e) => set("user", e.target.value)} placeholder="forge" spellCheck={false} />
          </label>
        </div>

        <div className="rf-auth">
          <span className="rf-label">Sign in with</span>
          <div className="seg small" role="tablist">
            {AUTH.map((a) => (
              <button key={a.value} type="button" role="tab" aria-selected={s.auth === a.value} className={s.auth === a.value ? "on" : ""} onClick={() => set("auth", a.value)}>
                {a.label}
              </button>
            ))}
          </div>
          {s.auth === "agent" && <p className="hint">Uses ssh-agent, then id_ed25519, id_ecdsa or id_rsa in ~/.ssh.</p>}
          {s.auth === "key" && (
            <label className="rf-key">
              <span className="rf-label-row">
                Paste the private key, or choose its file
                <button type="button" className="linkish" onClick={chooseKey}>
                  <Key size={13} /> Choose file…
                </button>
              </span>
              <textarea
                className={keyPasted ? "pasted" : ""}
                value={keyPasted && !keyLooksPublic ? maskKey(keyTrim) : keyInput}
                onChange={(e) => {
                  // Editing the masked view clears it; pasting over it (it's selected on focus) replaces it.
                  const v = e.target.value;
                  setKeyInput(keyPasted && !keyLooksPublic && v.includes("•") ? "" : v);
                  setCheck({ state: "idle" });
                }}
                onFocus={(e) => keyPasted && !keyLooksPublic && e.currentTarget.select()}
                rows={keyPasted ? 3 : 2}
                placeholder={
                  s.keySaved
                    ? "Pasted key saved in the Keychain. Paste a new one to replace it."
                    : "-----BEGIN OPENSSH PRIVATE KEY-----\n…  or  ~/.ssh/id_ed25519"
                }
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
              />
              {keyLooksPublic ? (
                <span className="hint bad">That's the public key (.pub). Paste the private key instead.</span>
              ) : keyPasted ? (
                <span className="hint">Saved in the macOS Keychain, never in a file.</span>
              ) : s.keySaved && !keyTrim ? (
                <span className="hint ok">
                  <Check size={12} /> Using the pasted key from the Keychain.
                </span>
              ) : null}
            </label>
          )}
          {s.auth !== "agent" && (
            <label>
              {secretLabel}
              {s.auth === "key" && <span className="hint"> (only if the key has one)</span>}
              <input
                type="password"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder={hasSecret ? "Saved in the Keychain. Type to replace it." : secretLabel}
                autoComplete="off"
              />
            </label>
          )}
        </div>

        {editing && elsewhere.length > 0 && (
          <p className="rf-shared">
            <Cloud size={13} />
            <span>
              {project ? "Also used by " : "Used by "}
              <strong>{elsewhere.join(", ")}</strong>. Changes to the name, address and sign-in apply there too.
            </span>
          </p>
        )}

        {project && (
          <>
        <label>
          <span className="rf-label-row">
            Project folder on the server
            <span className="hint">Optional</span>
          </span>
          <input value={folder} onChange={(e) => set("remotePath", e.target.value)} placeholder={home} spellCheck={false} />
          <span className="hint">
            {hasFolder
              ? "Terminals open here, and Deploy runs here."
              : `Empty for a whole-server login: terminals and files open in the home folder, ${home}.`}
          </span>
        </label>

        {hasFolder && (
        <details className="rf-more" open={!editing && steps !== ""}>
          <summary>Deploy and logs</summary>
          <label>
            <span className="rf-label-row">
              Deploy steps, one command per line, run in the project folder
              <button type="button" className="linkish" onClick={() => remoteApi.defaultSteps(!!project?.hasOctane, !!project?.hasHorizon).then((d) => setSteps(d.join("\n")))}>
                Use Laravel steps
              </button>
            </span>
            <textarea value={steps} onChange={(e) => setSteps(e.target.value)} rows={5} spellCheck={false} placeholder="git pull --ff-only" />
          </label>
          <label>
            Log file
            <input value={s.logFile} onChange={(e) => set("logFile", e.target.value)} placeholder="storage/logs/laravel.log" spellCheck={false} />
          </label>
        </details>
        )}
          </>
        )}

        {error && <div className="banner error">{error}</div>}
        {check.state === "testing" && (
          <div className="rf-check">
            <span className="spinner" /> Connecting to {s.user}@{s.host}…
          </div>
        )}
        {check.state === "ok" && (
          <div className={`rf-check ${check.result.folderOk ? "ok" : "warn"}`}>
            <Check size={15} />
            <span>
              Connected to {check.result.system}
              <br />
              {!project ? (
                <span className="muted">Home folder: {check.result.folder}</span>
              ) : check.result.folderOk ? (
                <span className="muted">Project folder: {check.result.folder}</span>
              ) : (
                <span>{s.remotePath} doesn't exist on the server yet.</span>
              )}
            </span>
          </div>
        )}
        {check.state === "hostkey" && (
          <div className="rf-check hostkey">
            <div>
              <strong>First connection to {s.host}</strong>
              <p className="muted">
                Check that this {check.algorithm} fingerprint matches the server's before trusting it. Bauxite saves it to ~/.ssh/known_hosts.
              </p>
              <code className="fingerprint">{check.fingerprint}</code>
            </div>
            <button className="btn primary" onClick={trust}>
              Trust and connect
            </button>
          </div>
        )}
        {check.state === "error" && <div className="banner error">{check.message}</div>}

        <div className="dialog-actions">
          {editing &&
            (confirmDelete ? (
              <button className="btn danger" onClick={remove} disabled={busy}>
                <Trash size={14} />{" "}
                {project
                  ? `Remove from ${project.name}`
                  : elsewhere.length > 0
                    ? `Delete, and remove from ${elsewhere.length} project${elsewhere.length > 1 ? "s" : ""}`
                    : `Delete ${server!.label}`}
              </button>
            ) : (
              <button
                className="btn del"
                onClick={() => setConfirmDelete(true)}
                disabled={busy}
                title={project ? "Takes it off this project. It stays under Servers." : "Deletes the server and its saved password or key"}
              >
                <Trash size={14} /> {project ? "Remove" : "Delete"}
              </button>
            ))}
          <span className="spacer" />
          <button className="btn" onClick={onClose} disabled={busy}>
            {check.state === "ok" ? "Done" : "Cancel"}
          </button>
          <button className="btn primary" onClick={save} disabled={busy || !s.host || !s.user || (needsSecret && !secret) || needsKey}>
            {busy ? <><span className="spinner light" /> Saving…</> : editing ? "Save and test" : "Add and test"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Shows pasted key text without the secret part: header, a few dots, footer. */
function maskKey(text: string): string {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length < 3) return text;
  return `${lines[0]}\n••••••••••••••••••••••••••••••••  (${lines.length - 2} lines hidden)\n${lines[lines.length - 1]}`;
}
