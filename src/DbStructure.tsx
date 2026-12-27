import { useEffect, useState } from "react";
import { errorText } from "./api";
import { DbApi, DbStructure as Structure } from "./dbApi";

const KEYS: Record<string, string> = { PRI: "Primary", UNI: "Unique", MUL: "Index" };

/** A table's columns, indexes and foreign keys. Mounted afresh for each table. */
export default function DbStructure({ api, database, table, fresh, onError }: { api: DbApi; database: string; table: string; fresh: number; onError: (e: string) => boolean }) {
  const [s, setS] = useState<Structure | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setError(null);
    api
      .structure(database, table)
      .then((x) => live && setS(x))
      .catch((e) => live && !onError(errorText(e)) && setError(errorText(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh]);
  if (error) return <div className="banner error db-banner">{error}</div>;
  if (!s) return <div className="db-wait"><span className="spinner" /></div>;
  return (
    <div className="db-scroll db-structure">
      <table className="db-grid">
        <thead>
          <tr><th>Column</th><th>Type</th><th>NULL</th><th>Default</th><th>Key</th><th>Extra</th></tr>
        </thead>
        <tbody>
          {s.columns.map((c) => (
            <tr key={c.name}>
              <td><strong>{c.name}</strong></td>
              <td>{c.type}</td>
              <td>{c.null ? "Yes" : "No"}</td>
              <td className={c.default === null ? "null" : ""}>{c.default ?? "none"}</td>
              <td>{KEYS[c.key] ?? c.key}</td>
              <td>{c.extra}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {s.indexes.length > 0 && (
        <>
          <h3>Indexes</h3>
          <table className="db-grid">
            <thead><tr><th>Name</th><th>Columns</th><th>Unique</th></tr></thead>
            <tbody>
              {s.indexes.map((x) => (
                <tr key={x.name}><td>{x.name}</td><td>{x.columns.join(", ")}</td><td>{x.unique ? "Yes" : "No"}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {s.foreignKeys.length > 0 && (
        <>
          <h3>Foreign keys</h3>
          <table className="db-grid">
            <thead><tr><th>Name</th><th>Columns</th><th>References</th></tr></thead>
            <tbody>
              {s.foreignKeys.map((x) => (
                <tr key={x.name}><td>{x.name}</td><td>{x.columns.join(", ")}</td><td>{x.table} ({x.references.join(", ")})</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}
