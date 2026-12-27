import { invoke } from "@tauri-apps/api/core";

export type DbLogin =
  | { kind: "auto" }
  | { kind: "env" }
  /** `password` null: the saved one, or none (root on the server is root in the database). */
  | { kind: "root"; password: string | null }
  | { kind: "custom"; user: string; password: string; host: string; port: number | null; database: string };

export type DbInfo = {
  user: string;
  kind: "env" | "root" | "custom";
  database: string | null;
  databases: string[];
  version: string;
  /** Changes are allowed. Production-looking servers start without. */
  writes: boolean;
};

export type DbTable = { name: string; view: boolean; rows: number; bytes: number };
export type DbColumn = { name: string; type: string; null: boolean; default: string | null; key: string; extra: string };
export type DbStructure = {
  columns: DbColumn[];
  indexes: { name: string; unique: boolean; columns: string[] }[];
  foreignKeys: { name: string; columns: string[]; table: string; references: string[] }[];
};
/** NULL, text, text that was cut, or bytes as hex. */
export type DbCell = null | string | { cut: string } | { bin: string; len: number };
/** One value in a table: its column, and its row's primary key. */
export type DbSpot = { database: string; table: string; column: string; key: [string, DbCell][] };
export type DbFilter = { column: string; op: "=" | "!=" | ">" | "<" | ">=" | "<=" | "contains" | "starts" | "null" | "notnull"; value: string };
export type DbBrowse = { database: string; table: string; page: number; sort: string | null; desc: boolean; search: string; filters: DbFilter[] };
export type DbPage = { columns: DbColumn[]; rows: DbCell[][]; more: boolean; ms: number };
export type DbRan = { sql: string; columns: string[]; rows: DbCell[][]; more: boolean; affected: number | null; ms: number; error: string | null };
export type DbRun = { confirm: { sql: string; why: string }[]; results: DbRan[]; stopped: boolean };
export type DbImport = { database: string; file: string; replace: boolean; backupDir: string | null };
export type DbTransfer = {
  serverId: string;
  project: string;
  kind: "export" | "import";
  phase: "exporting" | "backup" | "uploading" | "importing";
  transferred: number;
  total: number;
  file: string | null;
  done: boolean;
  stopped: boolean;
  error: string | null;
};

/** The reason in `DB_LOGIN|<why>`: the database isn't open, or its login failed. */
export const loginAsked = (e: string) => (e.startsWith("DB_LOGIN|") ? e.slice(9) : null);

/** The commands for one project's view of a server. */
export const dbApi = (path: string, id: string) => ({
  open: (login: DbLogin) => invoke<DbInfo>("db_open", { path, id, login }),
  setWrites: (on: boolean) => invoke<void>("db_set_writes", { path, id, on }),
  tables: (database: string) => invoke<DbTable[]>("db_tables", { path, id, database }),
  structure: (database: string, table: string) => invoke<DbStructure>("db_structure", { path, id, database, table }),
  browse: (browse: DbBrowse) => invoke<DbPage>("db_browse", { path, id, browse }),
  /** A value in full, to edit it. */
  value: (spot: DbSpot) => invoke<string | null>("db_value", { path, id, spot }),
  /** Changes one value if it's still `old`; gives back its row as it is now. */
  edit: (spot: DbSpot, value: string | null, old: string | null) => invoke<DbCell[]>("db_edit", { path, id, spot, value, old }),
  /** Unless `confirmed`, gives back what needs confirming instead of running it. */
  run: (database: string, sql: string, confirmed: boolean) => invoke<DbRun>("db_run", { path, id, database, sql, confirmed }),
  stop: () => invoke<void>("db_stop", { path, id }),
  history: () => invoke<string[]>("db_history", { path, id }),
  export: (database: string, tables: string[], file: string) => invoke<void>("db_export", { path, id, database, tables, file }),
  import: (i: DbImport) => invoke<void>("db_import", { path, id, import: i }),
  stopTransfer: () => invoke<void>("db_transfer_stop", { path, id }),
});
export type DbApi = ReturnType<typeof dbApi>;

/** 8.2k, 61k, 1.3M. */
export const short = (n: number) =>
  n < 1000 ? String(n) : n < 1e6 ? `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, "")}k` : `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, "")}M`;
