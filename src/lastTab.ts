// The tab last used in each project, per localStorage key, so reopening a project lands there again.
const read = (key: string): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "{}");
  } catch {
    return {};
  }
};

export const loadTab = (key: string, path: string): string | undefined => read(key)[path];

export const saveTab = (key: string, path: string, tab: string) => {
  try {
    localStorage.setItem(key, JSON.stringify({ ...read(key), [path]: tab }));
  } catch {}
};
