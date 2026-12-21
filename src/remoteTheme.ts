import { createContext, type CSSProperties, useContext } from "react";
import type { ITheme } from "@xterm/xterm";
import { RemoteColor, RemoteServer, risky } from "./remoteApi";
import { THEME } from "./useShell";

/**
 * A server's terminal wears the server's colour, so it's never mistaken for a local one.
 * Fixed colours rather than --env: xterm needs hex, and the slab is dark in both app themes.
 * Gray is a cool slate, mixed in stronger: plain gray would look like the local slab.
 */
const TINT: Record<RemoteColor, { color: string; bg: number; head: number }> = {
  red: { color: "#ff4433", bg: 0.13, head: 0.24 },
  amber: { color: "#f0a818", bg: 0.13, head: 0.24 },
  green: { color: "#2fbf71", bg: 0.13, head: 0.24 },
  blue: { color: "#3b82f6", bg: 0.15, head: 0.27 },
  violet: { color: "#8b5cf6", bg: 0.15, head: 0.27 },
  gray: { color: "#9db4d0", bg: 0.18, head: 0.29 },
};

/** `amount` of `over` mixed into `base` (#rrggbb). */
const mix = (base: string, over: string, amount: number) =>
  "#" +
  [1, 3, 5]
    .map((i) => {
      const b = parseInt(base.slice(i, i + 2), 16);
      const o = parseInt(over.slice(i, i + 2), 16);
      return Math.round(b + (o - b) * amount).toString(16).padStart(2, "0");
    })
    .join("");

const themeFor = (c: RemoteColor): ITheme => {
  const { color, bg } = TINT[c];
  const background = mix(THEME.background, color, bg);
  return {
    ...THEME,
    background,
    black: background,
    cursor: mix(color, "#ffffff", 0.2),
    cursorAccent: background,
    selectionBackground: `${color}66`,
    // Dim text keeps its contrast on the lighter, tinted slab.
    brightBlack: "#96938d",
  };
};

// One object per colour, so a render doesn't hand xterm a "new" theme.
const themes = Object.fromEntries((Object.keys(TINT) as RemoteColor[]).map((c) => [c, themeFor(c)])) as Record<RemoteColor, ITheme>;

const remoteTheme = (s: RemoteServer) => themes[s.color] ?? themes.gray;

/** Class and colours for the slab around a server's terminal, matching `remoteTheme`. Production gets a solid red header. */
const remoteSlab = (s: RemoteServer): { className: string; style: CSSProperties } => {
  const { color, bg, head } = TINT[s.color] ?? TINT.gray;
  return {
    className: `remote-console tinted env-${s.color} ${risky(s) ? "production" : ""}`,
    style: {
      "--c-bg": mix(THEME.background, color, bg),
      "--c-head": mix(THEME.background, color, head),
      "--c-raise": mix(THEME.background, color, head + 0.1),
      "--c-hover": mix(THEME.background, color, head + 0.18),
    } as CSSProperties,
  };
};

/** The "Color remote terminals" setting. */
export const RemoteColors = createContext(true);

/** How a server's terminal looks: its own colours, or the local look with a thin stripe when the setting is off. */
export function useRemoteLook(s: RemoteServer): { theme: ITheme; slab: { className: string; style?: CSSProperties } } {
  return useContext(RemoteColors)
    ? { theme: remoteTheme(s), slab: remoteSlab(s) }
    : { theme: THEME, slab: { className: `remote-console env-${s.color}` } };
}
