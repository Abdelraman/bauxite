// Browser-only preview: fakes the Rust backend so the UI can be designed in a
// normal browser (`npm run dev`, then open http://localhost:1420/?state=running).
// ?state=missing | stopped | running   ?dark  ?empty (no machines)  ?stopped (machines stopped)
import { dbMock } from "./mockDb";
import { recipeMock, trustMock } from "./mockRecipes";
import { emit } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";

const q = new URLSearchParams(location.search);
const state = q.get("state") ?? "running";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const machines = q.has("empty")
  ? []
  : [
      { id: "1", name: "ubuntu", state: q.has("stopped") ? "stopped" : "running", distro: "ubuntu", distroVersion: "noble", arch: "arm64", prettyName: "Ubuntu 24.04.1 LTS", username: "abdelrahman" },
      { id: "2", name: "debian-lab", state: "stopped", distro: "debian", distroVersion: "bookworm", arch: "arm64", prettyName: null, username: "abdelrahman" },
    ];

const item = (id: string, name: string, description: string, category: string, extra: object) => ({
  id, name, description, category, essential: false, needs: [], versioned: false, asksPassword: id === "mysql" || id === "postgres",
  status: "optional", version: null, reason: null, missingNeeds: [], versions: [], defaultVersion: null, ...extra,
});

const report = {
  usedProjects: true,
  probe: { os: "ubuntu", codename: "noble", supported: true, installed: {}, phpVersions: ["8.3", "8.5"], phpDefault: "8.3", phpAvailable: [] },
  entries: [
    item("base", "Base tools", "curl, git, zip, build-essential, python3", "core", { status: "installed", version: "git version 2.43.0" }),
    item("nginx", "nginx", "Serves your sites at <folder>.test", "core", { status: "installed", version: "1.24.0" }),
    item("php", "PHP", "PHP-FPM + CLI with the common Laravel extensions (packages.sury.org)", "language", { status: "installed", version: "8.3, 8.5", versioned: true, versions: ["8.6", "8.4", "8.2"], defaultVersion: "8.6" }),
    item("composer", "Composer", "PHP dependency manager (latest, signature checked)", "language", { status: "installed", version: "2.11.4" }),
    item("node", "Node.js", "Node + npm from NodeSource, for Vite and front-end builds", "language", { status: "suggested", reason: "Your projects folder has projects with package.json", versioned: true, versions: ["26", "24", "22"], defaultVersion: "22" }),
    item("rust", "Rust", "rustup + cargo, for Laravel for Rust apps", "language", { status: "suggested", reason: "Your projects folder has Rust projects" }),
    item("redis", "Redis", "Cache, queues and sessions", "service", { status: "installed", version: "7.0.15" }),
    item("mysql", "MariaDB", "MySQL-compatible database server, root user with a password", "service", {}),
    item("postgres", "PostgreSQL", "PostgreSQL server, postgres user with a password", "service", {}),
    item("zsh", "zsh + oh-my-zsh", "Nicer shell with autosuggestions, as your login shell", "shell", {}),
  ],
};

const projects = [
  ["awards", "laravel", true], ["bil", "laravel", true], ["claudy", "node", true], ["event_demo", "php", false],
  ["orb-dev", "unknown", false], ["vuex5_rust", "laravel-rust", true], ["Landing Page", "static", false], ["cli-tool", "rust", false],
  ["asc", "laravel", true], ["bah", "laravel", true], ["building", "laravel", true], ["cards", "php", false],
  ["dine", "laravel", true], ["etlalh", "laravel", true], ["fpf", "laravel", true], ["fur", "laravel", true],
  ["insta", "laravel", true], ["kash", "php", false], ["liwa", "laravel", true], ["mnhl", "laravel", true],
  ["places", "laravel", true], ["portal", "laravel", true], ["provider", "laravel", true], ["rating", "php", false],
  ["self_booking", "node", true], ["tic", "laravel", true], ["vuex", "node", true], ["bilkilo-uiux", "static", false],
].map(([name, kind, pkg]) => ({
  name, kind, hasPackageJson: pkg, hasReverb: ["dine", "asc", "bah", "awards"].includes(name as string), hasOctane: ["dine", "bil", "bah", "insta"].includes(name as string), hasHorizon: ["dine", "bil"].includes(name as string), devScript: pkg ? "vite" : null, path: `/Users/you/www/${name}`,
  host: /^[a-z0-9][a-z0-9_-]*$/.test(name as string) ? `${(name as string).replace(/_/g, "-")}.test` : null,
}));

// ?update=ready | available | downloading | error | dev
const upMode = q.get("update") ?? "uptodate";
let update: any = {
  state: ({ ready: "ready", available: "available", downloading: "downloading", error: "error" } as Record<string, string>)[upMode] ?? "up-to-date",
  current: "0.1.0", latest: upMode === "uptodate" || upMode === "dev" ? "0.1.0" : "0.1.3", notes: null,
  progress: 0.42, received: 7_340_032, total: 17_476_198,
  error: upMode === "error" ? "Couldn't reach GitHub. Check your connection." : null,
  lastChecked: Date.now() - 4 * 60_000, canInstall: upMode !== "dev",
};
const setUpdate = (patch: object) => { update = { ...update, ...patch }; emit("update-status", update); };

let termSeq = 0;
const workers: Record<string, any> = {};
// bil has a queue worker started by hand, so two projects show as running.
if (!q.has("idle")) workers["/Users/you/www/bil"] = { path: "/Users/you/www/bil", machine: "ubuntu", queue: "default", startedAt: Math.floor(Date.now() / 1000) - 900, running: true, stopping: false, exit: null, auto: false };
const workerLogs: Record<string, string[]> = {};
const reverbs: Record<string, any> = {};
const reverbLogs: Record<string, string[]> = {};
const queueState = {
  connection: "redis", pending: 3, error: null, failedError: null,
  failed: [1, 2, 3].map((i) => ({
    id: `3dcf6b54-fd43-4ade-aeeb-de91baacde2${i}`, connection: "redis", queue: "default",
    job: "App\\Notifications\\MobileVerificationCodeCreated", failedAt: `2026-12-07 22:01:0${i}`,
    error: "RuntimeException: MSG91 WhatsApp send was not accepted for App\\Notifications\\MobileVerificationCodeCreated in /Users/you/www/dine/app/Notifications/Channels/WhatsAppChannel.php:49",
  })) as any[],
};

const now = () => Math.floor(Date.now() / 1000);
const svc = (id: string, unit: string, name: string, group: string, catalog: string | null, version: string | null, ports: [number, string][], extra: object = {}) => ({
  id, unit, name, group, catalog, version, active: "active", sub: "running", enabled: true, since: now() - 3600 * 7 - 1260,
  pid: 1800, memory: 46972928, removable: id !== "orb-rust", isDefault: id === "php-8.3", ports: ports.map(([port, label]) => ({ port, label, listening: true })), ...extra,
});
const services: any[] = [
  svc("mariadb", "mariadb", "MariaDB", "database", "mysql", "10.11.13", [[3306, "MySQL"]], { memory: 302755840 }),
  svc("postgres", "postgresql@16-main", "PostgreSQL", "database", "postgres", "16", [[5432, "PostgreSQL"]], { active: "failed", sub: "failed", since: null, pid: null, memory: null, ports: [{ port: 5432, label: "PostgreSQL", listening: false }] }),
  svc("redis", "redis-server", "Redis", "cache", "redis", "7.0.15", [[6379, "Redis"]], { memory: 25665536 }),
  svc("nginx", "nginx", "nginx", "web", "nginx", "1.24.0 (Ubuntu)", [[80, "HTTP"], [443, "HTTPS"]]),
  svc("php-8.3", "php8.3-fpm", "PHP-FPM 8.3", "web", "php", "8.3.37", [], { memory: 246218752 }),
  svc("php-8.5", "php8.5-fpm", "PHP-FPM 8.5", "web", "php", "8.5.13", [], { active: "inactive", sub: "dead", enabled: false, since: null, memory: null, pid: null }),
  svc("orb-rust", "orb-rust", "Rust apps", "app", null, null, [], { since: now() - 1500, memory: 84766720 }),
];
if (q.has("mailpit")) services.splice(3, 0, svc("mailpit", "mailpit", "Mailpit", "mail", "mailpit", "1.27.4", [[1025, "SMTP"], [8025, "Inbox"]], { memory: 18874368 }));
const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60000).toISOString();
const mails: any[] = [
  { ID: "m1", Subject: "Your order #10482 is on its way", From: { Name: "Dine", Address: "orders@dine.test" }, To: [{ Name: "Sara Hassan", Address: "sara@example.com" }], Tags: ["dine"], Read: false, Created: iso(2), Attachments: 1, Size: 48211,
    Snippet: "Hi Sara, good news: the kitchen finished your order and a driver picked it up. Track it live from the app.",
    HTML: `<div style="max-width:560px;margin:0 auto;font-family:-apple-system,sans-serif"><div style="background:#ff2d20;color:#fff;padding:22px 26px;border-radius:12px 12px 0 0"><b style="font-size:20px">Dine</b></div><div style="border:1px solid #eee;border-top:0;padding:26px;border-radius:0 0 12px 12px"><h2 style="margin:0 0 10px">Your order is on its way</h2><p>Hi Sara, good news: the kitchen finished order <b>#10482</b> and a driver picked it up.</p><table style="width:100%;border-collapse:collapse;margin:18px 0"><tr><td style="padding:8px 0;border-bottom:1px solid #eee">2 × Chicken shawarma</td><td style="text-align:right;border-bottom:1px solid #eee">EGP 240</td></tr><tr><td style="padding:8px 0;border-bottom:1px solid #eee">1 × Lentil soup</td><td style="text-align:right;border-bottom:1px solid #eee">EGP 65</td></tr><tr><td style="padding:8px 0"><b>Total</b></td><td style="text-align:right"><b>EGP 305</b></td></tr></table><a href="https://dine.test/orders/10482" style="display:inline-block;background:#1b1b18;color:#fff;padding:11px 18px;border-radius:8px;text-decoration:none">Track your order</a></div></div>`,
    Text: "Hi Sara,\n\nGood news: the kitchen finished order #10482 and a driver picked it up.\n\nTrack it: https://dine.test/orders/10482" },
  { ID: "m2", Subject: "Verify your mobile number", From: { Name: "Dine", Address: "no-reply@dine.test" }, To: [{ Name: "", Address: "omar@example.com" }], Tags: ["dine"], Read: false, Created: iso(14), Attachments: 0, Size: 9120,
    Snippet: "Your verification code is 482 913. It expires in 10 minutes.", HTML: `<div style="font-family:sans-serif;padding:8px"><p>Your verification code is</p><p style="font-size:32px;letter-spacing:6px;font-weight:700">482 913</p><p style="color:#777">It expires in 10 minutes.</p></div>`, Text: "Your verification code is 482 913." },
  { ID: "m3", Subject: "Reset your password", From: { Name: "Dine", Address: "no-reply@dine.test" }, To: [{ Name: "Admin", Address: "admin@dine.test" }], Tags: ["dine"], Read: true, Created: iso(190), Attachments: 0, Size: 11200,
    Snippet: "You are receiving this email because we received a password reset request for your account.", HTML: `<p style="font-family:sans-serif">You are receiving this email because we received a password reset request for your account.</p>`, Text: "Reset your password" },
  { ID: "m4", Subject: "Weekly report: 1,284 bookings", From: { Name: "Bil", Address: "reports@bil.test" }, To: [{ Name: "", Address: "team@bil.test" }], Tags: ["bil"], Read: true, Created: iso(60 * 30), Attachments: 2, Size: 210400,
    Snippet: "Bookings were up 12% on last week. The full report is attached.", HTML: "", Text: "Bookings were up 12% on last week.\nThe full report is attached." },
];
let mailEnv = { hasEnv: true, mailer: "log", host: "127.0.0.1", port: "2525", username: null as string | null, from: "hello@example.com", tag: "dine", ready: false };

/** Auto-start leaves these alone unless turned on per project. */
const OPT_IN = ["reverb", "queue", "scheduler", "pulse", "vite", "octane"];
let settings = { projectsDir: "/Users/you/www", machine: "ubuntu", favorites: { laravel: ["php artisan migrate:fresh --seed", "npm run dev"], "laravel-rust": ["cargo run"] } as Record<string, string[]>, uiFontSize: null as number | null, terminalFontSize: null as number | null, terminalLineHeight: null as number | null, autoServices: !q.has("autooff"), disabledServices: { "/Users/you/www/dine": ["pulse"] } as Record<string, string[]>, enabledServices: { "/Users/you/www/dine": ["vite"] } as Record<string, string[]>, autoConfigCache: !q.has("cacheoff"), autoUpdate: !q.has("updateoff"), sitesEnabled: q.has("sites"), remoteColors: !q.has("remoteplain"), theme: (q.get("theme") ?? "system") as "system" | "light" | "dark" };

// Auto-start: dine was opened a few minutes ago, so its services run.
const AUTO: [string, string, string][] = [
  ["reverb", "php artisan reverb:start --debug", "BROADCAST_CONNECTION=reverb"],
  ["horizon", "php artisan horizon", "laravel/horizon with QUEUE_CONNECTION=redis"],
  ["scheduler", "php artisan schedule:work", "withSchedule() in bootstrap/app.php"],
  ["pulse", "php artisan pulse:work", "laravel/pulse with PULSE_INGEST_DRIVER=redis"],
  ["vite", "npm run dev", "a dev script in package.json"],
  ["octane", "php artisan octane:start", "laravel/octane with OCTANE_SERVER=frankenphp"],
];
const autoWorkers: Record<string, any> = {};
const autoLogs: Record<string, string[]> = {};
const autoKey = (path: string, kind: string) => `${path}#${kind}`;
const AUTO_LINES: Record<string, string[]> = {
  reverb: ["  INFO  Starting secure server on 0.0.0.0:6001 (dine.test).", "  Connection Established 401234.88213", "  Message Received 401234.88213"],
  horizon: ["  INFO  Horizon started successfully."],
  scheduler: ["  INFO  Running scheduled tasks every minute.", "  2026-12-17 23:51:00 Running [App\\Jobs\\SendScheduledAlertsJob] ..... 18.42ms DONE"],
  pulse: ["  INFO  Pulse worker started."],
  octane: [
    "   INFO  Server running…", "", "  Local: http://0.0.0.0:8000", "", "  Press Ctrl+C to stop the server", "",
    "  200    GET / .................................................. 41.27 ms",
    "  200    GET /orders ............................................ 18.05 ms",
    "  302    POST /login ............................................ 92.40 ms",
    "  200    GET /api/tables ......................................... 6.12 ms",
    "  404    GET /favicon.png ......................................... 1.03 ms",
    "  200    GET /dashboard ......................................... 23.66 ms",
    "  500    POST /api/orders/112/pay ............................... 64.88 ms",
    "  200    GET /api/tables ......................................... 5.71 ms",
  ],
  vite: ["> dev", "> vite", "", "  VITE v7.2.4  ready in 812 ms", "", "  ➜  Local:   https://dine.test:5173/", "  ➜  APP_URL: https://dine.test"],
};
const startAuto = (path: string, kind: string, auto: boolean, ago = 0) => {
  const key = autoKey(path, kind);
  autoWorkers[key] = { path: key, machine: "ubuntu", queue: kind === "horizon" ? "horizon" : kind === "octane" ? "8000" : null, startedAt: now() - ago, running: true, stopping: false, exit: null, auto };
  autoLogs[key] = [...(AUTO_LINES[kind] ?? [])];
  return autoWorkers[key];
};
// ?envcache: a .env save in dine (cached) and bil (fails).
if (q.has("envcache")) {
  const ev = (path: string, state: string, message: string | null = null) => emit("env-cache", { path: `/Users/you/www/${path}`, name: path, state, message });
  setTimeout(() => { ev("dine", "running"); ev("bil", "running"); }, 900);
  setTimeout(() => ev("dine", "done"), 2400);
  setTimeout(() => ev("bil", "failed", "LogicException: Your configuration files could not be serialized because the value at \"services.stripe.resolver\" is non-serializable."), 3000);
}
if (settings.autoServices) for (const k of ["reverb", "horizon", "scheduler", "vite", "octane"]) startAuto("/Users/you/www/dine", k, true, 260);

// ?sites: .test already set up; otherwise a fresh Mac that still needs setup.
const SITE_CHECKS: [string, string, string][] = [
  ["ca", "Bauxite certificate authority", "Not created yet"],
  ["trust", "Trusted by macOS", "Browsers will warn about the certificate"],
  ["dns", "DNS server", "Nothing answers on 127.0.0.1:5399"],
  ["resolver", "macOS sends .test to it", "/etc/resolver/test is missing or different"],
  ["lookup", "*.test resolves to this Mac", "Doesn't resolve"],
  ["machine", "Machine serves the sites", "The Bauxite site isn't installed"],
  ["https", "Port 443 reaches the machine", "Nothing listens on 127.0.0.1:443"],
];
let sitesDone = q.has("sites") ? SITE_CHECKS.length : q.has("sitesbroken") ? 3 : 0;
const sitesStatus = () => ({
  enabled: sitesDone > 0,
  checks: SITE_CHECKS.map(([id, label, detail], i) => ({ id, label, ok: i < sitesDone || id === "https", detail: i < sitesDone || id === "https" ? null : detail })),
  hosts: ["dine.test", "bil.test", "fur.test", "insta.test", "vuex5-rust.test"],
  legacyDnsmasq: q.has("dnsmasq"),
  error: null,
});

// A random walk, so the live charts move in the browser preview.
let walk = { cpu: 8, mem: 1.1e9, rx: 4e4, rxTotal: 1.47e8, txTotal: 4.6e6, up: 83_000 };
const mockStats = () => {
  const r = (n: number) => (Math.random() - 0.5) * n;
  const spike = Math.random() < 0.08 ? 30 : 0;
  walk = {
    cpu: Math.min(95, Math.max(1, walk.cpu * 0.7 + 6 + r(8) + spike)),
    mem: Math.min(3.2e9, Math.max(0.8e9, walk.mem + r(6e7))),
    rx: Math.max(0, walk.rx * 0.6 + 1.5e4 + r(3e4) + (Math.random() < 0.1 ? 9e5 : 0)),
    rxTotal: walk.rxTotal + walk.rx * 2,
    txTotal: walk.txTotal + walk.rx * 0.3,
    up: walk.up + 2,
  };
  const node = walk.cpu * 9;
  return {
    cpu: walk.cpu, vmCpu: walk.cpu * 1.2 + 2, cores: 13, load: [0.92, 1.16, 1.02],
    memoryUsed: walk.mem, memoryTotal: 12.6e9, memoryCache: 1.3e8, vmMemoryUsed: walk.mem * 1.6,
    swapUsed: 0, swapTotal: 13.7e9, diskUsed: 27.8e9, diskTotal: 51.6e9,
    netRx: walk.rx, netTx: walk.rx * 0.15, netRxTotal: walk.rxTotal, netTxTotal: walk.txTotal,
    uptime: walk.up, processes: 49,
    top: [
      { pid: 129232, name: "node", cpu: node, memory: 1.7e8 },
      { pid: 1844, name: "redis-server", cpu: 2 + r(2), memory: 1.33e7 },
      { pid: 115158, name: "php-fpm8.3", cpu: Math.max(0, r(6)), memory: 1.41e8 },
      { pid: 1803, name: "mariadbd", cpu: 0.4, memory: 4.1e8 },
      { pid: 1621, name: "nginx", cpu: 0, memory: 9.2e6 },
      { pid: 1, name: "systemd", cpu: 0, memory: 1.2e7 },
    ].sort((a, b) => b.cpu - a.cpu),
  };
};

let gitStage = q.has("gitok") ? 2 : 0;
const gitMock = () => {
  const https = { url: "https://github.com/acme/shop.git", host: "github.com", path: "acme/shop", scheme: "https", port: null, provider: "github", sshUrl: "git@github.com:acme/shop.git", keysUrl: "https://github.com/acme/shop/settings/keys/new", tokenInUrl: false };
  const key = { path: "~/.ssh/bauxite_github.com_acme_shop", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK3xq9Vb7mJm2Yt0uQ8b0aJr6ZpH1w9sYcVt4n2LkR7e bauxite-deploy forge@203.0.113.24 acme/shop", inUse: gitStage === 2 };
  if (gitStage === 2) return { access: "ok", detail: "", remote: { ...https, url: https.sshUrl, scheme: "ssh" }, key };
  return { access: "needs-token", detail: "fatal: could not read Username for 'https://github.com': terminal prompts disabled", remote: https, key: gitStage ? key : null };
};

let remoteServers: any[] = q.has("noremote") ? [] : [
  { id: "srv-1", label: "Production", color: "red", host: "203.0.113.24", port: 22, user: "forge", auth: "agent", keyPath: null, remotePath: "/home/forge/shop", deploySteps: ["git pull --ff-only", "composer install --no-dev --optimize-autoloader --no-interaction", "php artisan migrate --force", "php artisan optimize", "php artisan queue:restart"], logFile: "storage/logs/laravel.log", os: { id: "ubuntu", idLike: "debian", name: "Ubuntu", version: "24.04", pretty: "Ubuntu 24.04.1 LTS" } },
  { id: "srv-2", label: "Staging", color: "amber", host: "staging.shop.example", port: 2222, user: "deploy", auth: "key", keyPath: "~/.ssh/staging", remotePath: "/var/www/shop", deploySteps: [], logFile: "", os: { id: "almalinux", idLike: "rhel centos fedora", name: "AlmaLinux", version: "9.4", pretty: "AlmaLinux 9.4 (Seafoam Ocelot)" } },
  { id: "srv-3", label: "Legacy", color: "gray", host: "old.shop.example", port: 22, user: "root", auth: "password", keyPath: null, remotePath: "/srv/shop", deploySteps: [], logFile: "", os: { id: "rhel", idLike: "fedora", name: "Red Hat Enterprise Linux", version: "8.10", pretty: "Red Hat Enterprise Linux 8.10 (Ootpa)" } },
  { id: "srv-4", label: "Sandbox", color: "violet", host: "10.0.0.8", port: 22, user: "dev", auth: "agent", keyPath: null, remotePath: "~/app", deploySteps: [], logFile: "", os: null },
  // ?manyremote: enough servers to overflow the open-tabs bar.
  ...(q.has("manyremote") ? [
    { id: "srv-5", label: "root insta prod", color: "amber", host: "100.126.92.93", port: 22, user: "root", auth: "agent", keyPath: null, remotePath: "~", deploySteps: [], logFile: "", os: null },
    { id: "srv-6", label: "insta test", color: "green", host: "10.0.0.21", port: 22, user: "forge", auth: "agent", keyPath: null, remotePath: "/var/www/insta", deploySteps: [], logFile: "", os: null },
    { id: "srv-7", label: "Workers", color: "blue", host: "workers.shop.example", port: 22, user: "forge", auth: "agent", keyPath: null, remotePath: "/home/forge/shop", deploySteps: [], logFile: "", os: null },
  ] : []),
];

export function installMocks() {
  if (q.has("dark")) document.documentElement.dataset.theme = "dark";
  mockWindows("main");
  mockIPC(
    async (cmd, args: any) => {
      await sleep(250);
      switch (cmd) {
        case "orb_status":
          return { installed: state !== "missing", appPresent: state !== "missing", cliPath: "/usr/local/bin/orb", version: "2.2.5", running: state === "running", brewPath: "/opt/homebrew/bin/brew" };
        case "orb_download_url": return "https://orbstack.dev/download";
        case "machines_list": return machines;
        case "machine_start":
        case "machine_stop": {
          await sleep(2000);
          const m = machines.find((m) => m.name === args.name);
          if (m) m.state = cmd === "machine_start" ? "running" : "stopped";
          return null;
        }
        case "machine_delete": {
          await sleep(2500);
          const i = machines.findIndex((m) => m.name === args.name);
          if (i >= 0) machines.splice(i, 1);
          if (settings.machine === args.name) settings = { ...settings, machine: null as any };
          return settings;
        }
        case "machine_distros": {
          const v = (list: string[], def: string) =>
            list.map((x) => { const [code, num] = x.split("/"); return { value: code, label: num ? `${num} (${code})` : code, default: code === def }; });
          return [
            { name: "ubuntu", toolsSupported: true, versions: v(["jammy/22.04", "noble/24.04", "questing/25.10", "resolute/26.04"], "resolute") },
            { name: "debian", toolsSupported: true, versions: v(["bullseye/11", "bookworm/12", "forky/14", "trixie/13"], "bookworm") },
            { name: "alpine", toolsSupported: false, versions: v(["edge", "3.22", "3.23"], "3.23") },
            { name: "fedora", toolsSupported: false, versions: v(["42", "43", "44"], "44") },
          ];
        }
        case "machine_create": {
          for (const line of ["Creating machine...", "Downloading image: 12.4 MB / 98.1 MB", "Downloading image: 61.0 MB / 98.1 MB", "Downloading image: 98.1 MB / 98.1 MB", "Setting up machine...", "Starting machine..."]) {
            await sleep(900);
            await emit("machine-log", { machine: args.name, line });
          }
          machines.push({ id: String(Date.now()), name: args.name, state: "running", distro: args.distro, distroVersion: args.version ?? "", arch: "arm64", prettyName: null, username: "you" });
          return null;
        }
        case "sites_status": return sitesStatus();
        case "sites_ca_path": return "/Users/you/Library/Application Support/dev.bauxite.app/tls/ca.crt";
        case "sites_setup": {
          for (const step of ["cert", "trust", "dns", "resolver", "machine"]) {
            await emit("sites-progress", { step, state: "running", message: null });
            await sleep(step === "trust" || step === "resolver" ? 1600 : 900);
            await emit("sites-progress", { step, state: "done", message: null });
          }
          sitesDone = SITE_CHECKS.length;
          settings = { ...settings, sitesEnabled: true };
          return sitesStatus();
        }
        case "settings_get": return settings;
        case "settings_set_favorites": return (settings = { ...settings, favorites: { ...settings.favorites, [args.kind]: args.favorites } });
        case "plugin:webview|set_webview_zoom":
          document.documentElement.style.setProperty("zoom", String(args.value));
          return null;
        case "settings_set_fonts": return (settings = { ...settings, uiFontSize: args.ui, terminalFontSize: args.terminal, terminalLineHeight: args.lineHeight });
        case "settings_set_machine": return (settings = { ...settings, machine: args.name });
        case "settings_set_projects_dir": return (settings = { ...settings, projectsDir: args.path });
        case "projects_scan": return projects;
        case "machine_probe": return report;
        case "machine_stats": return mockStats();
        case "catalog_preview":
          return report.entries.map((e: any) => ({
            ...e,
            version: null,
            status: ["base", "nginx", "php", "composer", "node", "rust"].includes(e.id) ? "suggested" : "optional",
            reason: e.id === "rust" ? "Your projects folder has Rust projects" : e.id === "node" ? "Your projects folder has projects with package.json" : ["php", "composer"].includes(e.id) ? "Your projects folder has PHP projects" : ["base", "nginx"].includes(e.id) ? "Needed to serve local sites" : null,
            versions: e.id === "php" ? ["8.5", "8.4", "8.3", "8.2"] : e.versions,
            defaultVersion: e.id === "php" ? "8.5" : e.defaultVersion,
            needs: e.id === "composer" ? ["php"] : e.id === "rust" ? ["base"] : [],
          }));
        case "machine_install": if (args.item === "php") {
          for (const line of ["==> Adding the sury PHP repository", `==> Installing PHP ${args.version} (16 packages)`, `Setting up php${args.version}-fpm ...`, "==> FPM pool: workers on demand (stop after 10s idle)", `PHP ${args.version}.0 (cli)`]) {
            await sleep(700);
            await emit("install-log", { machine: args.name, item: "php", line });
          }
          const phpEntry = report.entries.find((e: any) => e.id === "php") as any;
          phpEntry.versions = phpEntry.versions.filter((x: string) => x !== args.version);
          const at = services.findIndex((x) => x.id === "orb-rust");
          services.splice(at < 0 ? services.length : at, 0, svc(`php-${args.version}`, `php${args.version}-fpm`, `PHP-FPM ${args.version}`, "web", "php", `${args.version}.0`, [], { isDefault: false, since: now(), memory: 30000000 }));
          return null;
        } else {
          for (const line of ["==> Adding the NodeSource repository", "Hit:1 http://ports.ubuntu.com noble InRelease", "Setting up nodejs (24.11.0-1nodesource1) ...", "node v24.11.0, npm 11.6.1", `==> Done: ${args.item} ${args.version ?? ""}`]) {
            await sleep(300);
            await emit("install-log", { machine: args.name, item: args.item, line });
          }
          return null;
        }
        // ---- recipes (?recipe=fail, sudo, hostkey, down) ----
        case "recipes_list": case "recipe_script": case "recipe_form": case "recipe_preflight": case "recipe_apps": case "recipe_start":
        case "recipe_stop": case "recipe_runs": case "recipe_run": case "recipe_suggest_project": case "recipe_link_project":
          return recipeMock(cmd, args, emit, (id) => remoteServers.find((x) => x.id === id));
        // ---- databases (?db=login, slow, empty) ----
        case "db_open": case "db_set_writes": case "db_tables": case "db_structure": case "db_browse": case "db_run": case "db_value": case "db_edit":
        case "db_stop": case "db_history": case "db_export": case "db_import": case "db_transfer_stop":
          return dbMock(cmd, args, emit, remoteServers.find((x) => x.id === args.id));
        // ---- remote servers (?noremote: none yet) ----
        case "remote_servers": return remoteServers;
        case "remote_all_servers": return remoteServers.map((x) => ({ ...x, projects: x.id === "srv-4" ? [] : ["/Users/you/www/dine"], waiting: [] }));
        // ---- backup (?nobackupservers: a file without servers) ----
        case "plugin:dialog|save": return `/Users/you/Desktop/${args.options?.defaultPath ?? "file"}`;
        case "plugin:dialog|open": return "/Users/you/Desktop/bauxite-backup-2026-12-27.bauxite";
        case "backup_info": return { favorites: 3, services: 1, servers: remoteServers.length, keyFiles: ["~/.ssh/forge", "~/.ssh/id_ed25519"], agentServers: 1, projectsDir: "~/www", machine: "ubuntu" };
        case "backup_export": await sleep(700); return { servers: args.include.servers ? remoteServers.length : 0, keys: args.keys ? 1 : 0, unreadKeys: args.keys ? ["~/.ssh/forge"] : [] };
        case "backup_preview": {
          await sleep(500);
          if (args.password === "wrong") throw "Wrong password, or the file was changed";
          return {
            appearance: [{ name: "Theme", from: "System", to: "Dark" }, { name: "Terminal text", from: "13 px", to: "15 px" }],
            behavior: [],
            favorites: ["php artisan test", "php artisan migrate:fresh --seed --force"],
            services: ["dine", "shop"],
            servers: q.has("nobackupservers") ? null : {
              servers: [
                { id: "a", label: "Production", color: "red", address: "forge@203.0.113.24", existing: "srv-1", existingLabel: "Production", hasSecret: true, missingKey: null },
                { id: "b", label: "Staging", color: "amber", address: "deploy@203.0.113.60", existing: null, existingLabel: null, hasSecret: false, missingKey: "~/.ssh/staging" },
              ],
              projects: [{ name: "dine", path: "/Users/you/www/dine", servers: ["a"] }, { name: "blog", path: null, servers: ["b"] }],
            },
            workspace: { projectsDir: "~/www", folderFound: true, machine: "dev", machineFound: false, sites: true },
            projects: projects.map((p: any) => ({ name: p.name, path: p.path })),
          };
        }
        case "backup_import":
          await sleep(800);
          if (args.include.appearance) settings = { ...settings, theme: "dark", terminalFontSize: 15 };
          return { settings, servers: args.include.servers ? { added: 1, replaced: args.replace.length, kept: 1 - args.replace.length, linked: 1, waiting: 1 } : null, sites: args.include.workspace };
        case "remote_has_secret": return true;
        case "remote_ssh_config_hosts": return [{ alias: "shop-prod", host: "203.0.113.24", user: "forge", port: null, identityFile: "~/.ssh/forge" }];
        case "remote_default_steps": return ["git pull --ff-only", "composer install --no-dev --optimize-autoloader --no-interaction", "php artisan migrate --force", "php artisan optimize", args.horizon ? "php artisan horizon:terminate" : "php artisan queue:restart", ...(args.octane ? ["php artisan octane:reload"] : [])];
        case "remote_save": {
          const srv = { ...args.server, id: args.server.id || `srv-${Date.now()}`, deploySteps: args.server.deploySteps.filter((x: string) => x.trim()) };
          remoteServers = remoteServers.some((x) => x.id === srv.id) ? remoteServers.map((x) => (x.id === srv.id ? srv : x)) : [...remoteServers, srv];
          return { server: srv, servers: remoteServers };
        }
        case "remote_set_color": return (remoteServers = remoteServers.map((x) => (x.id === args.id ? { ...x, color: args.color } : x)));
        case "remote_delete": return (remoteServers = remoteServers.filter((x) => x.id !== args.id));
        case "remote_test": await sleep(700); return { system: "Linux 6.8.0-49-generic", folderOk: true, folder: "/home/forge/shop" };
        case "remote_detect_os": return remoteServers;
        case "remote_trust_host": trustMock(); return null;
        case "remote_disconnect": return null;
        // Git access: HTTPS needing a token → key made → connected (?gitok: already fine).
        case "remote_git_access": await sleep(600); return gitMock();
        case "remote_git_create_key": await sleep(900); gitStage = Math.max(gitStage, 1); return gitMock();
        case "remote_git_connect": await sleep(1400); gitStage = 2; return gitMock();
        case "remote_shell_open": {
          await sleep(400);
          const id = 900 + Math.floor(Math.random() * 99);
          setTimeout(() => emit("remote-output", { id, data: `Welcome to Ubuntu 24.04.1 LTS (GNU/Linux 6.8.0-49-generic x86_64)\r\n\r\n\x1b[1;32mforge@shop-prod\x1b[0m:\x1b[1;34m~/shop\x1b[0m$ ` }), 200);
          return id;
        }
        case "remote_history": return ["php artisan migrate --force", "php artisan optimize:clear", "tail -f storage/logs/laravel.log", "git pull origin main"];
        case "remote_history_add": case "remote_history_clear": return null;
        case "remote_shell_write": case "remote_shell_resize": case "remote_shell_close": return null;
        case "sftp_list": {
          await sleep(250);
          const dir = args.dir === "~" ? "/home/forge" : args.dir;
          const t = Math.floor(Date.now() / 1000);
          const e = (name: string, isDir: boolean, size: number, ago: number, mode = isDir ? 0o755 : 0o644) => ({ name, path: `${dir}/${name}`, isDir, isLink: false, size, mtime: t - ago, mode });
          return { path: dir, entries: [
            e(".github", true, 0, 86400 * 9), e("app", true, 0, 3600 * 5), e("bootstrap", true, 0, 86400 * 30), e("config", true, 0, 86400 * 2),
            e("database", true, 0, 86400 * 4), e("public", true, 0, 3600), e("resources", true, 0, 3600 * 3), e("routes", true, 0, 86400), e("storage", true, 0, 600),
            e(".env", false, 1876, 86400 * 12, 0o600), e("artisan", false, 425, 86400 * 60, 0o755), e("composer.json", false, 2741, 86400 * 3), e("composer.lock", false, 412_884, 86400 * 3), e("package.json", false, 1032, 86400 * 20),
          ] };
        }
        case "sftp_search": {
          await sleep(500);
          const t = Math.floor(Date.now() / 1000);
          const hit = (p: string, isDir = false, size = 2400) => ({ name: p.split("/").pop(), path: `${args.dir}/${p}`, isDir, isLink: false, size, mtime: t - 7200, mode: isDir ? 0o755 : 0o644 });
          return { truncated: false, entries: [hit("app/Http/Controllers/User", true), hit("app/Models/User.php", false, 3120), hit("app/Policies/UserPolicy.php", false, 1180), hit("database/factories/UserFactory.php", false, 940), hit("resources/views/users/index.blade.php", false, 5210)] };
        }
        case "sftp_upload": {
          const base = { transferId: args.transferId, serverId: args.id, direction: "upload", name: "invoice-template.pdf", total: 8_400_000, done: false, error: null };
          [0, 0.3, 0.62, 0.9].forEach((f, i) => setTimeout(() => emit("remote-transfer", { ...base, transferred: Math.round(base.total * f) }), i * 600));
          return null;
        }
        case "sftp_read_text": {
          await sleep(300);
          const name = String(args.file).split("/").pop() ?? "";
          if (/\.(png|jpg|zip|pdf)$/i.test(name)) throw `${name} isn't a text file`;
          const text = name.startsWith(".env")
            ? "APP_NAME=Shop\nAPP_ENV=production\nAPP_KEY=base64:mock-key-for-ui-only\nAPP_DEBUG=false\nAPP_URL=https://shop.example\n\n# Database\nDB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_DATABASE=shop\nDB_USERNAME=forge\nDB_PASSWORD=\"mock-password\"\n\nQUEUE_CONNECTION=redis\nMAIL_MAILER=smtp\n"
            : `{\n  "name": "${name}",\n  "private": true\n}\n`;
          return { text, mtime: 1_765_000_000, size: text.length };
        }
        case "sftp_write_text": await sleep(400); return { text: "", mtime: Math.floor(Date.now() / 1000), size: String(args.text).length };
        case "sftp_download": case "sftp_mkdir": case "sftp_rename": case "sftp_delete": case "sftp_cancel": return null;
        case "remote_deploy": {
          const steps: string[] = remoteServers.find((x) => x.id === args.id)?.deploySteps ?? [];
          const out = (data: string) => emit("remote-deploy", { kind: "output", serverId: args.id, data });
          (async () => {
            for (let i = args.from; i < steps.length; i++) {
              emit("remote-deploy", { kind: "step", serverId: args.id, index: i, state: "running", code: null });
              out(`\r\n\x1b[1m▸ ${steps[i]}\x1b[0m\r\n`);
              await sleep(900);
              const fail = q.has("fail") && i === 2;
              out(fail ? "\x1b[31m  SQLSTATE[42S01]: Base table or view already exists: 1050 Table 'invoices' already exists\x1b[0m\r\n" : "  \x1b[32mINFO\x1b[0m  Done.\r\n");
              emit("remote-deploy", { kind: "step", serverId: args.id, index: i, state: fail ? "failed" : "ok", code: fail ? 1 : 0 });
              out(fail ? "\x1b[31m✗ failed (exit code 1)\x1b[0m\r\n" : "\x1b[2m\x1b[32m✓ done\x1b[0m\r\n");
              if (fail) { emit("remote-deploy", { kind: "done", serverId: args.id, ok: false, stopped: false, failedAt: i }); return; }
            }
            emit("remote-deploy", { kind: "done", serverId: args.id, ok: true, stopped: false, failedAt: null });
          })();
          return null;
        }
        case "remote_deploy_stop": return null;
        case "remote_tail_start": {
          setTimeout(() => emit("remote-tail", { serverId: args.id, data: "[2026-12-18 12:01:44] production.INFO: Order 10482 paid {\"amount\":129.00}\r\n[2026-12-18 12:02:10] production.WARNING: Slow query (1.8s) on invoices\r\n[2026-12-18 12:03:31] production.ERROR: Stripe webhook signature mismatch\r\n" }), 300);
          return null;
        }
        case "remote_tail_stop": return null;
        case "term_open": {
          const id = ++termSeq;
          setTimeout(() => emit("term-output", { id, data: `\x1b[1;32m➜\x1b[0m  \x1b[36m${args.path.split("/").pop()}\x1b[0m \x1b[1;34mgit:(\x1b[31mmain\x1b[34m)\x1b[0m ` }), 300);
          return id;
        }
        case "term_open_mac": {
          const id = ++termSeq;
          setTimeout(() => emit("term-output", { id, data: `Last login: Fri Dec 18 09:12:44 on ttys001\r\n\x1b[1;32m➜\x1b[0m  \x1b[36m~\x1b[0m ` }), 300);
          return id;
        }
        case "term_write": {
          if (String(args.data).includes("seed")) {
            const lines = ["users", "roles", "menus", "orders", "branches", "tables", "items", "invoices"].flatMap((m) =>
              ["create", "read", "update", "delete"].map((a) => `\x1b[32mCreating Permission to ${a} for ${m}\x1b[0m`),
            );
            emit("term-output", { id: args.id, data: "\r\n" + lines.join("\r\n") + "\r\n\x1b[1;32m➜\x1b[0m " });
            return null;
          }
          const d = args.data === "\r" ? "\r\n\x1b[2m(preview: no real shell in the browser)\x1b[0m\r\n\x1b[1;32m➜\x1b[0m " : args.data;
          emit("term-output", { id: args.id, data: d });
          return null;
        }
        case "reverb_servers": return Object.values(reverbs);
        case "rust_apps": return [{ site: "vuex5_rust", port: 8101, status: "running", idle: 40, url: "https://vuex5-rust.test" }];
        case "reverb_log": return reverbLogs[args.path] ?? [];
        case "reverb_config": return { hasEnv: true, broadcastConnection: "reverb", appId: "244032", appKey: "nm7ywm5xtbj16v2xoncl", hasSecret: true, host: "dine.test", port: "6001", scheme: "https", serverHost: "0.0.0.0", serverPort: 6001, tls: true };
        case "reverb_start": {
          const w = { path: args.path, machine: args.machine, queue: null, startedAt: Math.floor(Date.now() / 1000), running: true, stopping: false, exit: null };
          reverbs[args.path] = w;
          reverbLogs[args.path] = [];
          const say = (line: string) => { reverbLogs[args.path].push(line); emit("reverb-log", { path: args.path, line }); };
          setTimeout(() => say("  INFO  Starting secure server on 0.0.0.0:6001 (dine.test)."), 400);
          let n = 0;
          const tick = setInterval(() => {
            if (!reverbs[args.path]?.running) return clearInterval(tick);
            const id = `${400000 + n}.${(n * 7919) % 1000000}`;
            const lines = [
              ["Connection Established", id],
              ["Message Received", id],
              [`  { "event": "pusher:subscribe", "data": { "channel": "private-orders.${n % 3 + 1}" } }`],
              ["Message Handled", id],
              ["Pinging Inactive Connections"],
            ][n++ % 5];
            say(lines.length === 1 && lines[0].startsWith("  ") ? lines[0] : `  ${lines[0]} ${lines[1] ?? ""}`.trimEnd());
          }, 1300);
          return w;
        }
        case "reverb_stop": {
          const w = reverbs[args.path];
          w.stopping = true;
          setTimeout(() => {
            Object.assign(w, { running: false, stopping: false, exit: "Stopped" });
            emit("reverb-server", { ...w });
          }, 800);
          return { ...w };
        }
        case "reverb_forget": delete reverbs[args.path]; return null;
        case "queue_workers": return Object.values(workers);
        case "queue_log": return workerLogs[args.path] ?? [];
        case "queue_start": {
          const w = { path: args.path, machine: args.machine, queue: args.queue, startedAt: Math.floor(Date.now() / 1000), running: true, stopping: false, exit: null };
          workers[args.path] = w;
          workerLogs[args.path] = [];
          let n = 0;
          const tick = setInterval(() => {
            if (!workers[args.path]?.running) return clearInterval(tick);
            const t = new Date().toISOString().slice(0, 19).replace("T", " ");
            const job = ["App\\Jobs\\SendInvoice", "App\\Events\\OrderCreated", "App\\Notifications\\OrderShipped"][n++ % 3];
            for (const line of [`  ${t} ${job} .................... RUNNING`, `  ${t} ${job} .............. ${(Math.random() * 90 + 4).toFixed(2)}ms ${n % 4 ? "DONE" : "FAIL"}`]) {
              workerLogs[args.path].push(line);
              emit("queue-log", { path: args.path, line });
            }
          }, 1500);
          return w;
        }
        case "queue_stop": {
          const w = workers[args.path];
          w.stopping = true;
          setTimeout(() => {
            Object.assign(w, { running: false, stopping: false, exit: "Stopped" });
            emit("queue-worker", { ...w });
          }, 1200);
          return { ...w };
        }
        case "queue_forget": delete workers[args.path]; return null;
        case "queue_state": return queueState;
        case "queue_action": {
          if (args.action === "flush" || args.action === "retry-all") queueState.failed = [];
          else if (args.id) queueState.failed = queueState.failed.filter((j: any) => j.id !== args.id);
          return args.action === "flush" ? "All failed jobs deleted successfully." : "Done";
        }
        case "autostart_set_machine": return null;
        case "autostart_status": return { machine: "ubuntu", watching: !q.has("autoerr"), error: q.has("autoerr") ? "The .test sites aren't set up in this machine yet" : null };
        case "autostart_workers": return Object.values(autoWorkers).filter((w) => !["reverb", "horizon", "queue"].some((k) => w.path.endsWith(`#${k}`)));
        case "autostart_services": {
          if (!args.path.endsWith("/dine")) return [];
          const off = settings.disabledServices[args.path] ?? [], on = settings.enabledServices[args.path] ?? [];
          const isOff = (k: string) => (OPT_IN.includes(k) ? !on.includes(k) : off.includes(k));
          return AUTO.map(([kind, command, reason]) => ({ kind, command, reason, disabled: isOff(kind), key: autoKey(args.path, kind), worker: autoWorkers[autoKey(args.path, kind)] ?? null }));
        }
        case "octane_info": return { server: "frankenphp", serverFrom: ".env", port: 8000, fixedPort: false, version: "2.13.1", binary: "frankenphp", hasBinary: true, linuxBinary: true, canWatch: args.path.endsWith("/bil") };
        case "vite_info": return { devScript: "vite", viteVersion: "8.0.12", hasNodeModules: true, configFile: "vite.config.js", hotUrl: autoWorkers[autoKey(args.path, "vite")]?.running ? "https://dine.test:5173" : null };
        case "autostart_log": return autoLogs[autoKey(args.path, args.kind)] ?? [];
        case "autostart_start": {
          const w = startAuto(args.path, args.kind, false);
          for (const line of autoLogs[w.path]) emit("autostart-log", { path: w.path, line });
          emit("autostart-worker", { ...w });
          return w;
        }
        case "autostart_stop": {
          const w = autoWorkers[autoKey(args.path, args.kind)];
          w.stopping = true;
          setTimeout(() => {
            Object.assign(w, { running: false, stopping: false, exit: "Stopped" });
            emit("autostart-worker", { ...w });
          }, 700);
          return { ...w };
        }
        case "autostart_forget": delete autoWorkers[autoKey(args.path, args.kind)]; return null;
        case "settings_set_auto_services": return (settings = { ...settings, autoServices: args.on });
        case "settings_set_remote_colors": return (settings = { ...settings, remoteColors: args.on });
        case "settings_set_theme": return (settings = { ...settings, theme: args.theme });
        case "settings_set_auto_update": return (settings = { ...settings, autoUpdate: args.on });
        case "update_status": return update;
        case "update_check": {
          setUpdate({ state: "checking", error: null });
          await sleep(900);
          setUpdate({ state: update.latest === update.current ? "up-to-date" : update.state === "checking" ? "ready" : update.state, lastChecked: Date.now() });
          return update;
        }
        case "update_install": await sleep(1200); location.reload(); return null;
        case "update_releases_url": return "https://github.com/Abdelraman/bauxite-releases/releases";
        case "update_restart_impact": return { recipes: 0, transfers: 0, terminals: termSeq ? 1 : 0, services: Object.values(workers).filter((w: any) => w.running).length };
        case "settings_set_auto_config_cache": return (settings = { ...settings, autoConfigCache: args.on });
        case "settings_set_service_disabled": {
          const field = OPT_IN.includes(args.kind) ? "enabledServices" : "disabledServices";
          const cur = (settings[field][args.path] ?? []).filter((k) => k !== args.kind);
          if (args.off !== (field === "enabledServices")) cur.push(args.kind);
          settings = { ...settings, [field]: { ...settings[field], [args.path]: cur } };
          return settings;
        }
        case "services_list": return services;
        case "service_action": {
          await sleep(1200);
          const sv = services.find((x) => x.unit === args.unit);
          if (sv) Object.assign(sv, args.action === "stop" ? { active: "inactive", sub: "dead", since: null, memory: null, ports: sv.ports.map((p: any) => ({ ...p, listening: false })) } : { active: "active", sub: "running", since: now(), memory: 30000000, ports: sv.ports.map((p: any) => ({ ...p, listening: true })) });
          return null;
        }
        case "php_use": {
          await sleep(900);
          for (const x of services) if (x.id.startsWith("php-")) x.isDefault = x.id === `php-${args.version}`;
          const sv = services.find((x) => x.id === `php-${args.version}`);
          if (sv) Object.assign(sv, { active: "active", sub: "running", enabled: true, since: now(), memory: 30000000 });
          return null;
        }
        case "service_remove": {
          for (const line of ["==> Removing packages (config and data stay)", "Reading package lists...", "Removing " + args.id + " ...", "Processing triggers for man-db ...", `==> Removed: ${args.id}`]) {
            await sleep(500);
            await emit("install-log", { machine: args.machine, item: args.id, line });
          }
          const i = services.findIndex((x) => x.id === args.id);
          if (i >= 0) services.splice(i, 1);
          return null;
        }
        case "service_logs":
          return args.unit.startsWith("postgresql")
            ? ["2026-12-17T14:02:11+0200 ubuntu systemd[1]: Starting postgresql@16-main.service - PostgreSQL Cluster 16-main...", "2026-12-17T14:02:12+0200 ubuntu postgresql@16-main[912]: Error: /usr/lib/postgresql/16/bin/pg_ctl failed: could not bind IPv4 address \"127.0.0.1\": Address already in use", "2026-12-17T14:02:12+0200 ubuntu systemd[1]: postgresql@16-main.service: Failed with result 'exit-code'."]
            : [`2026-12-17T02:05:48+0200 ubuntu systemd[1]: Starting ${args.unit}.service...`, `2026-12-17T02:05:48+0200 ubuntu systemd[1]: Started ${args.unit}.service.`];
        case "mail_env": return mailEnv;
        case "mail_use_mailpit": return (mailEnv = { ...mailEnv, mailer: "smtp", port: "1025", username: "dine", ready: true });
        case "mail_list": {
          const ms = (args.tag ? mails.filter((m) => m.Tags.includes(args.tag)) : mails).map(({ HTML, Text, ...m }) => m);
          return { total: mails.length, unread: ms.filter((m) => !m.Read).length, messages_count: ms.length, messages: ms };
        }
        case "mail_message": { const m = mails.find((x) => x.ID === args.id); m.Read = true; return { ...m, Date: m.Created, Cc: null, Bcc: null, ReplyTo: null, Attachments: m.Attachments ? Array.from({ length: m.Attachments }, (_, i) => ({ PartID: String(i + 2), FileName: ["receipt-10482.pdf", "report.xlsx"][i], ContentType: "application/pdf", Size: 38211 })) : [] }; }
        case "mail_headers": return { "Content-Type": ["multipart/alternative; boundary=x"], Date: [new Date().toUTCString()], From: ["Dine <orders@dine.test>"], "Message-Id": ["<a1b2c3@dine.test>"], Subject: ["Your order #10482 is on its way"], To: ["Sara Hassan <sara@example.com>"] };
        case "mail_delete": {
          const keep = (m: any) => (args.ids.length ? !args.ids.includes(m.ID) : args.tag ? !m.Tags.includes(args.tag) : false);
          const left = mails.filter(keep); mails.length = 0; mails.push(...left); return null;
        }
        default: return null;
      }
    },
    { shouldMockEvents: true },
  );
}
