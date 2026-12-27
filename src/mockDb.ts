// Browser-only preview of the Database tab. ?db=login (the .env login fails), empty (no tables), slow
import type { DbCell } from "./dbApi";

const mode = new URLSearchParams(location.search).get("db");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const writes: Record<string, boolean> = {};
let user = "";
let stop = false;
const past = ["SELECT COUNT(*) FROM orders WHERE status = 'pending'", "SHOW TABLES"];

const col = (name: string, type: string, extra: object = {}) => ({ name, type, null: false, default: null, key: "", extra: "", ...extra });
const cols = [
  col("id", "bigint unsigned", { key: "PRI", extra: "auto_increment" }), col("customer", "varchar(255)"), col("status", "enum('pending','paid','refunded')", { default: "pending", key: "MUL" }),
  col("total", "decimal(10,2)", { default: "0.00" }), col("coupon", "varchar(64)", { null: true }), col("meta", "json", { null: true }), col("token", "binary(16)"), col("created_at", "timestamp", { null: true, key: "MUL" }),
];
const names = ["Mona Adel", "Karim Samy", "سارة محمود", "Omar Nabil", "Laila Hassan", "يوسف علي", "Nour Tarek"];
const rows: DbCell[][] = Array.from({ length: 250 }, (_, i) => [
  String(24118 - i), names[i % 7], ["paid", "pending", "paid", "refunded"][i % 4], (420 + ((i * 137.5) % 900)).toFixed(2), i % 3 ? null : "SAVE10",
  i % 5 ? `{"items": ${(i % 4) + 1}, "note": "Leave at the door"}` : { cut: "x".repeat(2000) }, { bin: "9f3c00a1", len: 16 }, `2026-12-${27 - (i % 20)} 22:${10 + (i % 50)}:08`,
]);
const tables = [["customers", 8210], ["failed_jobs", 14], ["migrations", 96], ["order_items", 61400], ["orders", 24118], ["paid_orders", 0], ["payments", 23011], ["products", 412], ["sessions", 1904], ["users", 37]].map(([name, n]) => ({ name, view: name === "paid_orders", rows: n, bytes: Number(n) * 2300 }));

export async function dbMock(cmd: string, args: any, emit: (e: string, p: unknown) => Promise<void>, server: any): Promise<any> {
  await sleep(mode === "slow" ? 2500 : 250);
  const risky = server?.color === "red";
  const key = args.id;
  writes[key] ??= !risky;
  switch (cmd) {
    case "db_open": {
      const l = args.login;
      if (!args.path && l.kind === "auto") throw "DB_LOGIN|";
      if (mode === "login" && l.kind !== "root" && l.kind !== "custom") throw "DB_LOGIN|The login in .env didn't work: Access denied for user 'shop'@'localhost' (using password: YES)";
      if (l.kind === "root" && l.password === "no") throw "DB_LOGIN|Access denied for user 'root'@'localhost' (using password: YES)";
      user = l.kind === "root" ? "root" : (l.user ?? "shop_user");
      const root = user === "root";
      return { user, kind: root ? "root" : l.kind === "custom" ? "custom" : "env", database: root ? null : "shop_production", databases: root ? ["blog", "mysql", "shop_production"] : ["shop_production"], version: "10.11.19-MariaDB", writes: writes[key] };
    }
    case "db_set_writes": writes[key] = args.on; return null;
    case "db_tables": tables[4].rows = Number(tables[4].rows) + 1000; return mode === "empty" ? [] : tables;
    case "db_structure": return { columns: cols, indexes: [{ name: "PRIMARY", unique: true, columns: ["id"] }, { name: "orders_status_created_at_index", unique: false, columns: ["status", "created_at"] }], foreignKeys: [{ name: "orders_customer_id_foreign", columns: ["customer_id"], table: "customers", references: ["id"] }] };
    case "db_browse": {
      const b = args.browse;
      let r = rows.filter((x) => JSON.stringify(x).toLowerCase().includes(b.search.toLowerCase()));
      for (const f of b.filters) r = r.filter((x) => { const v = x[cols.findIndex((c) => c.name === f.column)]; return f.op === "null" ? v === null : f.op === "=" ? v === f.value : true; });
      if (b.sort) { const i = cols.findIndex((c) => c.name === b.sort); r = [...r].sort((x, y) => String(x[i]).localeCompare(String(y[i])) * (b.desc ? -1 : 1)); }
      return { columns: cols, rows: r.slice(b.page * 100, b.page * 100 + 100), more: r.length > b.page * 100 + 100, ms: 12 };
    }
    case "db_value": { const r = rows.find((x) => x[0] === args.spot.key[0][1])!; const v = r[cols.findIndex((c) => c.name === args.spot.column)]; return v && typeof v === "object" && "cut" in v ? v.cut + "…the rest" : v; }
    case "db_edit": {
      const r = rows.find((x) => x[0] === args.spot.key[0][1])!;
      if (args.value === "bad") throw "Data too long for column 'customer' at row 1";
      r[cols.findIndex((c) => c.name === args.spot.column)] = args.value;
      return [...r];
    }
    case "db_run": {
      const s: string = args.sql.trim();
      if (!/^(select|show)/i.test(s)) {
        if (!writes[key]) throw `Not run: this database is read-only. Allow changes to run: ${s.slice(0, 120)}`;
        if (!args.confirmed && /^(drop|delete|update|truncate|alter)/i.test(s) && !/where/i.test(s)) return { confirm: [{ sql: s, why: "DELETE without WHERE: deletes every row" }], results: [], stopped: false };
        return { confirm: [], stopped: false, results: [{ sql: s, columns: [], rows: [], more: false, affected: 24118, ms: 340, error: null }] };
      }
      past.push(s);
      stop = false;
      if (/sleep/i.test(s)) for (let i = 0; i < 100 && !stop; i++) await sleep(100);
      if (stop) return { confirm: [], stopped: true, results: [{ sql: s, columns: [], rows: [], more: false, affected: null, ms: 900, error: "Query execution was interrupted" }] };
      if (/nope/.test(s)) return { confirm: [], stopped: false, results: [{ sql: s, columns: [], rows: [], more: false, affected: null, ms: 2, error: "Unknown column 'nope' in 'SELECT'" }] };
      return { confirm: [], stopped: false, results: s.split(";").filter((x) => x.trim()).map((x) => ({ sql: x.trim(), columns: cols.map((c) => c.name), rows: rows.slice(0, 60), more: false, affected: null, ms: 12, error: null })) };
    }
    case "db_stop": case "db_transfer_stop": stop = true; return null;
    case "db_history": return past;
    case "db_export": case "db_import": {
      stop = false;
      const kind = cmd.slice(3);
      const p = { serverId: args.id, project: server?.project ?? "", kind, phase: "exporting", transferred: 0, total: 0, file: null as string | null, done: false, stopped: false, error: null as string | null };
      const phases = kind === "export" ? [["exporting", 0]] : [...(args.import.backupDir ? [["backup", 0]] : []), ["uploading", 48e6], ["importing", 48e6]];
      (async () => {
        for (const [phase, total] of phases as [string, number][])
          for (let i = 0; i <= 14 && !stop; i++) {
            await emit("db-transfer", { ...p, phase, total, transferred: (48e6 / 14) * i });
            p.phase = phase;
            if (phase === "backup") p.file = "/Users/you/Downloads/shop_production-before-import.sql.gz";
            await sleep(120);
          }
        if (kind === "export") p.file = args.file;
        await emit("db-transfer", { ...p, done: true, stopped: stop });
      })();
      return null;
    }
  }
}
