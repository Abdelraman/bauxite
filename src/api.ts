import { invoke } from "@tauri-apps/api/core";
import type { Imported, ImportPlan } from "./remoteApi";

export type OrbStatus = {
  installed: boolean;
  appPresent: boolean;
  cliPath: string | null;
  version: string | null;
  running: boolean;
  brewPath: string | null;
};

export type Machine = {
  id: string;
  name: string;
  state: string;
  distro: string;
  distroVersion: string;
  arch: string;
  prettyName: string | null;
  username: string | null;
};

export const api = {
  orbStatus: () => invoke<OrbStatus>("orb_status"),
  orbStart: () => invoke<void>("orb_start"),
  orbInstallBrew: () => invoke<string>("orb_install_brew"),
  orbDownloadUrl: () => invoke<string>("orb_download_url"),
  machines: () => invoke<Machine[]>("machines_list"),
  machineStart: (name: string) => invoke<void>("machine_start", { name }),
  machineStop: (name: string) => invoke<void>("machine_stop", { name }),
  distros: () => invoke<Distro[]>("machine_distros"),
  machineCreate: (distro: string, version: string | null, name: string) =>
    invoke<void>("machine_create", { distro, version, name }),
  machineDelete: (name: string) => invoke<Settings>("machine_delete", { name }),
  settings: () => invoke<Settings>("settings_get"),
  setProjectsDir: (path: string) => invoke<Settings>("settings_set_projects_dir", { path }),
  setMachine: (name: string) => invoke<Settings>("settings_set_machine", { name }),
  /** Pinned commands are shared by every project of one kind. */
  setFavorites: (kind: ProjectKind, favorites: string[]) =>
    invoke<Settings>("settings_set_favorites", { kind, favorites }),
  setFonts: (ui: number | null, terminal: number | null, lineHeight: number | null) =>
    invoke<Settings>("settings_set_fonts", { ui, terminal, lineHeight }),
  projects: () => invoke<Project[]>("projects_scan"),
  termOpen: (machine: string, path: string, cols: number, rows: number) =>
    invoke<number>("term_open", { machine, path, cols, rows }),
  termOpenMac: (cols: number, rows: number) => invoke<number>("term_open_mac", { cols, rows }),
  termWrite: (id: number, data: string) => invoke<void>("term_write", { id, data }),
  termResize: (id: number, cols: number, rows: number) => invoke<void>("term_resize", { id, cols, rows }),
  termClose: (id: number) => invoke<void>("term_close", { id }),
  queueWorkers: () => invoke<Worker[]>("queue_workers"),
  queueLog: (path: string) => invoke<string[]>("queue_log", { path }),
  queueStart: (machine: string, path: string, queue: string | null, tries: number | null) =>
    invoke<Worker>("queue_start", { machine, path, queue, tries }),
  queueStop: (path: string) => invoke<Worker>("queue_stop", { path }),
  queueForget: (path: string) => invoke<void>("queue_forget", { path }),
  queueState: (machine: string, path: string) => invoke<QueueState>("queue_state", { machine, path }),
  queueAction: (machine: string, path: string, action: QueueAction, id: string | null = null) =>
    invoke<string>("queue_action", { machine, path, action, id }),
  reverbServers: () => invoke<Worker[]>("reverb_servers"),
  rustApps: (machine: string) => invoke<RustApp[]>("rust_apps", { machine }),
  reverbLog: (path: string) => invoke<string[]>("reverb_log", { path }),
  reverbStart: (machine: string, path: string) => invoke<Worker>("reverb_start", { machine, path }),
  reverbStop: (path: string) => invoke<Worker>("reverb_stop", { path }),
  reverbForget: (path: string) => invoke<void>("reverb_forget", { path }),
  reverbConfig: (path: string) => invoke<ReverbConfig>("reverb_config", { path }),
  autostartSetMachine: (machine: string | null) => invoke<void>("autostart_set_machine", { machine }),
  autostartStatus: () => invoke<AutostartStatus>("autostart_status"),
  autostartWorkers: () => invoke<Worker[]>("autostart_workers"),
  viteInfo: (path: string) => invoke<ViteInfo>("vite_info", { path }),
  octaneInfo: (path: string) => invoke<OctaneInfo>("octane_info", { path }),
  autostartServices: (path: string) => invoke<AutoService[]>("autostart_services", { path }),
  autostartLog: (path: string, kind: AutoKind) => invoke<string[]>("autostart_log", { path, kind }),
  autostartStart: (machine: string, path: string, kind: AutoKind) =>
    invoke<Worker>("autostart_start", { machine, path, kind }),
  autostartStop: (path: string, kind: AutoKind) => invoke<Worker>("autostart_stop", { path, kind }),
  autostartForget: (path: string, kind: AutoKind) => invoke<void>("autostart_forget", { path, kind }),
  setAutoServices: (on: boolean) => invoke<Settings>("settings_set_auto_services", { on }),
  setAutoConfigCache: (on: boolean) => invoke<Settings>("settings_set_auto_config_cache", { on }),
  setAutoUpdate: (on: boolean) => invoke<Settings>("settings_set_auto_update", { on }),
  setRemoteColors: (on: boolean) => invoke<Settings>("settings_set_remote_colors", { on }),
  backupInfo: () => invoke<BackupInfo>("backup_info"),
  /** Saves the chosen groups to `file`, encrypted. `keys`: the SSH key files servers point to as well. */
  backupExport: (file: string, password: string, include: BackupGroups, keys: boolean) =>
    invoke<BackupExported>("backup_export", { file, password, include, keys }),
  /** `workspace`: look for projects in the file's projects folder. */
  backupPreview: (file: string, password: string, workspace: boolean) => invoke<BackupPreview>("backup_preview", { file, password, workspace }),
  /** `replace` and `map` are as in `remoteApi.importFrom`. */
  backupImport: (file: string, password: string, include: BackupGroups, replace: string[], map: Record<string, string>) =>
    invoke<BackupDone>("backup_import", { file, password, include, replace, map }),
  setTheme: (theme: Theme) => invoke<Settings>("settings_set_theme", { theme }),
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  updateCheck: () => invoke<UpdateStatus>("update_check"),
  updateInstall: () => invoke<void>("update_install"),
  updateReleasesUrl: () => invoke<string>("update_releases_url"),
  updateRestartImpact: () => invoke<RestartImpact>("update_restart_impact"),
  setServiceDisabled: (path: string, kind: AutoKind, off: boolean) =>
    invoke<Settings>("settings_set_service_disabled", { path, kind, off }),
  services: (machine: string) => invoke<Service[]>("services_list", { machine }),
  serviceAction: (machine: string, unit: string, action: ServiceAction) =>
    invoke<void>("service_action", { machine, unit, action }),
  serviceLogs: (machine: string, unit: string) => invoke<string[]>("service_logs", { machine, unit }),
  serviceRemove: (machine: string, id: string, deleteData: boolean) =>
    invoke<void>("service_remove", { machine, id, deleteData }),
  /** Makes a PHP version the default for the CLI and the .test sites. */
  phpUse: (machine: string, version: string) => invoke<void>("php_use", { machine, version }),
  mailList: (machine: string, tag: string | null) => invoke<MailList>("mail_list", { machine, tag }),
  mailMessage: (machine: string, id: string) => invoke<MailMessage>("mail_message", { machine, id }),
  mailHeaders: (machine: string, id: string) => invoke<Record<string, string[]>>("mail_headers", { machine, id }),
  mailDelete: (machine: string, ids: string[], tag: string | null) => invoke<void>("mail_delete", { machine, ids, tag }),
  mailEnv: (path: string) => invoke<MailEnv>("mail_env", { path }),
  mailUseMailpit: (path: string) => invoke<MailEnv>("mail_use_mailpit", { path }),
  sitesStatus: () => invoke<SitesStatus>("sites_status"),
  sitesSetup: () => invoke<SitesStatus>("sites_setup"),
  sitesCaPath: () => invoke<string>("sites_ca_path"),
  catalogPreview: () => invoke<Entry[]>("catalog_preview"),
  probe: (name: string) => invoke<MachineReport>("machine_probe", { name }),
  machineStats: (name: string) => invoke<MachineStats>("machine_stats", { name }),
  install: (name: string, item: string, version: string | null, password: string | null = null) =>
    invoke<void>("machine_install", { name, item, version, password }),
};

/** Bauxite's own updates, also sent as the `update-status` event. */
export type UpdateStatus = {
  state: "idle" | "checking" | "up-to-date" | "available" | "downloading" | "ready" | "error";
  current: string;
  latest: string | null;
  notes: string | null;
  progress: number;
  received: number;
  total: number;
  error: string | null;
  /** Unix ms of the last finished check. */
  lastChecked: number | null;
  /** False in dev builds, which check but never install. */
  canInstall: boolean;
};

/** What a restart would stop. */
/** Where the app menu sits. */

/** The app's colours: follow macOS, or always light or dark. */
export type Theme = "system" | "light" | "dark";

export type RestartImpact = { terminals: number; services: number; recipes: number; transfers: number };

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type DistroVersion = { value: string; label: string; default: boolean };
export type Distro = { name: string; versions: DistroVersion[]; toolsSupported: boolean };

/** One link in the chain from a `.test` address to the site. */
export type SiteCheck = { id: string; label: string; ok: boolean; detail: string | null };
export type SitesStatus = {
  /** Setup ran once; the watcher keeps the certificate and nginx current. */
  enabled: boolean;
  checks: SiteCheck[];
  hosts: string[];
  /** orb-dev's dnsmasq is still running (harmless). */
  legacyDnsmasq: boolean;
  error: string | null;
};
/** The `sites-progress` event, one per setup step. */
export type SitesProgress = {
  step: "cert" | "trust" | "dns" | "resolver" | "machine";
  state: "running" | "done" | "skipped" | "failed";
  message: string | null;
};

export type Settings = {
  projectsDir: string | null;
  machine: string | null;
  /** Pinned terminal commands by project kind; every project of a kind shares a list. */
  favorites: Partial<Record<ProjectKind, string[]>>;
  uiFontSize: number | null;
  terminalFontSize: number | null;
  terminalLineHeight: number | null;
  /** Start a project's services on its first site visit. */
  autoServices: boolean;
  /** Services auto-start leaves alone, by project path. */
  disabledServices: Record<string, AutoKind[]>;
  /** Opt-in services (Vite, Octane) turned on for auto-start, by project path. */
  enabledServices: Record<string, AutoKind[]>;
  /** Laravel: run `php artisan config:cache` when `.env` changes. */
  autoConfigCache: boolean;
  /** `https://<folder>.test` is set up. */
  sitesEnabled: boolean;
  /** Download new Bauxite versions in the background. */
  autoUpdate: boolean;
  /** Servers' terminals wear the server's colour, unlike local ones. */
  remoteColors: boolean;
  /** The app's menu: a sidebar on the left, or a bar across the top. */
  /** Colours: follow macOS, or always light or dark. */
  theme: Theme;
};

/** The `env-cache` event: `.env` changed, so `config:cache` ran in the machine. */
export type EnvCacheEvent = {
  path: string;
  name: string;
  state: "running" | "done" | "failed";
  message: string | null;
};

export const UI_FONT = { min: 11, max: 20, default: 14 };
export const TERMINAL_FONT = { min: 9, max: 28, default: 13 };
export const TERMINAL_LINE_HEIGHT = { min: 1, max: 2, default: 1.25, step: 0.05 };

export type Status = "installed" | "suggested" | "optional";

export type Entry = {
  id: string;
  name: string;
  description: string;
  category: "core" | "language" | "service" | "shell";
  essential: boolean;
  needs: string[];
  versioned: boolean;
  asksPassword: boolean;
  status: Status;
  version: string | null;
  reason: string | null;
  missingNeeds: string[];
  versions: string[];
  defaultVersion: string | null;
};

export type Probe = {
  os: string;
  codename: string;
  supported: boolean;
  installed: Record<string, string>;
  phpVersions: string[];
  phpDefault: string | null;
  phpAvailable: string[];
};

/** Live resource use of a running machine. Byte counts are bytes, rates are bytes per second. */
export type MachineStats = {
  /** This machine's CPU use, percent of all cores. */
  cpu: number;
  /** The whole OrbStack VM's CPU use, percent of all cores. */
  vmCpu: number;
  cores: number;
  load: [number, number, number];
  memoryUsed: number;
  memoryTotal: number;
  memoryCache: number;
  vmMemoryUsed: number;
  swapUsed: number;
  swapTotal: number;
  diskUsed: number;
  diskTotal: number;
  netRx: number;
  netTx: number;
  netRxTotal: number;
  netTxTotal: number;
  uptime: number;
  processes: number;
  /** Busiest first; cpu is percent of one core. */
  top: { pid: number; name: string; cpu: number; memory: number }[];
};

export type MachineReport = { probe: Probe; entries: Entry[]; usedProjects: boolean };

export type ProjectKind =
  | "laravel-rust"
  | "rust"
  | "laravel"
  | "php"
  | "node"
  | "static"
  | "unknown";

/** A Laravel-for-Rust app the on-demand daemon in the machine knows (started by visiting its .test site). */
export type RustApp = {
  /** The folder name. */
  site: string;
  port: number;
  /** `running`, `building`, `stopped` or `exited N`. */
  status: string;
  /** Seconds since its last request, while running. */
  idle: number | null;
  url: string;
};

export type Project = {
  name: string;
  path: string;
  kind: ProjectKind;
  hasPackageJson: boolean;
  /** composer.json requires laravel/reverb. */
  hasReverb: boolean;
  /** composer.json requires laravel/octane. */
  hasOctane: boolean;
  /** Queues run with Horizon (laravel/horizon and QUEUE_CONNECTION=redis). */
  hasHorizon: boolean;
  /** package.json's dev script (`vite`…), when there is one. */
  devScript: string | null;
  host: string | null;
};

export type InstallLine = { machine: string; item: string; line: string };

export type TermOutput = { id: number; data: string };

export type Worker = {
  path: string;
  machine: string;
  queue: string | null;
  startedAt: number;
  running: boolean;
  stopping: boolean;
  exit: string | null;
  /** Started by auto-start on a site visit, not by hand. */
  auto: boolean;
};

export type QueueLogLine = { path: string; line: string };

export type FailedJob = {
  id: string;
  connection: string | null;
  queue: string | null;
  job: string | null;
  failedAt: string | null;
  error: string | null;
};

export type QueueState = {
  connection: string | null;
  pending: number | null;
  failed: FailedJob[];
  error: string | null;
  failedError: string | null;
};

export type QueueAction = "retry" | "retry-all" | "forget" | "flush" | "clear" | "restart";

export const isLaravel = (k: ProjectKind) => k === "laravel";

/** Reverb settings from the project's .env (the app secret stays out). */
export type ReverbConfig = {
  hasEnv: boolean;
  broadcastConnection: string | null;
  appId: string | null;
  appKey: string | null;
  hasSecret: boolean;
  host: string | null;
  port: string | null;
  scheme: string | null;
  serverHost: string;
  serverPort: number;
  tls: boolean;
};

export type ServiceGroup = "database" | "cache" | "mail" | "web" | "app";
export type ServiceAction = "start" | "stop" | "restart";

export type Service = {
  id: string;
  unit: string;
  name: string;
  group: ServiceGroup;
  /** The catalog item that installs it. */
  catalog: string | null;
  version: string | null;
  /** systemd ActiveState: active, inactive, failed, activating, deactivating. */
  active: string;
  sub: string;
  enabled: boolean;
  since: number | null;
  pid: number | null;
  memory: number | null;
  ports: { port: number; label: string; listening: boolean }[];
  /** Bauxite can uninstall it. */
  removable: boolean;
  /** PHP-FPM only: the version the php command and the .test sites run. */
  isDefault: boolean;
};

/** Mailpit's own JSON shapes (API v1). */
export type MailAddress = { Name: string; Address: string };
export type MailSummary = {
  ID: string;
  MessageID: string;
  Read: boolean;
  From: MailAddress | null;
  To: MailAddress[] | null;
  Cc: MailAddress[] | null;
  Subject: string;
  Created: string;
  Tags: string[] | null;
  Snippet: string;
  Size: number;
  Attachments: number;
};
export type MailList = { total: number; unread: number; messages_count: number; messages: MailSummary[] };
export type MailAttachment = { PartID: string; FileName: string; ContentType: string; Size: number };
export type MailMessage = {
  ID: string;
  From: MailAddress | null;
  To: MailAddress[] | null;
  Cc: MailAddress[] | null;
  Bcc: MailAddress[] | null;
  ReplyTo: MailAddress[] | null;
  Subject: string;
  Date: string;
  Tags: string[] | null;
  Text: string;
  HTML: string;
  Size: number;
  Attachments: MailAttachment[] | null;
};

export type MailEnv = {
  hasEnv: boolean;
  mailer: string | null;
  host: string | null;
  port: string | null;
  username: string | null;
  from: string | null;
  tag: string;
  ready: boolean;
};

export const MAILPIT_DOWN = "Mailpit isn't running";

export type AutoKind = "reverb" | "horizon" | "queue" | "scheduler" | "pulse" | "vite" | "octane";

/** A service a project uses, as auto-start sees it. */
export type AutoService = {
  kind: AutoKind;
  command: string;
  /** What gave it away, e.g. "BROADCAST_CONNECTION=reverb". */
  reason: string;
  /** Auto-start leaves it alone in this project. */
  disabled: boolean;
  /** The key its log lines and updates carry. */
  key: string;
  worker: Worker | null;
};

export type ViteInfo = {
  devScript: string | null;
  viteVersion: string | null;
  hasNodeModules: boolean;
  configFile: string | null;
  /** public/hot: where Laravel loads assets from while the dev server runs. */
  hotUrl: string | null;
};

export type OctaneInfo = {
  /** frankenphp, swoole, roadrunner or openswoole. */
  server: string;
  /** Where the server came from: ".env" or "config/octane.php". */
  serverFrom: string;
  /** OCTANE_PORT, or 8000. A running server may hold another one: its worker's `queue`. */
  port: number;
  /** .env sets OCTANE_PORT. */
  fixedPort: boolean;
  /** laravel/octane from composer.lock. */
  version: string | null;
  /** The server binary in the project (frankenphp, rr), when the server needs one. */
  binary: string | null;
  hasBinary: boolean;
  /** A Linux build, so it runs in the machine. */
  linuxBinary: boolean;
  /** chokidar is installed, so --watch reloads workers on code changes. */
  canWatch: boolean;
};

export type AutostartStatus = { machine: string | null; watching: boolean; error: string | null };

/** Minutes of no requests before auto-started services stop. */
export const AUTOSTART_IDLE_MIN = 15;

// ---- Backup ----

export type BackupGroups = Record<"appearance" | "behavior" | "favorites" | "services" | "servers" | "workspace", boolean>;
export type BackupInfo = {
  favorites: number;
  /** Projects with auto-start choices of their own. */
  services: number;
  servers: number;
  keyFiles: string[];
  /** Servers using the SSH agent or default keys, which aren't exported. */
  agentServers: number;
  projectsDir: string | null;
  machine: string | null;
};
export type BackupExported = { servers: number; keys: number; unreadKeys: string[] };
type BackupChange = { name: string; from: string; to: string };
/** What importing each group would change; null when it isn't in the file. */
export type BackupPreview = {
  appearance: BackupChange[] | null;
  behavior: BackupChange[] | null;
  /** Commands that would be added. */
  favorites: string[] | null;
  /** Projects whose choices would change. */
  services: string[] | null;
  servers: ImportPlan | null;
  workspace: { projectsDir: string | null; folderFound: boolean; machine: string | null; machineFound: boolean; sites: boolean } | null;
  projects: { name: string; path: string }[];
};
/** `sites`: .test domains were on in the file and need setting up here. */
export type BackupDone = { settings: Settings; servers: Imported | null; sites: boolean };
