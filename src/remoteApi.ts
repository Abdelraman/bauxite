import { invoke } from "@tauri-apps/api/core";
import type { ShellIO } from "./useShell";

export type RemoteAuth = "agent" | "key" | "password";
export type RemoteColor = "red" | "amber" | "green" | "blue" | "violet" | "gray";
export const REMOTE_COLORS: RemoteColor[] = ["red", "amber", "green", "blue", "violet", "gray"];

/** A server a project deploys to (stored in `remotes.json`; secrets in the Keychain). */
export type RemoteServer = {
  id: string;
  label: string;
  color: RemoteColor;
  host: string;
  port: number;
  user: string;
  auth: RemoteAuth;
  keyPath: string | null;
  /** The project's folder on the server. */
  remotePath: string;
  deploySteps: string[];
  /** Relative to remotePath unless absolute. */
  logFile: string;
  /** What it runs, detected on connect; null until then. */
  os?: ServerOs | null;
};

/** From the server's /etc/os-release. */
export type ServerOs = { id: string; idLike: string; name: string; version: string; pretty: string };

export type SshHost = { alias: string; host: string; user: string | null; port: number | null; identityFile: string | null };
export type RemoteTest = { system: string; folderOk: boolean; folder: string };

export type SftpEntry = { name: string; path: string; isDir: boolean; isLink: boolean; size: number; mtime: number; mode: number };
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
  | { kind: "step"; serverId: string; index: number; state: StepState; code: number | null }
  | { kind: "output"; serverId: string; data: string }
  | { kind: "done"; serverId: string; ok: boolean; stopped: boolean; failedAt: number | null };
export type TailOutput = { serverId: string; data: string };
export type TailEnd = { serverId: string; error: string | null };

/** The error a connection gives for a host key that isn't in ~/.ssh/known_hosts yet. */
export function unknownHostKey(e: string): { fingerprint: string; algorithm: string } | null {
  const [tag, fingerprint, algorithm] = e.split("|");
  return tag === "HOSTKEY_UNKNOWN" && fingerprint ? { fingerprint, algorithm: algorithm ?? "" } : null;
}

export const remoteApi = {
  servers: (path: string) => invoke<RemoteServer[]>("remote_servers", { path }),
  /** `secret`: undefined keeps the saved one, "" removes it. */
  save: (path: string, server: RemoteServer, secret?: string) =>
    invoke<{ server: RemoteServer; servers: RemoteServer[] }>("remote_save", { path, server, secret: secret ?? null }),
  remove: (path: string, id: string) => invoke<RemoteServer[]>("remote_delete", { path, id }),
  hasSecret: (id: string) => invoke<boolean>("remote_has_secret", { id }),
  sshConfigHosts: () => invoke<SshHost[]>("remote_ssh_config_hosts"),
  defaultSteps: () => invoke<string[]>("remote_default_steps"),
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
  deployStop: (id: string) => invoke<void>("remote_deploy_stop", { id }),
  tailStart: (path: string, id: string) => invoke<void>("remote_tail_start", { path, id }),
  tailStop: (id: string) => invoke<void>("remote_tail_stop", { id }),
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
