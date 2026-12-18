import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { THEME } from "./useShell";

/** A read-only xterm for streamed output (deploy logs, `tail -F`): colours and \r progress bars render as in a terminal. */
export function useLogTerm({ active, fontSize, lineHeight }: { active: boolean; fontSize: number; lineHeight: number }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    const el = host.current!;
    const term = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
      fontSize,
      lineHeight,
      disableStdin: true,
      cursorBlink: false,
      cursorInactiveStyle: "none",
      convertEol: true,
      scrollback: 10000,
      theme: { ...THEME, cursor: THEME.background },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;
    const ro = new ResizeObserver(() => el.offsetParent !== null && fit.fit());
    ro.observe(el);
    return () => {
      ro.disconnect();
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    t.options.fontSize = fontSize;
    t.options.lineHeight = lineHeight;
    if (host.current?.offsetParent !== null) fitRef.current?.fit();
  }, [fontSize, lineHeight]);

  useEffect(() => {
    if (active) requestAnimationFrame(() => fitRef.current?.fit());
  }, [active]);

  return {
    host,
    write: (data: string) => termRef.current?.write(data),
    clear: () => termRef.current?.reset(),
  };
}
