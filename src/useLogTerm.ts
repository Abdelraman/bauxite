import { useEffect, useRef } from "react";
import { ITheme, Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { THEME } from "./useShell";

/**
 * A read-only xterm for streamed output (deploy logs, `tail -F`): colours and \r progress bars render as in a terminal.
 * With `nowrap`, long lines are never wrapped: the terminal widens to its longest line and the host scrolls sideways.
 */
export function useLogTerm({ active, fontSize, lineHeight, nowrap = false, theme = THEME }: { active: boolean; fontSize: number; lineHeight: number; nowrap?: boolean; theme?: ITheme }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const layoutRef = useRef<() => void>(() => {});
  const widenRef = useRef<() => void>(() => {});
  const resetRef = useRef<() => void>(() => {});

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
    const box = nowrap ? el.appendChild(Object.assign(document.createElement("div"), { className: "term-wide" })) : el;
    term.open(box);

    let longest = 0; // longest logical line seen, in cells
    let scanFrom = 0; // first buffer row of the last (possibly still growing) logical line
    let frame = 0;

    /** Measures logical lines from `scanFrom` (a wrapped row continues the line above it). */
    const scan = () => {
      const buf = term.buffer.active;
      const end = buf.baseY + buf.cursorY + 1; // rows below the cursor are blank screen, not output
      let i = Math.min(scanFrom, end - 1);
      while (i < end) {
        let j = i + 1;
        while (j < end && buf.getLine(j)?.isWrapped) j++;
        // every row but the last is full width; the last counts up to its final non-blank cell
        const len = (j - 1 - i) * term.cols + (buf.getLine(j - 1)?.translateToString(true).length ?? 0);
        longest = Math.max(longest, len);
        scanFrom = i;
        i = j;
      }
    };

    const layout = () => {
      if (el.offsetParent === null) return;
      if (!nowrap) return fit.fit();
      box.style.width = `${el.clientWidth}px`;
      const dims = fit.proposeDimensions();
      if (!dims || !Number.isFinite(dims.cols)) return;
      const cols = Math.max(dims.cols, longest + 1);
      // cell width from the screen as drawn now (xterm repaints the new size a frame later)
      const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
      const cell = screen && term.cols ? screen.getBoundingClientRect().width / term.cols : 0;
      if (cols !== term.cols || dims.rows !== term.rows) {
        term.resize(cols, dims.rows);
        // reflow moved rows around; measure again from the top
        scanFrom = 0;
        scan();
      }
      if (cols > dims.cols && cell) {
        const cs = getComputedStyle(term.element!);
        const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
        box.style.width = `${Math.ceil(cols * cell + pad + 14)}px`; // + room for the vertical scrollbar
      }
    };

    const widen = () => {
      if (!nowrap || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        scan();
        if (longest + 1 > term.cols) layout();
      });
    };

    layoutRef.current = layout;
    widenRef.current = widen;
    resetRef.current = () => {
      longest = 0;
      scanFrom = 0;
      el.scrollLeft = 0;
      layout();
    };

    layout();
    termRef.current = term;
    fitRef.current = fit;
    const ro = new ResizeObserver(() => layout());
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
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
    write: (data: string) => termRef.current?.write(data, () => widenRef.current()),
    clear: () => {
      termRef.current?.reset();
      resetRef.current();
    },
  };
}
