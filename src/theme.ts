import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Theme } from "./api";

const KEY = "bauxite.theme";
const dark = () => window.matchMedia("(prefers-color-scheme: dark)");

/** Sets `data-theme` on <html>: the CSS swaps its colour variables on it. */
function apply(theme: Theme) {
  const resolved = theme === "system" ? (dark().matches ? "dark" : "light") : theme;
  document.documentElement.dataset.theme = resolved;
}

/**
 * Runs before React renders, from the last theme this Mac used, so a dark
 * window doesn't flash white while the settings load.
 */
export function applyStoredTheme() {
  const t = localStorage.getItem(KEY);
  apply(t === "light" || t === "dark" ? t : "system");
}

/** Follows the theme setting, and macOS's appearance while it's "system". */
export function useTheme(theme: Theme | undefined) {
  useEffect(() => {
    if (!theme) return;
    localStorage.setItem(KEY, theme);
    apply(theme);
    // The native window (traffic lights, scroll bars) matches too; null follows macOS.
    if ("__TAURI_INTERNALS__" in window) {
      getCurrentWindow()
        .setTheme(theme === "system" ? null : theme)
        .catch(() => {});
    }
    if (theme !== "system") return;
    const mq = dark();
    const onChange = () => apply("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme]);
}
