import { invoke } from "@tauri-apps/api/core";
import type { ShellIO } from "./useShell";

export type RemoteAuth = "agent" | "key" | "password";
export type RemoteColor = "red" | "amber" | "green" | "blue" | "violet" | "gray";
export const REMOTE_COLORS: RemoteColor[] = ["red", "amber", "green", "blue", "violet", "gray"];

/**
 * A server as one project sees it: its address and login (shared by every project that
 * uses it, stored once in `servers.json`; secrets in the Keychain) plus this project's
 * folder, deploy steps and log file. On the Servers page the folder is `~`.
 */
export type RemoteServer = {
  /** The server's id: the same in every project that uses it. */
  id: string;
  label: string;
  color: RemoteColor;
  host: string;
  port: number;
  user: string;
  auth: RemoteAuth;
  keyPath: string | null;
  /** A pasted private key is saved in the Keychain (instead of a key file). */
  keySaved: boolean;
  /** The project's folder on the server. */
  remotePath: string;
  deploySteps: string[];
  /** Relative to remotePath unless absolute. */
  logFile: string;
  /** What it runs, detected on connect; null until then. */
  os?: ServerOs | null;
  /** The project this view is for, as the backend stores it ("" on the Servers page). Read-only. */
  project?: string;
};

/** Production-looking servers ask before deploying, and their terminals get a red header. */
export const risky = (s: RemoteServer) => s.color === "red" || /prod|live/i.test(s.label);

/** A server on the Servers page, with the projects that use it. */
export type ServerUse = RemoteServer & {
  /** Paths of the projects linked to it. */
  projects: string[];
  /** Folder names of projects not on this Mac yet that will use it. */
  waiting: string[];
};

/** What importing a servers file would do. */
export type ImportPlan = {
  servers: {
    id: string;
    label: string;
    color: RemoteColor;
    address: string;
    /** The server here with the same address and user. */
    existing: string | null;
    existingLabel: string | null;
    hasSecret: boolean;
    /** Its key file, when it isn't on this Mac. */
    missingKey: string | null;
  }[];
  projects: { name: string; path: string | null; servers: string[] }[];
};
export type Imported = { added: number; replaced: number; kept: number; linked: number; waiting: number };

/** Sent on `window` when saved servers or their links changed, so every open list reloads. */
export const SERVERS_CHANGED = "bauxite:servers-changed";
export const serversChanged = () => window.dispatchEvent(new Event(SERVERS_CHANGED));
/** Tells the open lists once the change is saved. */
export async function changing<T>(call: Promise<T>): Promise<T> {
  const out = await call;
  serversChanged();
  return out;
}

/** From the server's /etc/os-release. */
export type ServerOs = { id: string; idLike: string; name: string; version: string; pretty: string };

export type SshHost = { alias: string; host: string; user: string | null; port: number | null; identityFile: string | null };
export type RemoteTest = { system: string; folderOk: boolean; folder: string };

export type SftpEntry = { name: string; path: string; isDir: boolean; isLink: boolean; size: number; mtime: number; mode: number };
export type SftpText = { text: string; mtime: number; size: number };
export type SftpListing = { path: string; entries: SftpEntry[] };
export type SftpSearch = { entries: SftpEntry[]; truncated: boolean };
export type Transfer = {
  transferId: string;
  serverId: string;
  direction: "upload" | "download";
  name: string;
  transferred: number;
  total: number;
  done: boolean;
  error: string | null;
};

export type GitAccessState =
  | "ok" | "needs-token" | "denied" | "host-key" | "not-found"
  | "no-folder" | "no-repo" | "no-remote" | "timeout" | "error";
export type RepoRemote = {
  url: string;
  host: string;
  path: string;
  scheme: "https" | "ssh";
  port: number | null;
  provider: "github" | "gitlab" | "bitbucket" | "other";
  sshUrl: string;
  keysUrl: string | null;
  tokenInUrl: boolean;
};
export type DeployKey = { path: string; publicKey: string; inUse: boolean };
/** Whether git on the server reaches origin without a token. */
export type GitAccess = { access: GitAccessState; detail: string; remote: RepoRemote | null; key: DeployKey | null };

export type StepState = "running" | "ok" | "failed" | "stopped";
export type DeployEvent =
  | { kind: "step"; serverId: string; project: string; index: number; state: StepState; code: number | null }
  | { kind: "output"; serverId: string; project: string; data: string }
  | { kind: "done"; serverId: string; project: string; ok: boolean; stopped: boolean; failedAt: number | null };
/** `project`: whose log it is (one server can hold several projects). */
export type TailOutput = { serverId: string; project: string; data: string };
export type TailEnd = { serverId: string; project: string; error: string | null };

/** The error a connection gives for a host key that isn't in ~/.ssh/known_hosts yet. */
export function unknownHostKey(e: string): { fingerprint: string; algorithm: string } | null {
  const [tag, fingerprint, algorithm] = e.split("|");
  return tag === "HOSTKEY_UNKNOWN" && fingerprint ? { fingerprint, algorithm: algorithm ?? "" } : null;
}

export const remoteApi = {
  servers: (path: string) => invoke<RemoteServer[]>("remote_servers", { path }),
  /** Saves the order of the project's servers. */
  reorder: (path: string, ids: string[]) => invoke<RemoteServer[]>("remote_reorder", { path, ids }),
  /** Recolours a server (everywhere it's used) without testing or reconnecting. */
  setColor: (path: string, id: string, color: RemoteColor) => changing(invoke<RemoteServer[]>("remote_set_color", { path, id, color })),
  /** Every server, with the projects that use it. */
  allServers: () => invoke<ServerUse[]>("remote_all_servers"),
  /**
   * Adds or updates a server; for a project (`path` not "") also links it with its folder,
   * deploy steps and log file. `secret`: undefined keeps the saved one, "" removes it.
   * `keyText`: a pasted private key.
   */
  save: (path: string, server: RemoteServer, secret?: string, keyText?: string) =>
    changing(
      invoke<{ server: RemoteServer; servers: RemoteServer[] }>("remote_save", { path, server, secret: secret ?? null, keyText: keyText ?? null }),
    ),
  /** In a project: unlinks the server. With path "": deletes it everywhere. */
  remove: (path: string, id: string) => changing(invoke<RemoteServer[]>("remote_delete", { path, id })),
  /** Saves every server (and its secrets) to `file`, encrypted with `password`. Gives the count. */
  exportTo: (file: string, password: string) => invoke<number>("remote_export", { file, password }),
  importPreview: (file: string, password: string) => invoke<ImportPlan>("remote_import_preview", { file, password }),
  /** `replace`: file server ids that replace the one here. `map`: project folder name → project path. */
  importFrom: (file: string, password: string, replace: string[], map: Record<string, string>) =>
    changing(invoke<Imported>("remote_import", { file, password, replace, map })),
  hasSecret: (id: string) => invoke<boolean>("remote_has_secret", { id }),
  sshConfigHosts: () => invoke<SshHost[]>("remote_ssh_config_hosts"),
  /** Laravel deploy steps; Horizon is terminated instead of queue:restart, and with Octane they end in octane:reload. */
  defaultSteps: (octane: boolean, horizon: boolean) => invoke<string[]>("remote_default_steps", { octane, horizon }),
  test: (path: string, id: string) => invoke<RemoteTest>("remote_test", { path, id }),
  detectOs: (path: string, id: string) => invoke<RemoteServer[]>("remote_detect_os", { path, id }),
  trustHost: (path: string, id: string, fingerprint: string) => invoke<void>("remote_trust_host", { path, id, fingerprint }),

  disconnect: (id: string) => invoke<void>("remote_disconnect", { id }),
  shellOpen: (path: string, id: string, cols: number, rows: number) => invoke<number>("remote_shell_open", { path, id, cols, rows }),
  /** Commands typed in the server's terminal, oldest first. */
  history: (id: string) => invoke<string[]>("remote_history", { id }),
  historyAdd: (id: string, command: string) => invoke<void>("remote_history_add", { id, command }),
  /** One server's history, or every server's with no id. */
  historyClear: (id?: string) => invoke<void>("remote_history_clear", { id: id ?? null }),

  list: (path: string, id: string, dir: string) => invoke<SftpListing>("sftp_list", { path, id, dir }),
  search: (path: string, id: string, dir: string, query: string) => invoke<SftpSearch>("sftp_search", { path, id, dir, query }),
  mkdir: (path: string, id: string, dir: string) => invoke<void>("sftp_mkdir", { path, id, dir }),
  rename: (path: string, id: string, from: string, to: string) => invoke<void>("sftp_rename", { path, id, from, to }),
  readText: (path: string, id: string, file: string) => invoke<SftpText>("sftp_read_text", { path, id, file }),
  /** `expectedMtime`: refuse if the file changed on the server since then; undefined overwrites. */
  writeText: (path: string, id: string, file: string, text: string, expectedMtime?: number) =>
    invoke<SftpText>("sftp_write_text", { path, id, file, text, expectedMtime: expectedMtime ?? null }),
  remove_: (path: string, id: string, paths: string[]) => invoke<void>("sftp_delete", { path, id, paths }),
  download: (path: string, id: string, paths: string[], localDir: string, transferId: string) =>
    invoke<void>("sftp_download", { path, id, paths, localDir, transferId }),
  upload: (path: string, id: string, paths: string[], dir: string, transferId: string) =>
    invoke<void>("sftp_upload", { path, id, paths, dir, transferId }),
  cancelTransfer: (transferId: string) => invoke<void>("sftp_cancel", { transferId }),

  gitAccess: (path: string, id: string) => invoke<GitAccess>("remote_git_access", { path, id }),
  gitCreateKey: (path: string, id: string) => invoke<GitAccess>("remote_git_create_key", { path, id }),
  gitConnect: (path: string, id: string) => invoke<GitAccess>("remote_git_connect", { path, id }),

  deploy: (path: string, id: string, from: number) => invoke<void>("remote_deploy", { path, id, from }),
  deployStop: (path: string, id: string) => invoke<void>("remote_deploy_stop", { path, id }),
  tailStart: (path: string, id: string) => invoke<void>("remote_tail_start", { path, id }),
  tailStop: (path: string, id: string) => invoke<void>("remote_tail_stop", { path, id }),
};

export const REMOTE_IO: ShellIO = {
  write: (id, data) => invoke<void>("remote_shell_write", { id, data }),
  resize: (id, cols, rows) => invoke<void>("remote_shell_resize", { id, cols, rows }),
  close: (id) => invoke<void>("remote_shell_close", { id }),
  outputEvent: "remote-output",
  exitEvent: "remote-exit",
};

export const newServer = (): RemoteServer => ({
  id: "",
  label: "Production",
  color: "red",
  host: "",
  port: 22,
  user: "",
  auth: "agent",
  keyPath: null,
  keySaved: false,
  remotePath: "",
  deploySteps: [],
  logFile: "",
  os: null,
});

/** `Ubuntu 24.04 LTS`, `RHEL 9.4`, `Debian 12`…: short enough for a tag. */
export function osShort(os: ServerOs): string {
  const name = (os.name || os.id).replace(/ GNU\/Linux$/, "").replace(/^Red Hat Enterprise Linux.*/, "RHEL");
  const lts = /\bLTS\b/.test(os.pretty) ? "LTS" : "";
  return [name, os.version, lts].filter(Boolean).join(" ");
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export const randomId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
