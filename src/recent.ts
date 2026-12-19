/** Projects opened lately, newest first, by path. Kept in the webview's storage across launches. */
const KEY = "bauxite.recentProjects";
const MAX = 20;

export function recentProjects(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** Moves `path` to the front and returns the new list. */
export function touchRecent(path: string): string[] {
  const next = [path, ...recentProjects().filter((p) => p !== path)].slice(0, MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or off: the order just won't survive a restart.
  }
  return next;
}

/** The project tabs left open, in order, and the one showing (null: All projects). Restored on launch. */
const TABS_KEY = "bauxite.openProjects";

export type OpenTabs = { paths: string[]; active: string | null };

export function savedTabs(): OpenTabs {
  try {
    const v = JSON.parse(localStorage.getItem(TABS_KEY) ?? "null");
    const paths = Array.isArray(v?.paths) ? v.paths.filter((p: unknown): p is string => typeof p === "string") : [];
    const active = typeof v?.active === "string" && paths.includes(v.active) ? v.active : null;
    return { paths, active };
  } catch {
    return { paths: [], active: null };
  }
}

export function saveTabs(tabs: OpenTabs) {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(tabs));
  } catch {
    // Storage full or off: tabs just won't come back after a restart.
  }
}
