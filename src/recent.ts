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
