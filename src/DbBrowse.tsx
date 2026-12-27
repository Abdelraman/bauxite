import { useEffect, useRef, useState } from "react";
import { errorText } from "./api";
import { DbApi, DbCell, DbFilter, DbPage, DbTable } from "./dbApi";
import DbGrid, { GridEdit } from "./DbGrid";
import { ChevronLeft, ChevronRight, Close, Plus, Search } from "./icons";

const OPS: [DbFilter["op"], string][] = [
  ["=", "is"], ["!=", "is not"], ["contains", "contains"], ["starts", "starts with"],
  [">", "more than"], ["<", "less than"], [">=", "at least"], ["<=", "at most"], ["null", "is NULL"], ["notnull", "is not NULL"],
];
const bare = (op: DbFilter["op"]) => op === "null" || op === "notnull";

type Props = { api: DbApi; database: string; table: DbTable; fresh: number; writes: boolean; onError: (e: string) => boolean };

/** A table's rows: pages, sorting, filters and search. Mounted afresh for each table. */
export default function DbBrowse({ api, database, table, fresh, writes, onError }: Props) {
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<{ column: string; desc: boolean } | null>(null);
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<DbFilter[]>([]);
  const [draft, setDraft] = useState<DbFilter | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [picking, setPicking] = useState(false);
  const [data, setData] = useState<DbPage | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const picker = useRef<HTMLDivElement>(null);

  // Searching reads the whole table, so it waits for a pause in typing.
  useEffect(() => {
    if (typed === search) return;
    const t = setTimeout(() => {
      setPage(0);
      setSearch(typed);
    }, 450);
    return () => clearTimeout(t);
  }, [typed, search]);

  useEffect(() => {
    const n = ++seq.current;
    setBusy(true);
    setError(null);
    api
      .browse({ database, table: table.name, page, sort: sort?.column ?? null, desc: sort?.desc ?? false, search, filters })
      .then((d) => n === seq.current && setData(d))
      .catch((e) => {
        if (n !== seq.current) return;
        const msg = errorText(e);
        if (!onError(msg)) setError(msg);
      })
      .finally(() => n === seq.current && setBusy(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, sort, search, filters, fresh]);

  useEffect(() => {
    if (!picking) return;
    const away = (e: MouseEvent) => !picker.current?.contains(e.target as Node) && setPicking(false);
    window.addEventListener("mousedown", away);
    return () => window.removeEventListener("mousedown", away);
  }, [picking]);

  const cols = data?.columns ?? [];
  const change = (f: DbFilter[]) => {
    setPage(0);
    setFilters(f);
  };
  const addDraft = () => {
    if (!draft) return;
    change([...filters, draft]);
    setDraft(null);
  };
  const keyed = cols.some((c) => c.key === "PRI");
  const spot = (row: number, i: number) => ({
    database,
    table: table.name,
    column: cols[i].name,
    key: cols.flatMap((c, n): [string, DbCell][] => (c.key === "PRI" ? [[c.name, data!.rows[row][n]]] : [])),
  });
  const edit: GridEdit = {
    on: writes && keyed && !busy,
    why: !keyed ? (table.view ? "A view's values can't be changed here." : "This table has no primary key, so its values can only be changed from SQL.") : writes ? null : "Read-only. Choose Allow changes to edit it.",
    fixed: (i) => {
      const c = cols[i];
      if (c.key === "PRI") return "The primary key can only be changed from SQL.";
      if (/VIRTUAL|STORED|PERSISTENT/.test(c.extra)) return "The database computes this value.";
      return /blob|binary|bit|geometry|point|polygon|linestring|multi/.test(c.type) ? "Binary values can't be changed here." : null;
    },
    nullable: (i) => cols[i].null,
    load: (row, i) => api.value(spot(row, i)),
    save: async (row, i, value, old) => {
      const n = seq.current;
      const now = await api.edit(spot(row, i), value, old);
      // unless other rows were read meanwhile
      if (n === seq.current) setData((d) => d && { ...d, rows: d.rows.map((r, x) => (x === row ? now : r)) });
    },
  };
  const narrowed = !!search || filters.length > 0;

  return (
    <div className="db-view">
      <div className="db-tools">
        <label className="db-find">
          <Search size={14} />
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setPage(0);
                setSearch(typed);
              } else if (e.key === "Escape" && typed) {
                e.stopPropagation();
                setTyped("");
              }
            }}
            placeholder={`Search in ${table.name}`}
            aria-label={`Search in ${table.name}`}
            spellCheck={false}
          />
        </label>
        <button className="btn small" disabled={!cols.length} onClick={() => setDraft((d) => (d ? null : { column: cols[0].name, op: "=", value: "" }))}>
          <Plus size={13} /> Filter
        </button>
        <div className="db-pick" ref={picker}>
          <button className="btn small" disabled={!cols.length} aria-expanded={picking} onClick={() => setPicking((p) => !p)}>
            Columns{hidden.size > 0 && ` (${cols.length - hidden.size} of ${cols.length})`}
          </button>
          {picking && (
            <div className="db-menu">
              {cols.map((c) => (
                <label key={c.name}>
                  <input
                    type="checkbox"
                    checked={!hidden.has(c.name)}
                    onChange={() =>
                      setHidden((h) => {
                        const n = new Set(h);
                        if (!n.delete(c.name)) n.add(c.name);
                        return n;
                      })
                    }
                  />
                  {c.name}
                </label>
              ))}
            </div>
          )}
        </div>
      </div>
      {draft && (
        <form
          className="db-filter"
          onSubmit={(e) => {
            e.preventDefault();
            addDraft();
          }}
        >
          <select value={draft.column} onChange={(e) => setDraft({ ...draft, column: e.target.value })} aria-label="Column">
            {cols.map((c) => (
              <option key={c.name}>{c.name}</option>
            ))}
          </select>
          <select value={draft.op} onChange={(e) => setDraft({ ...draft, op: e.target.value as DbFilter["op"] })} aria-label="Condition">
            {OPS.map(([op, label]) => (
              <option key={op} value={op}>{label}</option>
            ))}
          </select>
          {!bare(draft.op) && <input value={draft.value} onChange={(e) => setDraft({ ...draft, value: e.target.value })} aria-label="Value" autoFocus spellCheck={false} />}
          <button className="btn small primary">Add filter</button>
        </form>
      )}
      {filters.length > 0 && (
        <div className="db-chips">
          {filters.map((f, i) => (
            <button key={i} title="Remove this filter" onClick={() => change(filters.filter((_, x) => x !== i))}>
              <bdi>
                {f.column} {OPS.find((o) => o[0] === f.op)?.[1]} {bare(f.op) ? "" : f.value || "(empty)"}
              </bdi>
              <Close size={11} />
            </button>
          ))}
        </div>
      )}
      {error && <div className="banner error db-banner">{error}</div>}
      {data ? (
        <div className={`db-rows ${busy ? "busy" : ""}`}>
          <DbGrid
            key={seq.current}
            edit={edit}
            columns={cols.map((c) => c.name)}
            types={cols.map((c) => c.type)}
            rows={data.rows}
            hidden={hidden}
            sort={sort}
            onSort={(column) => {
              setPage(0);
              setSort((s) => (s?.column !== column ? { column, desc: false } : s.desc ? null : { column, desc: true }));
            }}
          />
          {data.rows.length === 0 && <p className="db-none">{narrowed ? "No rows match." : "This table is empty."}</p>}
        </div>
      ) : (
        !error && <div className="db-wait"><span className="spinner" /></div>
      )}
      <div className="db-foot">
        <span>{table.view ? "View" : narrowed ? "Filtered" : `About ${table.rows.toLocaleString("en")} rows`}</span>
        <span className="spacer" />
        <button className="btn small icon" aria-label="Previous page" disabled={page === 0 || busy} onClick={() => setPage(page - 1)}>
          <ChevronLeft size={14} />
        </button>
        <span>Page {page + 1}</span>
        <button className="btn small icon" aria-label="Next page" disabled={!data?.more || busy} onClick={() => setPage(page + 1)}>
          <ChevronRight size={14} />
        </button>
      </div>
    </div>
  );
}
