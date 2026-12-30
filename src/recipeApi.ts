import { createContext, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { changing, serversChanged, type ServerOs } from "./remoteApi";

export type FileRow = { file: string; path: string; env?: string };
export type RecipeValue = string | boolean | string[] | FileRow[];
export type RecipeValues = Record<string, RecipeValue>;

type OptionBase = {
  key: string;
  label: string;
  help?: string;
  /** Starts a section covering this option and the ones after it. */
  section?: string;
  /** `key` (a toggle that's on) or `key=value` (that choice is picked). */
  when?: string;
  optional: boolean;
  required: boolean;
  /** Filled in by picking an app from the server, not typed. */
  hidden: boolean;
  /** The value, as text, that destroys data. */
  danger?: string;
};
export type RecipeOption = OptionBase &
  (
    | { type: "text"; default: string }
    | { type: "textarea"; default: string }
    | { type: "secret"; generate: boolean; remember: boolean; rememberBy: string | null }
    | { type: "select"; choices: string[]; default: string | null }
    | { type: "multi"; choices: string[]; default: string[] }
    | { type: "toggle"; default: boolean }
    | { type: "files"; default: FileRow[]; env: boolean; single: boolean; maxMB: number | null }
  );

export type RecipeStep = {
  id: string;
  title: string;
  when?: string;
  /** Keys of the settings that shape it, in the form's order. */
  options: string[];
};
export type RecipeCategory = "setup" | "deploy" | "maintain" | "delete";
export type Recipe = {
  id: string;
  name: string;
  category: RecipeCategory;
  /** System families it runs on: os-release `ID` or `ID_LIKE`. */
  os: string[];
  description: string;
  host: { label: string; username: string } | null;
  /** It deletes an app picked from the server. */
  removes: { path: string; user: string; dbUser: string } | null;
  options: RecipeOption[];
  steps: RecipeStep[];
};

export type RunState = "pending" | "running" | "ok" | "failed" | "stopped" | "skipped";
export type StepRun = { title: string; state: RunState; code: number | null; duration: number | null };
export type RecipeRun = {
  id: string;
  recipeId: string;
  recipeName: string;
  serverId: string;
  serverLabel: string;
  startedAt: number;
  endedAt: number | null;
  state: RunState;
  message: string | null;
  from: number;
  steps: StepRun[];
  upload: { name: string; sent: number; total: number } | null;
  values: RecipeValues;
  /** The server it added: the app's own login. */
  savedServer: string | null;
  link: { repo: string; remotePath: string; logFile: string; deploySteps: string[] } | null;
  notes: string[];
};
export type RecipeEvent =
  | { kind: "output"; runId: string; seq: number; data: string }
  | { kind: "run"; runId: string; seq: number; run: RecipeRun };
export type RecipeStart = {
  serverId: string;
  recipeId: string;
  values: RecipeValues;
  edited: string[];
  previous: string | null;
  from: number;
  confirm: string | null;
};
/** An app on a server, with what belongs to it. Empty: there's none, or it isn't known. */
export type ServerApp = {
  path: string;
  domains: string[];
  certs: string[];
  env: string;
  runtime: string;
  size: number | null;
  user: string;
  /** Why the user has to stay; empty when it can go. */
  userStays: string;
  dbName: string;
  dbUser: string;
  /** Why there's no database to delete. */
  dbStays: string;
};
export type Preflight = { os: ServerOs | null; root: "root" | "sudo" | "sudo-password" };

export const recipeApi = {
  list: () => invoke<Recipe[]>("recipes_list"),
  script: (recipe: string, step: string) => invoke<string>("recipe_script", { recipe, step }),
  /** The last run's values on this server, and which secrets are remembered for it. */
  form: (serverId: string, recipe: string) => invoke<{ values: RecipeValues | null; saved: string[] }>("recipe_form", { serverId, recipe }),
  preflight: (serverId: string, recipe: string, sudo?: string) => invoke<Preflight>("recipe_preflight", { serverId, recipe, sudo: sudo ?? null }),
  apps: (serverId: string, recipe: string, sudo?: string) => invoke<ServerApp[]>("recipe_apps", { serverId, recipe, sudo: sudo ?? null }),
  start: (start: RecipeStart) => invoke<string>("recipe_start", { start }),
  stop: (serverId: string) => invoke<void>("recipe_stop", { serverId }),
  runs: () => invoke<RecipeRun[]>("recipe_runs"),
  run: (id: string) => invoke<{ run: RecipeRun; log: string; seq: number }>("recipe_run", { id }),
  suggestProject: (id: string) => invoke<string | null>("recipe_suggest_project", { id }),
  linkProject: (id: string, path: string) => changing(invoke<void>("recipe_link_project", { id, path })),
};

/** sudo on the server wants a password; the text after the bar says why. */
export function sudoAsk(e: string): string | null {
  return e.startsWith("SUDO_PASSWORD|") ? e.slice("SUDO_PASSWORD|".length) : null;
}

/** Opens the Recipes page with a server already picked. */
export const OpenRecipes = createContext<(serverId: string) => void>(() => {});

/** A finished run can add a login, or remove one with its links: the open server lists reload. */
export function useRecipeServerChanges() {
  useEffect(() => {
    const un = listen<RecipeEvent>("recipe-run", ({ payload: e }) => {
      if (e.kind === "run" && e.run.state !== "running") serversChanged();
    });
    return () => {
      un.then((f) => f());
    };
  }, []);
}

/** Every kept run, newest first, kept up to date. */
export function useRecipeRuns(): RecipeRun[] {
  const [runs, setRuns] = useState<RecipeRun[]>([]);
  useEffect(() => {
    let live = true;
    const load = () => recipeApi.runs().then((r) => live && setRuns(r)).catch(() => {});
    const un = listen<RecipeEvent>("recipe-run", ({ payload: e }) => {
      if (e.kind !== "run") return;
      setRuns((all) => (all.some((r) => r.id === e.runId) ? all.map((r) => (r.id === e.runId ? e.run : r)) : [e.run, ...all]));
    });
    un.then(load);
    return () => {
      live = false;
      un.then((f) => f());
    };
  }, []);
  return runs;
}
