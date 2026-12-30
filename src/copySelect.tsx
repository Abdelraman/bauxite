import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { Terminal } from "@xterm/xterm";
import { Check } from "./icons";

const SHOWN_MS = 1400;

const copyText = (text: string) => writeText(text).catch(() => navigator.clipboard?.writeText(text));

/** The "Copied" note in a console's header, shown for a moment after a selection is copied. */
export function Copied({ show, className = "" }: { show: boolean; className?: string }) {
  return (
    <span className={`copied ${className} ${show ? "show" : ""}`} aria-live="polite">
      {show && (
        <>
          <Check size={13} /> Copied
        </>
      )}
    </span>
  );
}

/** Copy on select, like iTerm: what is selected in the terminal goes to the clipboard. Returns the cleanup. */
export function copyOnSelect(term: Terminal, setCopied: (on: boolean) => void) {
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const select = term.onSelectionChange(() => {
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      const text = term.getSelection();
      if (!text.trim()) return;
      copyText(text)
        .then(() => {
          if (closed) return;
          setCopied(true);
          clearTimeout(hideTimer);
          hideTimer = setTimeout(() => setCopied(false), SHOWN_MS);
        })
        .catch(() => {});
    }, 120);
  });
  return () => {
    closed = true;
    select.dispose();
    clearTimeout(copyTimer);
    clearTimeout(hideTimer);
  };
}

/** Consoles drawn as plain text rather than xterm: worker, service and install logs, and a recipe's script. */
const TEXT_CONSOLES = "pre.terminal, pre.dd-log, .rcp-script pre";

/** Copy on select for every plain-text console in the app. Called once at startup. */
export function installTextCopyOnSelect() {
  let from: HTMLElement | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  const note = document.createElement("span");
  note.className = "copied copied-float";
  note.setAttribute("aria-live", "polite");
  note.textContent = "Copied";
  document.body.append(note);

  document.addEventListener("mousedown", (e) => {
    from = e.button === 0 && e.target instanceof Element ? e.target.closest<HTMLElement>(TEXT_CONSOLES) : null;
  }, true);

  document.addEventListener("mouseup", () => {
    const pre = from;
    from = null;
    if (!pre) return;
    // A click on selected text clears the selection only after mouseup.
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode || !pre.contains(sel.anchorNode)) return;
      // Dragged past the console: keep only its own text.
      if (!pre.contains(sel.focusNode)) {
        const after = pre.compareDocumentPosition(sel.focusNode) & Node.DOCUMENT_POSITION_FOLLOWING;
        sel.setBaseAndExtent(sel.anchorNode, sel.anchorOffset, pre, after ? pre.childNodes.length : 0);
      }
      const text = sel.toString();
      if (!text.trim()) return;
      copyText(text)
        .then(() => {
          const box = pre.getBoundingClientRect();
          note.style.top = `${Math.max(box.top, 0) + 10}px`;
          note.style.right = `${window.innerWidth - box.right + 18}px`;
          note.classList.add("show");
          clearTimeout(hideTimer);
          hideTimer = setTimeout(() => note.classList.remove("show"), SHOWN_MS);
        })
        .catch(() => {});
    }, 0);
  }, true);
}
