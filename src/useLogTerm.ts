import { useEffect, useRef, useState } from "react";
import { ITheme, Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { copyOnSelect } from "./copySelect";
import { NoWrap, wideBox } from "./nowrap";
import { THEME } from "./useShell";

/**
 * A read-only xterm for streamed output (deploy logs, `tail -F`): colours and \r progress bars render as in a terminal.
 * With `nowrap`, long lines are never wrapped: the terminal widens to its longest line and the host scrolls sideways.
 */
export function useLogTerm({ active, fontSize, lineHeight, nowrap = false, theme = THEME }: { active: boolean; fontSize: number; lineHeight: number; nowrap?: boolean; theme?: ITheme }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const layoutRef = useRef<() => void>(() => {});
  const resetRef = useRef<() => void>(() => {});
  // Shown for a moment after a selection is copied.
  const [copied, setCopied] = useState(false);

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
      theme: { ...theme, cursor: theme.background },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);

    // nowrap: xterm lives in an inner box sized to the terminal's width; the host is the horizontal scroller.
    const box = nowrap ? wideBox(el) : el;
    term.open(box);
    const wide = nowrap ? new NoWrap(term, fit, el, box) : null;
    const layout = () => {
      if (wide) wide.layout();
      else if (el.offsetParent !== null) fit.fit();
    };
    layoutRef.current = layout;
    resetRef.current = () => wide?.reset();

    layout();
    termRef.current = term;
    const ro = new ResizeObserver(() => layout());
    ro.observe(el);
    const stopCopy = copyOnSelect(term, setCopied);
    return () => {
      stopCopy();
      ro.disconnect();
      wide?.dispose();
      term.dispose();
      if (box !== el) box.remove();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    t.options.fontSize = fontSize;
    t.options.lineHeight = lineHeight;
    layoutRef.current();
  }, [fontSize, lineHeight]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = { ...theme, cursor: theme.background };
  }, [theme]);

  useEffect(() => {
    if (active) requestAnimationFrame(() => layoutRef.current());
  }, [active]);

  return {
    host,
    copied,
    write: (data: string) => termRef.current?.write(data),
    clear: () => {
      termRef.current?.reset();
      resetRef.current();
    },
  };
}
