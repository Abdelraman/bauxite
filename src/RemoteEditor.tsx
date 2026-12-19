import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText } from "./api";
import { Download, FileIcon } from "./icons";
import { formatBytes, remoteApi, RemoteServer, SftpEntry } from "./remoteApi";
import DialogClose from "./DialogClose";

/** Extensions that are never text: double-clicking these downloads instead of opening the editor. */
const BINARY = new Set(
  "png jpg jpeg gif webp avif ico bmp tiff psd heic svgz mp3 mp4 m4a mov avi mkv webm wav ogg flac zip gz tgz bz2 xz 7z rar tar jar war phar pdf doc docx xls xlsx ppt pptx odt woff woff2 ttf otf eot so dylib dll exe bin o a class pyc sqlite sqlite3 db dmg iso deb rpm".split(" "),
);

/** Whether a file is worth opening in the editor (the server still checks that it really is text). */
export function editable(e: SftpEntry) {
  if (e.isDir) return false;
  const dot = e.name.lastIndexOf(".");
  return dot <= 0 || !BINARY.has(e.name.slice(dot + 1).toLowerCase());
}

/** `.env`, `.env.production`, `x.env`: shown with key/value colours. */
const isEnv = (name: string) => /^\.env(\..+)?$|\.env$/i.test(name);

/** Colours an env file line by line: comments, keys, values. Escaped, for the layer behind the textarea. */
function highlightEnv(text: string) {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*#/.test(line)) return `<span class="hl-c">${esc(line)}</span>`;
      const m = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)(\s*=)(.*)$/.exec(line);
      if (!m) return esc(line);
      const [, ws, exp = "", key, eq, val] = m;
      const v = /^\s*(["']).*\1\s*$/.test(val) ? `<span class="hl-s">${esc(val)}</span>` : `<span class="hl-v">${esc(val)}</span>`;
      return `${ws}${exp ? `<span class="hl-k2">${esc(exp)}</span>` : ""}<span class="hl-k">${esc(key)}</span><span class="hl-eq">${esc(eq)}</span>${v}`;
    })
    .join("\n");
}

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; original: string; mtime: number; crlf: boolean };

/** Opens a text file from the server in an editor; ⌘S saves it straight back over SFTP. */
export default function RemoteEditor({
  project,
  server,
  entry,
  onClose,
  onSaved,
  onDownload,
}: {
  project: { path: string };
  server: RemoteServer;
  entry: SftpEntry;
  onClose: () => void;
  onSaved: () => void;
  onDownload: (e: SftpEntry) => void;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [cursor, setCursor] = useState({ ln: 1, col: 1 });
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLPreElement>(null);

  const env = isEnv(entry.name);
  const dirty = state.kind === "ready" && text !== state.original;

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    setError(null);
    setConflict(false);
    try {
      const f = await remoteApi.readText(project.path, server.id, entry.path);
      const crlf = f.text.includes("\r\n");
      const body = crlf ? f.text.replace(/\r\n/g, "\n") : f.text;
      setText(body);
      setState({ kind: "ready", original: body, mtime: f.mtime, crlf });
      requestAnimationFrame(() => {
        area.current?.focus();
        area.current?.setSelectionRange(0, 0);
      });
    } catch (e) {
      setState({ kind: "error", message: errorText(e) });
    }
  }, [project.path, server.id, entry.path]);

  useEffect(() => {
    load();
  }, [load]);

  const save = useCallback(
    async (force = false): Promise<boolean> => {
      if (state.kind !== "ready" || saving) return false;
      setSaving(true);
      setError(null);
      try {
        const body = state.crlf ? text.replace(/\n/g, "\r\n") : text;
        const r = await remoteApi.writeText(project.path, server.id, entry.path, body, force ? undefined : state.mtime);
        setState({ ...state, original: text, mtime: r.mtime });
        setConflict(false);
        setSaved(true);
        setTimeout(() => setSaved(false), 1800);
        onSaved();
        return true;
      } catch (e) {
        const msg = errorText(e);
        if (msg.startsWith("CHANGED:")) setConflict(true);
        else setError(msg);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [state, saving, text, project.path, server.id, entry.path, onSaved],
  );

  const close = useCallback(() => {
    if (saving) return;
    if (dirty) setConfirmClose(true);
    else onClose();
  }, [saving, dirty, onClose]);

  // ⌘S saves, Esc closes (asking first when there are unsaved changes).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation();
        save();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (confirmClose) setConfirmClose(false);
        else close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [save, close, confirmClose]);

  const lines = useMemo(() => text.split("\n").length, [text]);
  const html = useMemo(() => (env ? highlightEnv(text) + "\n" : ""), [env, text]);

  const syncScroll = () => {
    const a = area.current;
    if (!a) return;
    if (gutter.current) gutter.current.scrollTop = a.scrollTop;
    if (layer.current) {
      layer.current.scrollTop = a.scrollTop;
      layer.current.scrollLeft = a.scrollLeft;
    }
  };

  const trackCursor = () => {
    const a = area.current;
    if (!a) return;
    const before = a.value.slice(0, a.selectionStart);
    const ln = before.split("\n").length;
    setCursor({ ln, col: a.selectionStart - before.lastIndexOf("\n") });
  };

  const onAreaKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Keys typed here belong to the editor, not the file list behind it.
    e.stopPropagation();
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      // insertText keeps ⌘Z working.
      document.execCommand("insertText", false, "  ");
    }
  };

  return (
    <div className="overlay editor-overlay" onMouseDown={(e) => e.target === e.currentTarget && !dirty && close()}>
      <div className={`dialog editor env-${server.color}`} role="dialog" aria-modal="true" aria-label={`Edit ${entry.name}`}>
        <header className="editor-head">
          <span className="editor-icon">
            <FileIcon size={16} />
          </span>
          <div className="editor-title">
            <strong>
              {entry.name}
              {dirty && <span className="editor-dirty" title="Unsaved changes" />}
            </strong>
            <span title={entry.path}>
              <span className="env-dot" /> {server.label} · {entry.path}
            </span>
          </div>
          <span className="spacer" />
          {saved && <span className="editor-saved">Saved</span>}
          {state.kind === "ready" && (
            <>
              <button className="btn ghost" disabled={!dirty || saving} onClick={() => setText(state.original)} title="Undo every change since the last save">
                Revert
              </button>
              <button className="btn primary" disabled={!dirty || saving} onClick={() => save()}>
                {saving ? <span className="spinner light" /> : null}
                Save <kbd>⌘S</kbd>
              </button>
            </>
          )}
          <DialogClose onClose={close} disabled={saving} />
        </header>

        {conflict && (
          <div className="banner error editor-banner">
            <span>
              <strong>{entry.name}</strong> changed on the server after you opened it.
            </span>
            <span className="spacer" />
            <button className="btn small" onClick={load}>
              Reload theirs
            </button>
            <button className="btn small danger" onClick={() => save(true)}>
              Overwrite with mine
            </button>
          </div>
        )}
        {error && <div className="banner error editor-banner">{error}</div>}

        {state.kind === "loading" && (
          <div className="editor-empty">
            <span className="spinner" /> Opening {entry.name}…
          </div>
        )}
        {state.kind === "error" && (
          <div className="editor-empty">
            <FileIcon size={22} />
            <p>{state.message}</p>
            <button
              className="btn"
              onClick={() => {
                onClose();
                onDownload(entry);
              }}
            >
              <Download size={14} /> Download instead
            </button>
          </div>
        )}
        {state.kind === "ready" && (
          <div className={`editor-body ${env ? "hl" : ""}`}>
            <div className="editor-gutter" ref={gutter} aria-hidden>
              {Array.from({ length: lines }, (_, i) => (
                <div key={i} className={i + 1 === cursor.ln ? "on" : ""}>
                  {i + 1}
                </div>
              ))}
            </div>
            <div className="editor-code">
              {env && <pre ref={layer} className="editor-layer" aria-hidden dangerouslySetInnerHTML={{ __html: html }} />}
              <textarea
                ref={area}
                value={text}
                wrap="off"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                aria-label={`Contents of ${entry.name}`}
                onChange={(e) => {
                  setText(e.target.value);
                  trackCursor();
                }}
                onScroll={syncScroll}
                onSelect={trackCursor}
                onKeyDown={onAreaKey}
              />
            </div>
          </div>
        )}

        <footer className="editor-foot">
          {state.kind === "ready" ? (
            <>
              <span>
                Ln {cursor.ln}, Col {cursor.col}
              </span>
              <span>{lines} lines</span>
              <span>{formatBytes(new Blob([text]).size)}</span>
              <span>UTF-8 · {state.crlf ? "CRLF" : "LF"}</span>
              <span className="spacer" />
              <span className={dirty ? "editor-state dirty" : "editor-state"}>{dirty ? "Unsaved changes" : "Saved on server"}</span>
            </>
          ) : (
            <span>{entry.path}</span>
          )}
        </footer>

        {confirmClose && (
          <div className="editor-confirm" role="alertdialog" aria-label="Unsaved changes">
            <div>
              <strong>Save changes to {entry.name}?</strong>
              <p className="muted">Your edits go to {server.label} when you save. Closing without saving loses them.</p>
              <div className="dialog-actions">
                <button className="btn editor-discard" onClick={onClose}>
                  Discard
                </button>
                <button className="btn" onClick={() => setConfirmClose(false)}>
                  Keep editing
                </button>
                <button
                  className="btn primary"
                  autoFocus
                  onClick={async () => {
                    if (await save()) onClose();
                    else setConfirmClose(false);
                  }}
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
