import { useEffect, useState } from "react";
import { errorText } from "./api";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { DbCell } from "./dbApi";
import DbCellEditor, { editorFor } from "./DbCellEditor";
import DialogClose from "./DialogClose";
import { ArrowUp, Check, Copy } from "./icons";
import { formatBytes } from "./remoteApi";

type Props = {
  columns: string[];
  rows: DbCell[][];
  /** Column types, shown on hover. */
  types?: string[];
  hidden?: Set<string>;
  sort?: { column: string; desc: boolean } | null;
  onSort?: (column: string) => void;
  edit?: GridEdit;
};

/** Lets cells be changed. Without `on`, they open to read, with `why`. */
export type GridEdit = {
  on: boolean;
  why: string | null;
  /** Why this column can't be changed, or null when it can. */
  fixed: (i: number) => string | null;
  nullable: (i: number) => boolean;
  load: (row: number, i: number) => Promise<string | null>;
  save: (row: number, i: number, value: string | null, old: string | null) => Promise<void>;
};

const text = (c: DbCell) => (c === null ? "NULL" : typeof c === "string" ? c : "cut" in c ? c.cut : `0x${c.bin}${c.len > 32 ? "…" : ""}`);

/** Rows of a table or a query. Clicking a cell changes it, or shows all of it. */
export default function DbGrid({ columns, rows, types, hidden, sort, onSort, edit }: Props) {
  const [open, setOpen] = useState<{ row: number; i: number; edit: boolean } | null>(null);
  const [at, setAt] = useState<{ row: number; i: number } | null>(null);
  const [saved, setSaved] = useState<{ row: number; i: number } | null>(null);

  // read-only again: nothing can be saved
  useEffect(() => {
    if (!edit?.on) setAt(null);
  }, [edit?.on]);

  const click = (row: number, i: number) => {
    // an open editor stays until it's saved or cancelled, so nothing typed is lost
    if (at) return document.querySelector<HTMLElement>(".db-edit input, .db-edit select")?.focus();
    const can = edit?.on && !edit.fixed(i);
    if (can && editorFor(types?.[i] ?? "", rows[row][i]) !== "text") setAt({ row, i });
    else setOpen({ row, i, edit: !!can });
  };
  const save = async (row: number, i: number, value: string | null, old: string | null) => {
    await edit!.save(row, i, value, old);
    setSaved({ row, i });
    setTimeout(() => setSaved(null), 1200);
  };
  const shown = columns.map((name, i) => ({ name, i })).filter((c) => !hidden?.has(c.name));
  return (
    <>
      <div className="db-scroll">
        <table className="db-grid">
          <thead>
            <tr>
              {shown.map(({ name, i }) => {
                const on = sort?.column === name;
                return (
                  <th key={i} title={types?.[i]} aria-sort={on ? (sort.desc ? "descending" : "ascending") : undefined}>
                    {onSort ? (
                      <button onClick={() => onSort(name)}>
                        {name}
                        {on && <span className={sort.desc ? "desc" : ""}><ArrowUp size={12} /></span>}
                      </button>
                    ) : (
                      name
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, n) => (
              <tr key={n}>
                {shown.map(({ name, i }) => {
                  const c = r[i];
                  if (at?.row === n && at.i === i)
                    return (
                      <td key={i} className="editing">
                        <DbCellEditor
                          column={name}
                          type={types?.[i] ?? ""}
                          value={c as string | null}
                          nullable={edit!.nullable(i)}
                          onSave={async (v) => {
                            await save(n, i, v, c as string | null);
                            setAt(null);
                          }}
                          onClose={() => setAt(null)}
                        />
                      </td>
                    );
                  const can = edit?.on && !edit.fixed(i);
                  return (
                    <td key={i} className={`${c === null ? "null" : typeof c === "object" && "bin" in c ? "bin" : ""} ${can ? "can" : ""} ${saved?.row === n && saved.i === i ? "just-saved" : ""}`} onClick={() => click(n, i)}>
                      <bdi>{text(c).slice(0, 200)}</bdi>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open && rows[open.row] && (
        <CellDialog
          column={columns[open.i]}
          cell={rows[open.row][open.i]}
          note={edit ? (edit.on ? edit.fixed(open.i) : edit.why) : null}
          edit={open.edit ? { nullable: edit!.nullable(open.i), load: () => edit!.load(open.row, open.i), save: (v, old) => save(open.row, open.i, v, old) } : null}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

type DialogEdit = { nullable: boolean; load: () => Promise<string | null>; save: (value: string | null, old: string | null) => Promise<void> };

/** A whole value: to read, or for long text to edit. */
function CellDialog({ column, cell, note, edit, onClose }: { column: string; cell: DbCell; note: string | null; edit: DialogEdit | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const [old, setOld] = useState<string | null | undefined>(undefined);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = old !== undefined && draft !== old;

  useEffect(() => {
    let live = true;
    // all of it, not the part the grid shows
    edit?.load().then(
      (v) => {
        if (!live) return;
        setOld(v);
        setDraft(v);
      },
      (e) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && !busy && !dirty && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose, busy, dirty]);

  const value = text(cell);
  let pretty = value;
  if (typeof cell === "string" && /^\s*[[{]/.test(cell)) {
    try {
      // big numbers would come back rounded, so those stay as they are
      if (!/\d{16,}/.test(cell)) pretty = JSON.stringify(JSON.parse(cell), null, 2);
    } catch {}
  }
  const about = cell && typeof cell === "object" ? ("cut" in cell ? "Only the first 2,000 characters are shown." : `${formatBytes(cell.len)} of binary data.`) : null;
  const copy = async () => {
    const v = edit ? (draft ?? "") : value;
    await writeText(v).catch(() => navigator.clipboard?.writeText(v));
    setCopied(true);
  };
  const save = async () => {
    if (!edit || !dirty || busy) return;
    setBusy(true);
    setError(null);
    try {
      await edit.save(draft, old!);
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !dirty && !busy && onClose()}>
      <div className="dialog db-cell" role="dialog" aria-modal="true" aria-label={column}>
        <DialogClose onClose={onClose} disabled={busy} />
        <h2>{column}</h2>
        {!edit ? (
          <pre dir="auto" className={cell === null ? "null" : ""}>{pretty === "" ? "(empty text)" : pretty}</pre>
        ) : old === undefined ? (
          !error && <div className="db-wait"><span className="spinner" /></div>
        ) : (
          <textarea
            dir="auto"
            value={draft ?? ""}
            placeholder={draft === null ? "NULL" : "(empty text)"}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && save()}
            aria-label={column}
            spellCheck={false}
            autoFocus
          />
        )}
        {error && <div className="banner error">{error}</div>}
        {!edit && (about || note) && <p className="muted">{[about, note].filter(Boolean).join(" ")}</p>}
        <div className="dialog-actions">
          {edit?.nullable && old !== undefined && <button className="btn" disabled={draft === null || busy} onClick={() => setDraft(null)}>Set to NULL</button>}
          <button className="btn" onClick={copy} disabled={edit ? draft === null : cell === null} autoFocus={!edit}>
            {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
          </button>
          {edit && <button className="btn primary" disabled={!dirty || busy} onClick={save}>{busy && <span className="spinner light" />} Save</button>}
        </div>
      </div>
    </div>
  );
}
