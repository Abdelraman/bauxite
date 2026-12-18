import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { errorText } from "./api";
import { ArrowUp, Download, FileIcon, Folder, FolderPlus, Pencil, Refresh, Search, Trash, Upload } from "./icons";
import RemotePathBar from "./RemotePathBar";
import { formatBytes, randomId, remoteApi, RemoteServer, SftpEntry, Transfer, unknownHostKey } from "./remoteApi";
import DialogClose from "./DialogClose";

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
  const dirRef = useRef(dir);
  dirRef.current = dir;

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
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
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
  }, [active]);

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
  const openEntry = (e: SftpEntry) => (e.isDir ? load(e.path) : download([e]));

  const onKey = (ev: React.KeyboardEvent) => {
    if (ask) return;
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
            onChange={(e) => {
              setQuery(e.target.value);
              if (found) {
                searchSeq.current++;
                setFound(null);
              }
              setSelected(new Set());
            }}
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

      {chosen.length > 0 && (
        <div className="files-selection">
          <span>
            {chosen.length === 1 ? chosen[0].name : `${chosen.length} items`} selected
          </span>
          <span className="spacer" />
          <button className="btn ghost" onClick={() => download(chosen)}>
            <Download size={14} /> Download
          </button>
          {chosen.length === 1 && (
            <button className="btn ghost" onClick={() => setAsk({ kind: "rename", entry: chosen[0] })}>
              <Pencil size={14} /> Rename
            </button>
          )}
          <button className="btn ghost del" onClick={() => setAsk({ kind: "delete", entries: chosen })}>
            <Trash size={14} /> Delete
          </button>
        </div>
      )}

      {error && <div className="banner error files-error">{error}</div>}

      <div className={`files-list ${loading ? "busy-dim" : ""}`} role="grid" aria-label={`Files in ${dir ?? server.remotePath}`}>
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
            className={`files-row ${selected.has(e.path) ? "sel" : ""} ${e.name.startsWith(".") ? "dotfile" : ""}`}
            onClick={(ev) => click(e, ev)}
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

      {ask && dir && (
        <AskDialog
          ask={ask}
          dir={dir}
          server={server}
          onCancel={() => setAsk(null)}
          onDone={async (run) => {
            await run();
            setAsk(null);
            load(dir);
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
          if (name.trim() !== ask.entry.name) await remoteApi.rename(project.path, server.id, ask.entry.path, join(dir, name.trim()));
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
