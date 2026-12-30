import type { Recipe, RecipeEvent, RecipeRun, RecipeStart, RunState } from "./recipeApi";

/**
 * The recipes in the browser preview, read from the real files.
 * ?recipe=fail: a step fails (a retry works). ?recipe=sudo: sudo wants a password.
 * ?recipe=hostkey: first connection. ?recipe=down: the server can't be reached.
 */
const q = new URLSearchParams(location.search);
const files = import.meta.glob("../src-tauri/recipes/*/recipe.json", { eager: true, import: "default" }) as Record<string, any>;
const scripts = import.meta.glob("../src-tauri/recipes/*/steps/*.sh", { query: "?raw", import: "default" }) as Record<string, () => Promise<string>>;

const FILLED: Record<string, object> = {
  text: { default: "" },
  textarea: { default: "" },
  secret: { generate: false, remember: true, rememberBy: null },
  select: { default: null },
  multi: { default: [] },
  toggle: { default: false },
  files: { default: [], env: false, single: false, maxMB: null },
};
const recipes: Recipe[] = ["lemp", "laravel", "db-import", "php-update", "laravel-delete"]
  .map((id) => Object.values(files).find((r) => r.id === id))
  .map((r) => ({ host: null, removes: null, ...r, options: r.options.map((o: any) => ({ optional: false, required: false, hidden: false, ...FILLED[o.type], ...o })), steps: r.steps.map((s: any) => ({ options: [], ...s })) }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DAY = 86400000;
const past = (id: string, recipeId: string, serverId: string, serverLabel: string, state: RunState, at: number, stopAt?: number): RecipeRun => {
  const r = recipes.find((x) => x.id === recipeId)!;
  return {
    id, recipeId, recipeName: r.name, serverId, serverLabel, startedAt: Date.now() - at, endedAt: Date.now() - at + 312000, state,
    message: state === "failed" ? `“${r.steps[stopAt!].title}” failed (exit code 1)` : null,
    from: 0,
    steps: r.steps.map((s, i) => ({ title: s.title, state: stopAt === undefined || i < stopAt ? "ok" : i === stopAt ? state : "pending", code: null, duration: stopAt === undefined || i <= stopAt ? 3000 + i * 1700 : null })),
    upload: null, values: {}, savedServer: null, link: null, notes: [],
  };
};
let runs: RecipeRun[] = q.has("norecipes") ? [] : [past("run-a", "php-update", "srv-1", "Production", "ok", DAY), past("run-b", "lemp", "srv-4", "Sandbox", "failed", 3 * DAY, 6)];
const logs: Record<string, string> = { "run-a": "\x1b[2mUpdate PHP on Production\x1b[0m\r\n", "run-b": "\x1b[1m▸ Install MariaDB\x1b[0m\r\nE: Could not get lock /var/lib/dpkg/lock-frontend\r\n\x1b[31m✗ failed\x1b[0m\r\n" };
const seqs: Record<string, number> = {};
const stops = new Set<string>();
let sudoOk = q.get("recipe") !== "sudo";
let trusted = q.get("recipe") !== "hostkey";
let failed = q.get("recipe") !== "fail";

export function trustMock() {
  trusted = true;
}

export async function recipeMock(cmd: string, args: any, emit: (e: string, p: unknown) => unknown, server: (id: string) => any): Promise<unknown> {
  const send = (e: Omit<Extract<RecipeEvent, { kind: "output" }>, "seq"> | Omit<Extract<RecipeEvent, { kind: "run" }>, "seq">) => {
    seqs[e.runId] = (seqs[e.runId] ?? 0) + 1;
    emit("recipe-run", { ...e, seq: seqs[e.runId] });
  };
  switch (cmd) {
    case "recipes_list":
      return recipes;
    case "recipe_script":
      return scripts[`../src-tauri/recipes/${args.recipe}/steps/${args.step}.sh`]();
    case "recipe_form":
      return { values: runs.find((r) => r.serverId === args.serverId && r.recipeId === args.recipe)?.values ?? null, saved: args.serverId === "srv-1" ? ["db_root_password"] : [] };
    case "recipe_preflight": {
      await sleep(900);
      if (q.get("recipe") === "down") throw "Timed out connecting to forge@203.0.113.24";
      if (!trusted) throw "HOSTKEY_UNKNOWN|SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s|ssh-ed25519";
      if (!sudoOk && args.sudo !== "sudo") throw `SUDO_PASSWORD|${args.sudo ? "sudo didn't accept that password" : "sudo asks forge for a password on this server"}`;
      sudoOk = true;
      return { os: server(args.serverId)?.os ?? { id: "ubuntu", idLike: "debian", name: "Ubuntu", version: "24.04", pretty: "Ubuntu 24.04.1 LTS" }, root: "sudo" };
    }
    case "recipe_apps":
      await sleep(1200);
      if (!sudoOk && args.sudo !== "sudo") throw `SUDO_PASSWORD|${args.sudo ? "sudo didn't accept that password" : "sudo asks forge for a password on this server"}`;
      sudoOk = true;
      if (q.get("recipe") === "down") throw "Timed out connecting to forge@203.0.113.24";
      return q.has("noapps") ? [] : [
        { path: "/var/www/dine", domains: ["dine.example.com", "www.dine.example.com"], certs: ["dine.example.com"], env: "production", runtime: "octane-frankenphp", size: 1.9e9, user: "dine_production_user", userStays: "", dbName: "dine_production", dbUser: "dine_production_user", dbStays: "" },
        { path: "/var/www/dine_test", domains: ["test.dine.example.com"], certs: ["test.dine.example.com"], env: "staging", runtime: "php-fpm", size: 4.1e8, user: "dine_test_user", userStays: "", dbName: "dine_test", dbUser: "dine_test_user", dbStays: "" },
        { path: "/home/forge/blog", domains: [], certs: [], env: "local", runtime: "", size: 9.3e7, user: "forge", userStays: "it can use sudo", dbName: "", dbUser: "", dbStays: "SQLite: a file in the project folder" },
      ];
    case "recipe_start": {
      await sleep(600);
      const s = args.start as RecipeStart;
      const r = recipes.find((x) => x.id === s.recipeId)!;
      const id = `run-${Date.now()}`;
      const old = runs.find((x) => x.id === s.previous);
      const run: RecipeRun = {
        ...past(id, r.id, s.serverId, server(s.serverId)?.label ?? "Server", "running", 0, 0),
        endedAt: null, message: null, from: s.from,
        steps: r.steps.map((x, i) => (old && i < s.from ? old.steps[i] : { title: x.title, state: "pending", code: null, duration: null })),
        values: Object.fromEntries(Object.entries(s.values).filter(([k]) => r.options.find((o) => o.key === k)?.type !== "secret")),
      };
      const met = (w?: string) => {
        if (!w) return true;
        const [k, v] = w.split("=");
        return v === undefined ? !!s.values[k] : s.values[k] === v;
      };
      run.steps.forEach((x, i) => i >= s.from && !met(r.steps[i].when) && (x.state = "skipped"));
      runs = [run, ...runs];
      logs[id] = "";
      const out = (data: string) => {
        logs[id] += data;
        send({ kind: "output", runId: id, data });
      };
      const tell = () => {
        runs = runs.map((x) => (x.id === id ? { ...run, steps: run.steps.map((y) => ({ ...y })) } : x));
        send({ kind: "run", runId: id, run: runs.find((x) => x.id === id)! });
      };
      (async () => {
        tell();
        out(`\x1b[2m${r.name} on ${run.serverLabel} with sudo\x1b[0m\r\n`);
        for (let i = s.from; i < r.steps.length; i++) {
          const st = run.steps[i];
          if (st.state === "skipped") continue;
          st.state = "running";
          tell();
          out(`\r\n\x1b[1m▸ ${st.title}\x1b[0m\r\n\x1b[1;36m$\x1b[0m\x1b[1m apt-get install -y ${r.steps[i].id}\x1b[0m\r\nReading package lists...\r\n`);
          await sleep(q.has("slow") ? 4000 : 500);
          out("Setting up the packages (1:10.11.8-0ubuntu0.24.04.1) ...\r\n");
          const bad = !failed && i === 4;
          st.duration = 1500 + i * 900;
          if (stops.delete(s.serverId) || bad) {
            st.state = bad ? "failed" : "stopped";
            run.state = st.state;
            if (bad) {
              failed = true;
              run.message = `“${st.title}” failed (exit code 100)`;
              out("E: Unable to locate package\r\n\x1b[31m✗ failed (exit code 100)\x1b[0m\r\n");
            }
            run.endedAt = Date.now();
            return tell();
          }
          st.state = "ok";
          out("\x1b[2m\x1b[32m✓ done\x1b[0m\r\n");
          tell();
        }
        run.state = "ok";
        run.endedAt = Date.now();
        if (r.id === "laravel") {
          run.savedServer = "srv-4";
          run.link = { repo: String(s.values.repo), remotePath: "/var/www/shop", logFile: "storage/logs/laravel.log", deploySteps: [] };
        }
        tell();
      })();
      return id;
    }
    case "recipe_stop":
      stops.add(args.serverId);
      return null;
    case "recipe_runs":
      return runs;
    case "recipe_run":
      return { run: runs.find((r) => r.id === args.id), log: logs[args.id] ?? "", seq: seqs[args.id] ?? 0 };
    case "recipe_suggest_project":
      return "/Users/you/www/dine";
    case "recipe_link_project":
      return null;
  }
}
