import { useEffect, useRef, useState } from "react";
import { FileIcon, Folder } from "./icons";
import { SftpEntry } from "./remoteApi";

/** How long a folder listing is reused for completion. */
const LISTING_TTL = 10_000;

type Cached = { at: number; entries: Promise<SftpEntry[]>; resolved?: SftpEntry[] };

const withSlash = (p: string) => (p.endsWith("/") ? p : `${p}/`);

/** Breadcrumb parts of an absolute path: ["/", "/var", "/var/www"…]. */
function crumbs(p: string) {
  const parts = p.split("/").filter(Boolean);
  return [{ name: "/", path: "/" }, ...parts.map((name, i) => ({ name, path: "/" + parts.slice(0, i + 1).join("/") }))];
}

/** Splits what's typed into the folder to list and the name being completed; relative input is under `cwd`. */
export function splitForCompletion(input: string, cwd: string) {
  const i = input.lastIndexOf("/");
  const dirPart = input.slice(0, i + 1);
  const prefix = input.slice(i + 1);
  const absolute = dirPart.startsWith("/") || dirPart.startsWith("~");
  return { dir: absolute ? dirPart : withSlash(cwd) + dirPart, prefix };
}

export function commonPrefix(names: string[], ignoreCase: boolean) {
  let out = names[0] ?? "";
  for (const name of names.slice(1)) {
    let i = 0;
    while (i < out.length && i < name.length) {
      const a = ignoreCase ? out[i].toLowerCase() : out[i];
      const b = ignoreCase ? name[i].toLowerCase() : name[i];
      if (a !== b) break;
      i++;
    }
    out = out.slice(0, i);
  }
  return out;
}

/**
 * The folder path: breadcrumbs, or (click the empty space, or ⌘L) a text field with
 * Tab completion from the server, like a shell.
 */
export default function RemotePathBar({
  dir,
  entries,
  listDir,
  onNavigate,
  focusKey,
}: {
  dir: string | null;
  /** The folder on screen, already listed: reused for completion. */
  entries: SftpEntry[];
  listDir: (dir: string) => Promise<SftpEntry[]>;
  /** Goes to a folder; `select` is the name of a file in it to highlight. */
  onNavigate: (path: string, select?: string) => void;
  /** Bumped to start editing (⌘L). */
  focusKey: number;
}) {
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState(dir ?? "");
  const [completion, setCompletion] = useState<{ dir: string; entries: SftpEntry[] } | null>(null);
  const [active, setActive] = useState(-1);
  const [completing, setCompleting] = useState(false);
  const cache = useRef(new Map<string, Cached>());
  const token = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) setInput(dir ?? "");
  }, [dir, editing]);

  // The folder on screen is always a fresh listing.
  useEffect(() => {
    if (dir) cache.current.set(withSlash(dir), { at: Date.now(), entries: Promise.resolve(entries), resolved: entries });
  }, [dir, entries]);

  // ⌘L: start over from the folder on screen, all of it selected.
  useEffect(() => {
    if (focusKey === 0 || !dir) return;
    token.current++;
    setCompletion(null);
    setInput(dir);
    setEditing(true);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.select();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);

  useEffect(() => {
    if (editing) return;
    setCompletion(null);
    setCompleting(false);
  }, [editing]);

  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

  /** Cached, de-duplicated listing; errors (missing, no access) give an empty list. */
  const listing = (path: string): Promise<SftpEntry[]> => {
    const hit = cache.current.get(path);
    if (hit && Date.now() - hit.at < LISTING_TTL) return hit.entries;
    const c: Cached = { at: Date.now(), entries: Promise.resolve([]) };
    c.entries = listDir(path)
      .catch(() => [] as SftpEntry[])
      .then((e) => (c.resolved = e));
    cache.current.set(path, c);
    return c.entries;
  };

  const pick = (folder: string, e: SftpEntry) => {
    setInput(folder + e.name + (e.isDir ? "/" : ""));
    // Warm up the next level so the following Tab is instant.
    if (e.isDir) void listing(folder + e.name + "/");
  };

  const cycle = (step: number) => {
    if (!completion) return;
    const n = completion.entries.length;
    const next = active < 0 ? (step > 0 ? 0 : n - 1) : (active + step + n) % n;
    setActive(next);
    pick(completion.dir, completion.entries[next]);
  };

  const complete = async () => {
    if (!dir) return;
    const t = ++token.current;
    const { dir: folder, prefix } = splitForCompletion(input, dir);
    const pending = listing(folder);
    if (!cache.current.get(folder)?.resolved) setCompleting(true);
    const all = await pending;
    if (t !== token.current) return;
    setCompleting(false);
    const visible = all.filter((e) => prefix.startsWith(".") || !e.name.startsWith("."));
    // Smart case: exact-case matches win, otherwise ignore case.
    let ignoreCase = false;
    let matches = visible.filter((e) => e.name.startsWith(prefix));
    if (matches.length === 0) {
      ignoreCase = true;
      matches = visible.filter((e) => e.name.toLowerCase().startsWith(prefix.toLowerCase()));
    }
    if (matches.length === 0) return;
    if (matches.length === 1) return pick(folder, matches[0]);
    const common = commonPrefix(matches.map((e) => e.name), ignoreCase);
    if (common.length > prefix.length || (ignoreCase && common !== prefix)) return setInput(folder + common);
    setCompletion({ dir: folder, entries: matches });
    setActive(-1);
  };

  const submit = () => {
    if (!dir) return;
    const text = input.trim();
    setEditing(false);
    if (!text) return;
    const { dir: folder, prefix } = splitForCompletion(text, dir);
    // A file opens its folder with the file selected (only checked against listings already
    // fetched while typing, so Enter never waits on the network).
    const known = prefix ? cache.current.get(folder)?.resolved : undefined;
    const file = known?.find((e) => e.name === prefix && !e.isDir);
    if (file) onNavigate(folder.replace(/(.)\/$/, "$1"), file.name);
    else onNavigate(text.startsWith("/") || text.startsWith("~") ? text : withSlash(dir) + text);
  };

  if (editing && dir) {
    return (
      <form
        className="path-edit"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input
          ref={field}
          autoFocus
          value={input}
          aria-label="Folder path"
          spellCheck={false}
          autoComplete="off"
          onFocus={(e) => e.target.select()}
          onBlur={() => setEditing(false)}
          onChange={(e) => {
            token.current++;
            setCompletion(null);
            setCompleting(false);
            setInput(e.target.value);
            // Prefetch the folder being typed into (de-duplicated by the cache).
            void listing(splitForCompletion(e.target.value, dir).dir);
          }}
          onKeyDown={(e) => {
            if (e.key === "Tab") {
              e.preventDefault();
              if (completion) cycle(e.shiftKey ? -1 : 1);
              else void complete();
            } else if (completion && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              cycle(e.key === "ArrowDown" ? 1 : -1);
            } else if (e.key === "Escape") {
              e.stopPropagation();
              if (completion) return setCompletion(null);
              setInput(dir);
              setEditing(false);
            } else if (e.key === "Enter") {
              setCompletion(null);
            }
          }}
        />
        {completing ? <span className="spinner path-spin" /> : <kbd className="path-hint">Tab</kbd>}
        {completion && (
          <div ref={listRef} className="path-suggest" role="listbox">
            {completion.entries.map((e, i) => (
              <div
                key={e.name}
                role="option"
                aria-selected={i === active}
                className={i === active ? "on" : ""}
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={() => {
                  pick(completion.dir, e);
                  setCompletion(null);
                  field.current?.focus();
                }}
              >
                {e.isDir ? <Folder size={13} /> : <FileIcon size={13} />}
                <span>{e.name}</span>
              </div>
            ))}
          </div>
        )}
      </form>
    );
  }

  return (
    <nav
      className="crumbs"
      aria-label="Folder"
      title="Click the empty space (or press ⌘L) to type a path"
      onClick={(e) => e.target === e.currentTarget && dir && setEditing(true)}
    >
      {dir &&
        crumbs(dir).map((c, i, all) => (
          <span key={c.path} className="crumb">
            {i > 1 && <span className="crumb-sep">/</span>}
            <button className={i === all.length - 1 ? "here" : ""} onClick={() => onNavigate(c.path)}>
              {c.name}
            </button>
          </span>
        ))}
      <span className="crumbs-fill" onClick={() => dir && setEditing(true)} />
    </nav>
  );
}
