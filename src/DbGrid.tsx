import { useEffect, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { DbCell } from "./dbApi";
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
};

const text = (c: DbCell) => (c === null ? "NULL" : typeof c === "string" ? c : "cut" in c ? c.cut : `0x${c.bin}${c.len > 32 ? "…" : ""}`);

/** Rows of a table or a query. Clicking a cell shows all of it. */
export default function DbGrid({ columns, rows, types, hidden, sort, onSort }: Props) {
  const [open, setOpen] = useState<{ column: string; cell: DbCell } | null>(null);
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
                  return (
                    <td key={i} className={c === null ? "null" : typeof c === "object" && "bin" in c ? "bin" : ""} onClick={() => setOpen({ column: name, cell: c })}>
                      <bdi>{text(c).slice(0, 200)}</bdi>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open && <CellDialog {...open} onClose={() => setOpen(null)} />}
    </>
  );
}

function CellDialog({ column, cell, onClose }: { column: string; cell: DbCell; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  const value = text(cell);
  let pretty = value;
  if (typeof cell === "string" && /^\s*[[{]/.test(cell)) {
    try {
      // big numbers would come back rounded, so those stay as they are
      if (!/\d{16,}/.test(cell)) pretty = JSON.stringify(JSON.parse(cell), null, 2);
    } catch {}
  }
  const note = cell && typeof cell === "object" ? ("cut" in cell ? "Only the first 2,000 characters are shown." : `${formatBytes(cell.len)} of binary data.`) : null;
  const copy = async () => {
    await writeText(value).catch(() => navigator.clipboard?.writeText(value));
    setCopied(true);
  };
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog db-cell" role="dialog" aria-modal="true" aria-label={column}>
        <DialogClose onClose={onClose} />
        <h2>{column}</h2>
        <pre dir="auto" className={cell === null ? "null" : ""}>{pretty === "" ? "(empty text)" : pretty}</pre>
        {note && <p className="muted">{note}</p>}
        <div className="dialog-actions">
          <button className="btn" onClick={copy} disabled={cell === null} autoFocus>
            {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
    </div>
  );
}
