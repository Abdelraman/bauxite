import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { errorText } from "./api";
import { ArrowUp, Copy, Download, FileIcon, Folder, FolderPlus, Pencil, Refresh, Reveal, Search, Trash, Type, Upload } from "./icons";
import RemotePathBar from "./RemotePathBar";
import { formatBytes, randomId, remoteApi, RemoteServer, SftpEntry, Transfer, unknownHostKey } from "./remoteApi";
import DialogClose from "./DialogClose";
import RemoteEditor, { editable } from "./RemoteEditor";

const fmtDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function parent(p: string) {
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  return i <= 0 ? "/" : t.slice(0, i);
}

const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);

function mode(m: number, dir: boolean) {
  const r = (b: number) => (m & (4 << b) ? "r" : "-") + (m & (2 << b) ? "w" : "-") + (m & (1 << b) ? "x" : "-");
  return (dir ? "d" : "-") + r(6) + r(3) + r(0);
}

type Ask =
  | { kind: "mkdir" }
  | { kind: "rename"; entry: SftpEntry }
  | { kind: "delete"; entries: SftpEntry[] };

/** The right-click menu: on rows (`entries`: what it acts on) or on the folder's empty space. */
type Ctx = { x: number; y: number; entries: SftpEntry[] };

/** Focus is somewhere typing means something else: a field, the terminal, an editor. */
const typingElsewhere = (el: Element | null) =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el as HTMLElement | null)?.isContentEditable;

/** The project's folder on the server over SFTP: browse, upload (also by dropping from Finder), download, rename, delete. */
export default function RemoteFiles({
  project,
  server,
  active,
  onHostKey,
}: {
  /** The project (its path), or { path: "" } on the Servers page. */
  project: { path: string };
  server: RemoteServer;
  active: boolean;
  onHostKey: (fingerprint: string, algorithm: string, retry: () => void) => void;
}) {
  const [dir, setDir] = useState<string | null>(null);
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [dropping, setDropping] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  // Typing filters this folder; Enter searches every subfolder on the server.
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ query: string; dir: string; entries: SftpEntry[]; truncated: boolean } | null>(null);
  const [searching, setSearching] = useState(false);
  const searchSeq = useRef(0);
  const searchBox = useRef<HTMLInputElement>(null);
  const [editPath, setEditPath] = useState(0);
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [editing, setEditing] = useState<SftpEntry | null>(null);
  const ctxRef = useRef<HTMLDivElement>(null);
  const dirRef = useRef(dir);
  dirRef.current = dir;
  const queryRef = useRef(query);
  queryRef.current = query;
  // A dialog or the editor is open: keys belong to it, not the file list.
  const askRef = useRef<unknown>(ask);
  askRef.current = ask ?? editing;

  /** A new search text: filters the folder on screen, dropping any subfolder results. */
  const changeQuery = (text: string) => {
    setQuery(text);
    setFound((f) => {
      if (f) searchSeq.current++;
      return null;
    });
    setSelected(new Set());
  };

  const load = useCallback(
    async (path: string, select?: string) => {
      setLoading(true);
      setError(null);
      try {
        const l = await remoteApi.list(project.path, server.id, path);
        searchSeq.current++;
        setSearching(false);
        setFound(null);
        setQuery("");
        setDir(l.path);
        setEntries(l.entries);
        const picked = select ? l.entries.find((e) => e.name === select)?.path : undefined;
        setSelected(new Set(picked ? [picked] : []));
        if (picked) requestAnimationFrame(() => document.querySelector(`[data-path="${CSS.escape(picked)}"]`)?.scrollIntoView({ block: "center" }));
      } catch (e) {
        const msg = errorText(e);
        const hk = unknownHostKey(msg);
        if (hk) onHostKey(hk.fingerprint, hk.algorithm, () => load(path));
        else setError(msg);
      } finally {
        setLoading(false);
      }
    },
    [project.path, server.id, onHostKey],
  );

  // Start in the project folder; again whenever the server or its folder changes.
  useEffect(() => {
    setDir(null);
    setEntries([]);
    load(server.remotePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id, server.remotePath, server.host, server.user]);

  useEffect(() => {
    const un = listen<Transfer>("remote-transfer", ({ payload: t }) => {
      if (t.serverId !== server.id) return;
      setTransfers((list) => (list.some((x) => x.transferId === t.transferId) ? list.map((x) => (x.transferId === t.transferId ? t : x)) : [...list, t]));
      if (t.done && !t.error && t.direction === "upload" && dirRef.current) load(dirRef.current);
      if (t.done && !t.error) setTimeout(() => setTransfers((list) => list.filter((x) => x.transferId !== t.transferId)), 4000);
    });
    return () => {
      un.then((f) => f());
    };
  }, [server.id, load]);

  const upload = useCallback(
    async (paths: string[]) => {
      const target = dirRef.current;
      if (!target || paths.length === 0) return;
      try {
        await remoteApi.upload(project.path, server.id, paths, target, randomId());
      } catch (e) {
        setError(errorText(e));
      }
    },
    [project.path, server.id],
  );

  // Files dropped from Finder go into the folder on screen.
  useEffect(() => {
    if (!active) return;
    const un = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "enter" || payload.type === "over") setDropping(true);
      else if (payload.type === "leave") setDropping(false);
      else if (payload.type === "drop") {
        setDropping(false);
        upload(payload.paths);
      }
    });
    return () => {
      setDropping(false);
      un.then((f) => f());
    };
  }, [active, upload]);

  // ⌘F jumps to the search box whenever the file browser is on screen.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      // Typing anywhere in the browser filters the folder, like Finder: the keys go to the search box.
      if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.defaultPrevented && !askRef.current && dirRef.current && !typingElsewhere(document.activeElement)) {
        const box = searchBox.current;
        const typed = e.key.length === 1 && (e.key !== " " || queryRef.current !== "");
        if (box && (typed || (e.key === "Backspace" && queryRef.current))) {
          e.preventDefault();
          setCtx(null);
          const next = typed ? queryRef.current + e.key : queryRef.current.slice(0, -1);
          changeQuery(next);
          box.focus();
          requestAnimationFrame(() => box.setSelectionRange(next.length, next.length));
          return;
        }
      }
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || askRef.current) return;
      if (e.key === "f") {
        e.preventDefault();
        searchBox.current?.focus();
        searchBox.current?.select();
      } else if (e.key === "l") {
        e.preventDefault();
        setEditPath((n) => n + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // The right-click menu closes on a click elsewhere, Esc, scrolling or leaving the window.
  useEffect(() => {
    if (!ctx) return;
    const close = () => setCtx(null);
    const onDown = (e: MouseEvent) => !ctxRef.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    document.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [ctx]);

  const pickUpload = async () => {
    const picked = await open({ title: `Upload to ${dir}`, multiple: true });
    if (picked) upload(Array.isArray(picked) ? picked : [picked]);
  };

  const download = async (list: SftpEntry[]) => {
    const target = await open({ title: "Download to…", directory: true, defaultPath: "~/Downloads" });
    if (typeof target !== "string") return;
    try {
      await remoteApi.download(project.path, server.id, list.map((e) => e.path), target, randomId());
    } catch (e) {
      setError(errorText(e));
    }
  };

  const q = query.trim().toLowerCase();
  const shown = found ? found.entries : q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;
  const chosen = shown.filter((e) => selected.has(e.path));

  const deepSearch = async () => {
    const text = query.trim();
    if (!dir || !text) return;
    const seq = ++searchSeq.current;
    setSearching(true);
    setError(null);
    try {
      const r = await remoteApi.search(project.path, server.id, dir, text);
      if (seq !== searchSeq.current) return;
      setFound({ query: text, dir, ...r });
      setSelected(new Set());
    } catch (e) {
      if (seq === searchSeq.current) setError(errorText(e));
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  };

  const clearSearch = () => {
    searchSeq.current++;
    setSearching(false);
    setFound(null);
    setQuery("");
    setSelected(new Set());
  };

  /** Where a search result sits, relative to the folder searched. */
  const where = (e: SftpEntry) => {
    const base = found?.dir.replace(/\/$/, "") ?? "";
    const rel = parent(e.path).slice(base.length).replace(/^\//, "");
    return rel || "this folder";
  };
  const click = (e: SftpEntry, ev: React.MouseEvent) => {
    setSelected((s) => {
      if (ev.metaKey || ev.ctrlKey) {
        const n = new Set(s);
        n.has(e.path) ? n.delete(e.path) : n.add(e.path);
        return n;
      }
      return new Set([e.path]);
    });
  };
  const openEntry = (e: SftpEntry) => (e.isDir ? load(e.path) : editable(e) ? setEditing(e) : download([e]));

  const openCtx = (ev: React.MouseEvent, e?: SftpEntry) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!dir) return;
    let list: SftpEntry[] = [];
    if (e) {
      // Right-clicking a selected row acts on the whole selection; any other row becomes the selection.
      if (selected.has(e.path)) list = chosen;
      else {
        setSelected(new Set([e.path]));
        list = [e];
      }
    } else setSelected(new Set());
    // Kept inside the window: the menu is about 230 × 260.
    setCtx({ x: Math.min(ev.clientX, window.innerWidth - 240), y: Math.min(ev.clientY, window.innerHeight - 270), entries: list });
  };

  const copyPath = async (text: string) => {
    setCtx(null);
    await writeText(text).catch(() => navigator.clipboard?.writeText(text));
  };

  /** Runs a menu item and closes the menu. */
  const pick = (f: () => void) => () => {
    setCtx(null);
    f();
  };

  const onKey = (ev: React.KeyboardEvent) => {
    if (ask || editing) return;
    if (ev.target === searchBox.current) return;
    if ((ev.key === "Backspace" && ev.metaKey) || ev.key === "Delete") chosen.length && setAsk({ kind: "delete", entries: chosen });
    else if (ev.key === "Enter" && chosen.length === 1) setAsk({ kind: "rename", entry: chosen[0] });
    else if (ev.key === "ArrowUp" && ev.metaKey && dir) load(parent(dir));
    else if (ev.key === "a" && ev.metaKey) {
      ev.preventDefault();
      setSelected(new Set(shown.map((e) => e.path)));
    }
  };

  return (
    <div className={`files env-${server.color}`} onKeyDown={onKey} tabIndex={-1}>
      <div className="files-bar">
        <button className="btn icon ghost" title="Up one folder (⌘↑). ⌘L types a path." disabled={!dir || dir === "/"} onClick={() => dir && load(parent(dir))}>
          <ArrowUp size={15} />
        </button>
        <RemotePathBar
          dir={dir}
          entries={entries}
          focusKey={editPath}
          listDir={(d) => remoteApi.list(project.path, server.id, d).then((l) => l.entries)}
          onNavigate={(path, select) => load(path, select)}
        />
        <label className={`files-search ${query ? "has" : ""}`} title="Search (⌘F). Enter searches subfolders too.">
          {searching ? <span className="spinner" /> : <Search size={14} />}
          <input
            ref={searchBox}
            value={query}
            placeholder="Search files"
            aria-label="Search files"
            spellCheck={false}
            disabled={!dir}
            onChange={(e) => changeQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") deepSearch();
              else if (e.key === "Escape") {
                e.stopPropagation();
                clearSearch();
              }
            }}
          />
          {query && (
            <button type="button" className="files-search-x" aria-label="Clear search" onClick={clearSearch}>
              ×
            </button>
          )}
        </label>
        <button className={`btn icon ghost ${loading ? "spinning" : ""}`} title="Refresh" disabled={!dir || loading} onClick={() => dir && load(dir)}>
          <Refresh size={15} />
        </button>
        <button className="btn icon ghost" title="New folder" disabled={!dir} onClick={() => setAsk({ kind: "mkdir" })}>
          <FolderPlus size={15} />
        </button>
        <button className="btn" disabled={!dir} onClick={pickUpload}>
          <Upload size={14} /> Upload
        </button>
      </div>

      {found && (
        <div className="files-found">
          <Search size={14} />
          <span>
            {found.entries.length === 0
              ? <>Nothing named like “{found.query}” in {found.dir}</>
              : <>{found.truncated ? `First ${found.entries.length}` : found.entries.length} {found.entries.length === 1 ? "match" : "matches"} for “{found.query}” in {found.dir} and its subfolders</>}
          </span>
          <span className="spacer" />
          <button className="btn ghost small" onClick={clearSearch}>
            Back to folder
          </button>
        </div>
      )}

      {error && <div className="banner error files-error">{error}</div>}

      <div className="files-body">
      <div className={`files-list ${loading ? "busy-dim" : ""}`} role="grid" aria-label={`Files in ${dir ?? server.remotePath}`} onContextMenu={(ev) => openCtx(ev)}>
        <div className="files-row files-head" role="row">
          <span>Name</span>
          <span>Size</span>
          <span>Modified</span>
          <span>Permissions</span>
        </div>
        {dir && !found && entries.length === 0 && !loading && !error && (
          <div className="files-empty">
            <Folder size={22} />
            <p>This folder is empty. Drop files here from Finder to upload them.</p>
          </div>
        )}
        {shown.map((e) => (
          <div
            key={e.path}
            data-path={e.path}
            role="row"
            tabIndex={0}
            aria-selected={selected.has(e.path)}
            className={`files-row ${selected.has(e.path) ? "sel" : ""} ${e.name.startsWith(".") ? "dotfile" : ""} ${ctx?.entries.some((x) => x.path === e.path) ? "ctx-on" : ""}`}
            onClick={(ev) => click(e, ev)}
            onContextMenu={(ev) => openCtx(ev, e)}
            onDoubleClick={() => openEntry(e)}
            onKeyDown={(ev) => ev.key === " " && openEntry(e)}
          >
            <span className="files-name">
              {e.isDir ? <Folder size={16} /> : <FileIcon size={16} />}
              <span className="files-label">{e.name}</span>
              {e.isLink && <span className="ver">link</span>}
              {found && <span className="files-where" title={e.path}>{where(e)}</span>}
            </span>
            <span className="files-meta">{e.isDir ? "" : formatBytes(e.size)}</span>
            <span className="files-meta">{e.mtime ? fmtDate.format(new Date(e.mtime * 1000)) : ""}</span>
            <span className="files-meta mono">{mode(e.mode, e.isDir)}</span>
          </div>
        ))}
        {q && !found && dir && (
          <button className="files-deep" onClick={deepSearch} disabled={searching}>
            <Search size={14} />
            <span>
              {shown.length === 0 ? "Nothing here matches. " : ""}Search all subfolders of {dir} for “{query.trim()}”
            </span>
            <kbd>↵</kbd>
          </button>
        )}
      </div>
      </div>

      {transfers.length > 0 && (
        <div className="transfers">
          {transfers.map((t) => {
            const pct = t.total ? Math.min(100, Math.round((t.transferred / t.total) * 100)) : t.done ? 100 : 0;
            return (
              <div key={t.transferId} className={`transfer ${t.error ? "failed" : t.done ? "done" : ""}`}>
                {t.direction === "upload" ? <Upload size={14} /> : <Download size={14} />}
                <span className="transfer-name">{t.name}</span>
                <span className="transfer-bar">
                  <span style={{ width: `${pct}%` }} />
                </span>
                <span className="transfer-meta">
                  {t.error ? t.error : t.done ? "Done" : `${formatBytes(t.transferred)} of ${formatBytes(t.total)}`}
                </span>
                {!t.done ? (
                  <button className="btn ghost small" onClick={() => remoteApi.cancelTransfer(t.transferId)}>
                    Cancel
                  </button>
                ) : (
                  <button className="btn ghost small" onClick={() => setTransfers((l) => l.filter((x) => x.transferId !== t.transferId))}>
                    Clear
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {dropping && dir && (
        <div className="drop-zone">
          <Upload size={26} />
          <strong>Drop to upload</strong>
          <span>into {dir}</span>
        </div>
      )}

      {ctx && dir && (
        <div ref={ctxRef} className="ctx-menu files-ctx" role="menu" style={{ left: ctx.x, top: ctx.y }} onContextMenu={(e) => e.preventDefault()}>
          {ctx.entries.length === 0 ? (
            <>
              <div className="ctx-title">
                <Folder size={13} />
                {dir}
              </div>
              <button role="menuitem" autoFocus onClick={pick(() => setAsk({ kind: "mkdir" }))}>
                <FolderPlus size={16} /> New folder…
              </button>
              <button role="menuitem" onClick={pick(pickUpload)}>
                <Upload size={16} /> Upload files…
              </button>
              <button role="menuitem" onClick={pick(() => load(dir))}>
                <Refresh size={16} /> Refresh
              </button>
              <div className="ctx-sep" />
              <button role="menuitem" onClick={() => copyPath(dir)}>
                <Copy size={16} /> Copy folder path
              </button>
            </>
          ) : (
            <>
              <div className="ctx-title">
                {ctx.entries.length === 1 ? (ctx.entries[0].isDir ? <Folder size={13} /> : <FileIcon size={13} />) : null}
                {ctx.entries.length === 1 ? ctx.entries[0].name : `${ctx.entries.length} items`}
              </div>
              {ctx.entries.length === 1 && ctx.entries[0].isDir && (
                <button role="menuitem" autoFocus onClick={pick(() => load(ctx.entries[0].path))}>
                  <Folder size={16} /> Open
                </button>
              )}
              {found && ctx.entries.length === 1 && (
                <button role="menuitem" onClick={pick(() => load(parent(ctx.entries[0].path), ctx.entries[0].name))}>
                  <Reveal size={16} /> Show in folder
                </button>
              )}
              {ctx.entries.length === 1 && editable(ctx.entries[0]) && (
                <button role="menuitem" autoFocus onClick={pick(() => setEditing(ctx.entries[0]))}>
                  <Pencil size={16} /> Edit
                </button>
              )}
              <button role="menuitem" autoFocus={!(ctx.entries.length === 1 && (ctx.entries[0].isDir || editable(ctx.entries[0])))} onClick={pick(() => download(ctx.entries))}>
                <Download size={16} /> Download…
              </button>
              {ctx.entries.length === 1 && (
                <button role="menuitem" onClick={pick(() => setAsk({ kind: "rename", entry: ctx.entries[0] }))}>
                  <Type size={16} /> Rename…
                  <kbd className="ctx-key">↵</kbd>
                </button>
              )}
              <button role="menuitem" onClick={() => copyPath(ctx.entries.map((e) => e.path).join("\n"))}>
                <Copy size={16} /> {ctx.entries.length === 1 ? "Copy path" : "Copy paths"}
              </button>
              <div className="ctx-sep" />
              <button role="menuitem" className="danger" onClick={pick(() => setAsk({ kind: "delete", entries: ctx.entries }))}>
                <Trash size={16} /> Delete{ctx.entries.length > 1 ? ` ${ctx.entries.length} items` : ""}…
                <kbd className="ctx-key">⌘⌫</kbd>
              </button>
            </>
          )}
        </div>
      )}

      {editing && (
        <RemoteEditor
          project={project}
          server={server}
          entry={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            // Quietly refresh size and date, keeping the selection and any search.
            const d = dirRef.current;
            if (d && !found) remoteApi.list(project.path, server.id, d).then((l) => dirRef.current === l.path && setEntries(l.entries)).catch(() => {});
          }}
          onDownload={(e) => download([e])}
        />
      )}

      {ask && dir && (
        <AskDialog
          ask={ask}
          dir={dir}
          server={server}
          onCancel={() => setAsk(null)}
          onDone={async (run) => {
            await run();
            setAsk(null);
            if (found) deepSearch();
            else load(dir);
          }}
          project={project}
        />
      )}
    </div>
  );
}

function AskDialog({
  ask,
  dir,
  server,
  project,
  onCancel,
  onDone,
}: {
  ask: Ask;
  dir: string;
  server: RemoteServer;
  /** The project (its path), or { path: "" } on the Servers page. */
  project: { path: string };
  onCancel: () => void;
  onDone: (run: () => Promise<void>) => Promise<void>;
}) {
  const [name, setName] = useState(ask.kind === "rename" ? ask.entry.name : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    // Select the name without its extension, like Finder.
    const dot = name.lastIndexOf(".");
    el.setSelectionRange(0, ask.kind === "rename" && dot > 0 ? dot : name.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  const valid = ask.kind === "delete" || (name.trim() !== "" && !name.includes("/") && name !== "." && name !== "..");
  const go = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onDone(async () => {
        if (ask.kind === "mkdir") await remoteApi.mkdir(project.path, server.id, join(dir, name.trim()));
        else if (ask.kind === "rename") {
          if (name.trim() !== ask.entry.name) await remoteApi.rename(project.path, server.id, ask.entry.path, join(parent(ask.entry.path), name.trim()));
        } else await remoteApi.remove_(project.path, server.id, ask.entries.map((e) => e.path));
      });
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const title =
    ask.kind === "mkdir"
      ? "New folder"
      : ask.kind === "rename"
        ? `Rename ${ask.entry.name}`
        : ask.entries.length === 1
          ? `Delete ${ask.entries[0].name}?`
          : `Delete ${ask.entries.length} items?`;

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="ask-title">
        <DialogClose onClose={() => onCancel()} disabled={busy} />
        {ask.kind === "delete" && (
          <div className="dialog-icon">
            <Trash size={20} />
          </div>
        )}
        <h2 id="ask-title">{title}</h2>
        {ask.kind === "delete" ? (
          <p className="muted">
            {ask.entries.some((e) => e.isDir) ? "Folders are deleted with everything inside them. " : ""}
            This deletes them on <strong>{server.label}</strong> ({server.host}) and can't be undone.
          </p>
        ) : (
          <label>
            Name
            <input ref={input} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go()} spellCheck={false} />
          </label>
        )}
        {error && <div className="banner error">{error}</div>}
        <div className="dialog-actions">
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className={`btn ${ask.kind === "delete" ? "danger" : "primary"}`} onClick={go} disabled={!valid || busy} autoFocus={ask.kind === "delete"}>
            {busy ? <span className="spinner light" /> : null}
            {ask.kind === "mkdir" ? "Create folder" : ask.kind === "rename" ? "Rename" : "Delete"}
          </button>
        </div>
      </div>
    </div>
  );
}
