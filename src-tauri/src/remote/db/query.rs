//! What the Database tab reads and runs.

use super::super::config::RemoteServer;
use super::super::conn::{Conn as Ssh, Remotes};
use super::guard;
use super::session::Session;
use mysql_async::consts::ColumnType;
use mysql_async::prelude::*;
use mysql_async::{Conn, Error, Params, Row, Value};
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;

pub const PAGE: usize = 100;
/// Most rows the SQL tab shows for one statement.
pub const MAX_ROWS: usize = 1000;
/// Longest text shown in a cell, in characters.
const MAX_CELL: usize = 2000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Cell {
    Null,
    Text(String),
    /// Text cut to [`MAX_CELL`].
    Cut { cut: String },
    /// Bytes that aren't text, as hex; `len` is how many there are.
    Bin { bin: String, len: usize },
}

fn cell(v: Value) -> Cell {
    cell_as(v, false, None)
}

/// `date`: the column has no time. `digits`: its fractions of a second, when known. The
/// two ways the driver reads rows then give the same text.
fn cell_as(v: Value, date: bool, digits: Option<usize>) -> Cell {
    let pad = |us: u32| match digits {
        Some(n @ 1..=6) => format!(".{}", &format!("{us:06}")[..n]),
        _ if us > 0 => format!(".{us:06}"),
        _ => String::new(),
    };
    match v {
        Value::NULL => Cell::Null,
        Value::Bytes(b) => match String::from_utf8(b) {
            Ok(t) if !t.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) => match t.char_indices().nth(MAX_CELL) {
                Some((i, _)) => Cell::Cut { cut: t[..i].into() },
                None => Cell::Text(t),
            },
            Ok(t) => bin(t.as_bytes()),
            Err(e) => bin(e.as_bytes()),
        },
        // as text: JavaScript rounds big integers
        Value::Int(n) => Cell::Text(n.to_string()),
        Value::UInt(n) => Cell::Text(n.to_string()),
        Value::Float(n) => Cell::Text(n.to_string()),
        Value::Double(n) => Cell::Text(n.to_string()),
        Value::Date(y, m, d, ..) if date => Cell::Text(format!("{y:04}-{m:02}-{d:02}")),
        Value::Date(y, m, d, h, i, s, us) => Cell::Text(format!("{y:04}-{m:02}-{d:02} {h:02}:{i:02}:{s:02}{}", pad(us))),
        Value::Time(neg, d, h, i, s, us) => Cell::Text(format!("{}{:02}:{i:02}:{s:02}{}", if neg { "-" } else { "" }, d * 24 + h as u32, pad(us))),
    }
}

fn bin(b: &[u8]) -> Cell {
    Cell::Bin { bin: b.iter().take(32).map(|x| format!("{x:02x}")).collect(), len: b.len() }
}

pub(super) fn cells(row: Row) -> Vec<Cell> {
    let kinds: Vec<_> = row.columns_ref().iter().map(|c| (c.column_type() == ColumnType::MYSQL_TYPE_DATE, Some(c.decimals() as usize))).collect();
    row.unwrap_raw().into_iter().zip(kinds).map(|(v, (date, digits))| cell_as(v.unwrap_or(Value::NULL), date, digits)).collect()
}

/// Rows as text, whatever their types (the driver's own conversions panic on surprises).
pub async fn strings(c: &mut Conn, sql: &str, params: impl Into<Params> + Send) -> Result<Vec<Vec<Option<String>>>, Error> {
    let rows: Vec<Row> = match params.into() {
        Params::Empty => c.query(sql).await?,
        p => c.exec(sql, p).await?,
    };
    let text = |v: Option<Value>| match v? {
        Value::NULL => None,
        Value::Bytes(b) => Some(String::from_utf8_lossy(&b).into_owned()),
        v => match cell(v) {
            Cell::Text(t) => Some(t),
            _ => None,
        },
    };
    Ok(rows.into_iter().map(|r| r.unwrap_raw().into_iter().map(text).collect()).collect())
}

/// A name in backticks.
pub fn ident(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Table {
    name: String,
    view: bool,
    /// The database's estimate.
    rows: u64,
    bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct Column {
    pub(super) name: String,
    pub(super) r#type: String,
    pub(super) null: bool,
    pub(super) default: Option<String>,
    /// `PRI`, `UNI`, `MUL` or empty.
    pub(super) key: String,
    pub(super) extra: String,
}

#[derive(Debug, Serialize)]
pub struct Index {
    name: String,
    unique: bool,
    columns: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ForeignKey {
    name: String,
    columns: Vec<String>,
    /// `table` or `database.table`.
    table: String,
    references: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Structure {
    columns: Vec<Column>,
    indexes: Vec<Index>,
    foreign_keys: Vec<ForeignKey>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Filter {
    column: String,
    op: String,
    #[serde(default)]
    value: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Browse {
    pub database: String,
    pub table: String,
    pub page: usize,
    pub sort: Option<String>,
    pub desc: bool,
    pub search: String,
    pub filters: Vec<Filter>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    columns: Vec<Column>,
    rows: Vec<Vec<Cell>>,
    more: bool,
    ms: u64,
}

fn like(v: &str) -> String {
    v.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

pub(super) fn is_binary(c: &Column) -> bool {
    ["blob", "binary", "bit", "geometry", "point", "polygon", "linestring", "multi"].iter().any(|t| c.r#type.contains(t))
}

/// Every column, long values cut on the server: one past the limit, so the cut shows.
pub(super) fn select_list(cols: &[Column]) -> String {
    let one = |c: &Column| {
        let n = ident(&c.name);
        if ["text", "blob", "json"].iter().any(|t| c.r#type.contains(t)) { format!("LEFT({n}, {}) AS {n}", MAX_CELL + 1) } else { n }
    };
    cols.iter().map(one).collect::<Vec<_>>().join(", ")
}

/// The SELECT for a page, and its values. Names are checked against the table's columns.
fn browse_sql(b: &Browse, cols: &[Column]) -> Result<(String, Vec<Value>), String> {
    let known = |n: &str| cols.iter().find(|c| c.name == n).map(|c| ident(&c.name)).ok_or_else(|| format!("There's no column {n}"));
    let mut params: Vec<Value> = vec![];
    let mut wheres = vec![];
    for f in &b.filters {
        let c = known(&f.column)?;
        let (test, value) = match f.op.as_str() {
            "=" | "!=" | ">" | "<" | ">=" | "<=" => (format!("{c} {} ?", f.op), Some(f.value.clone())),
            "contains" => (format!("{c} LIKE ?"), Some(format!("%{}%", like(&f.value)))),
            "starts" => (format!("{c} LIKE ?"), Some(format!("{}%", like(&f.value)))),
            "null" => (format!("{c} IS NULL"), None),
            "notnull" => (format!("{c} IS NOT NULL"), None),
            o => return Err(format!("Unknown filter {o}")),
        };
        wheres.push(test);
        params.extend(value.map(Value::from));
    }
    if !b.search.is_empty() {
        let any: Vec<_> = cols.iter().filter(|c| !is_binary(c)).map(|c| format!("CONVERT({} USING utf8mb4) LIKE ?", ident(&c.name))).collect();
        params.extend(any.iter().map(|_| Value::from(format!("%{}%", like(&b.search)))));
        wheres.push(if any.is_empty() { "FALSE".into() } else { format!("({})", any.join(" OR ")) });
    }
    let list = select_list(cols);
    let dir = if b.desc { " DESC" } else { "" };
    let mut order: Vec<String> = vec![];
    if let Some(s) = &b.sort {
        order.push(format!("{}{dir}", known(s)?));
    }
    // the key settles ties, so pages don't overlap
    order.extend(cols.iter().filter(|c| c.key == "PRI" && Some(&c.name) != b.sort.as_ref()).map(|c| ident(&c.name)));
    let mut sql = format!("SELECT {} FROM {}.{}", list, ident(&b.database), ident(&b.table));
    if !wheres.is_empty() {
        sql += &format!(" WHERE {}", wheres.join(" AND "));
    }
    if !order.is_empty() {
        // `t`.`col`: the cut copies share the columns' names, and sorting should use the real ones
        let t = ident(&b.table);
        sql += &format!(" ORDER BY {}", order.iter().map(|o| format!("{t}.{o}")).collect::<Vec<_>>().join(", "));
    }
    sql += &format!(" LIMIT {} OFFSET {}", PAGE + 1, b.page * PAGE);
    Ok((sql, params))
}

pub(super) async fn columns(c: &mut Conn, db: &str, table: &str) -> Result<Vec<Column>, Error> {
    let rows = strings(
        c,
        "SELECT column_name, column_type, is_nullable, column_default, column_key, extra FROM information_schema.columns \
         WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
        (db, table),
    )
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let mut r = r.into_iter();
            let mut n = || r.next().flatten();
            Column {
                name: n().unwrap_or_default(),
                r#type: n().unwrap_or_default(),
                null: n().as_deref() == Some("YES"),
                default: n(),
                key: n().unwrap_or_default(),
                extra: n().unwrap_or_default(),
            }
        })
        .collect())
}

/// Consecutive rows with the same name, joined into one with a list.
fn grouped(rows: Vec<Vec<Option<String>>>) -> Vec<Vec<Vec<String>>> {
    let mut out: Vec<Vec<Vec<String>>> = vec![];
    for r in rows {
        let r: Vec<String> = r.into_iter().map(Option::unwrap_or_default).collect();
        match out.last_mut().filter(|g| g[0][0] == r[0]) {
            Some(g) => g.push(r),
            None => out.push(vec![r]),
        }
    }
    out
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ran {
    sql: String,
    columns: Vec<String>,
    rows: Vec<Vec<Cell>>,
    /// There were more rows than [`MAX_ROWS`].
    more: bool,
    /// Rows changed, for statements that give none back.
    affected: Option<u64>,
    ms: u64,
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    /// Nothing ran: these need a confirmation first.
    confirm: Vec<Confirm>,
    results: Vec<Ran>,
    stopped: bool,
}

impl RunResult {
    pub fn ran(&self) -> bool {
        !self.results.is_empty()
    }
}

#[derive(Debug, Serialize)]
pub struct Confirm {
    sql: String,
    why: String,
}

pub(super) async fn kill(session: &Session, ssh: &Arc<Ssh>, id: u32) -> Result<(), String> {
    let mut c = session.dial(ssh).await?;
    match c.query_drop(format!("KILL QUERY {id}")).await {
        // it ended by itself just now
        Err(Error::Server(s)) if s.code == 1094 => Ok(()),
        r => r.map_err(|e| super::text(&e)),
    }
}

/// Clears `running` however the run ends.
struct Running<'a>(&'a Session);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.running.store(0, Ordering::SeqCst);
    }
}

async fn run_one(session: &Session, ssh: &Arc<Ssh>, c: &mut Conn, sql: &str) -> (Ran, bool) {
    let from = Instant::now();
    let id = c.id();
    let mut ran = Ran { sql: sql.into(), columns: vec![], rows: vec![], more: false, affected: None, ms: 0, error: None };
    let r = async {
        let mut res = c.query_iter(sql).await?;
        ran.columns = res.columns_ref().iter().map(|c| c.name_str().into_owned()).collect();
        while let Some(row) = res.next().await? {
            if ran.rows.len() < MAX_ROWS {
                ran.rows.push(cells(row));
            } else if !ran.more {
                ran.more = true;
                // its own LIMIT was larger: end it rather than read it all
                let _ = kill(session, ssh, id).await;
            }
        }
        if ran.columns.is_empty() {
            ran.affected = Some(res.affected_rows());
        }
        res.drop_result().await
    }
    .await;
    ran.ms = from.elapsed().as_millis() as u64;
    let mut alive = true;
    if let Err(e) = r {
        alive = matches!(e, Error::Server(_));
        let ours = ran.more && matches!(&e, Error::Server(s) if matches!(s.code, 1317 | 1927));
        if !ours {
            ran.error = Some(super::text(&e));
        }
    }
    (ran, alive)
}

impl Remotes {
    pub async fn db_tables(&self, s: &RemoteServer, database: &str) -> Result<Vec<Table>, String> {
        let (session, ssh) = self.db(s).await?;
        let rows = session
            .read(&ssh, async |c| {
                strings(
                    c,
                    "SELECT table_name, table_type, table_rows, data_length + index_length FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
                    (database,),
                )
                .await
            })
            .await?;
        let num = |v: &Option<String>| v.as_deref().and_then(|v| v.parse().ok()).unwrap_or(0);
        Ok(rows
            .into_iter()
            .map(|r| Table { view: r[1].as_deref().is_some_and(|t| t.contains("VIEW")), rows: num(&r[2]), bytes: num(&r[3]), name: r[0].clone().unwrap_or_default() })
            .collect())
    }

    pub async fn db_structure(&self, s: &RemoteServer, database: &str, table: &str) -> Result<Structure, String> {
        let (session, ssh) = self.db(s).await?;
        session
            .read(&ssh, async |c| {
                let columns = columns(c, database, table).await?;
                let idx = strings(
                    c,
                    "SELECT index_name, non_unique, column_name FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? \
                     ORDER BY index_name <> 'PRIMARY', index_name, seq_in_index",
                    (database, table),
                )
                .await?;
                let fks = strings(
                    c,
                    "SELECT constraint_name, column_name, IF(referenced_table_schema = table_schema, referenced_table_name, CONCAT(referenced_table_schema, '.', referenced_table_name)), \
                     referenced_column_name FROM information_schema.key_column_usage WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL \
                     ORDER BY constraint_name, ordinal_position",
                    (database, table),
                )
                .await?;
                let col = |g: &[Vec<String>], i: usize| g.iter().map(|r| r[i].clone()).collect::<Vec<_>>();
                Ok(Structure {
                    columns,
                    indexes: grouped(idx).iter().map(|g| Index { name: g[0][0].clone(), unique: g[0][1] == "0", columns: col(g, 2) }).collect(),
                    foreign_keys: grouped(fks)
                        .iter()
                        .map(|g| ForeignKey { name: g[0][0].clone(), columns: col(g, 1), table: g[0][2].clone(), references: col(g, 3) })
                        .collect(),
                })
            })
            .await
    }

    pub async fn db_browse(&self, s: &RemoteServer, b: Browse) -> Result<Page, String> {
        let (session, ssh) = self.db(s).await?;
        let from = Instant::now();
        let columns = session.read(&ssh, async |c| columns(c, &b.database, &b.table).await).await?;
        if columns.is_empty() {
            return Err(format!("There's no table {}", b.table));
        }
        let (sql, params) = browse_sql(&b, &columns)?;
        let mut rows: Vec<Vec<Cell>> = session
            .read(&ssh, async |c| {
                let rows: Vec<Row> = if params.is_empty() { c.query(sql).await? } else { c.exec(sql, params).await? };
                Ok(rows.into_iter().map(cells).collect())
            })
            .await?;
        let more = rows.len() > PAGE;
        rows.truncate(PAGE);
        Ok(Page { columns, rows, more, ms: from.elapsed().as_millis() as u64 })
    }

    /// Runs the user's SQL, one statement after another, stopping at the first error.
    pub async fn db_run(&self, s: &RemoteServer, database: &str, sql: &str, confirmed: bool) -> Result<RunResult, String> {
        let (session, ssh) = self.db(s).await?;
        let list = guard::split(sql)?;
        if list.is_empty() {
            return Err("Write a query first".into());
        }
        let writes = session.writes();
        if !writes {
            if let Some(x) = list.iter().find(|x| !x.reads_only()) {
                return Err(format!("Not run: this database is read-only. Allow changes to run: {}", x.sql.chars().take(120).collect::<String>()));
            }
        }
        let mut out = RunResult { confirm: vec![], results: vec![], stopped: false };
        if !confirmed {
            out.confirm = list.iter().filter_map(|x| Some(Confirm { why: x.danger()?, sql: x.sql.clone() })).collect();
            if !out.confirm.is_empty() {
                return Ok(out);
            }
        }
        let mut slot = session.sql.try_lock().map_err(|_| "A query is already running")?;
        // it may have been switched while this waited for its turn
        if session.writes() != writes {
            return Err("Read-only was just switched. Run it again.".into());
        }
        let mut open = slot.take().filter(|c| !c.is_disconnected());
        if let Some(c) = &mut open {
            if c.ping().await.is_err() {
                open = None;
            }
        }
        let mut c = match open {
            Some(c) => c,
            None => {
                let mut c = session.dial(&ssh).await?;
                let mode = if writes { "WRITE" } else { "ONLY" };
                c.query_drop(format!("SET SESSION TRANSACTION READ {mode}")).await.map_err(|e| super::text(&e))?;
                c.query_drop(format!("SET SESSION sql_select_limit = {}", MAX_ROWS + 1)).await.map_err(|e| super::text(&e))?;
                c
            }
        };
        if !database.is_empty() {
            c.query_drop(format!("USE {}", ident(database))).await.map_err(|e| super::text(&e))?;
        }
        session.stopped.store(false, Ordering::SeqCst);
        session.running.store(c.id(), Ordering::SeqCst);
        let running = Running(&session);
        let mut alive = true;
        for x in &list {
            let (ran, ok) = run_one(&session, &ssh, &mut c, &x.sql).await;
            let failed = ran.error.is_some();
            out.results.push(ran);
            alive = ok;
            out.stopped = session.stopped.load(Ordering::SeqCst);
            if failed || out.stopped || !ok {
                break;
            }
        }
        drop(running);
        if alive {
            *slot = Some(c);
        }
        Ok(out)
    }
}

/// Whether the text may be kept in the history: no passwords in it.
pub fn keepable(sql: &str) -> bool {
    guard::split(sql).is_ok_and(|l| !l.is_empty() && !l.iter().any(|x| x.secret()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, t: &str, key: &str) -> Column {
        Column { name: name.into(), r#type: t.into(), null: true, default: None, key: key.into(), extra: String::new() }
    }

    #[test]
    fn builds_pages() {
        let cols = [col("id", "int", "PRI"), col("na`me", "varchar(20)", ""), col("body", "longtext", ""), col("raw", "blob", "")];
        let b = Browse { database: "d".into(), table: "t".into(), page: 2, ..Default::default() };
        let (sql, p) = browse_sql(&b, &cols).unwrap();
        assert_eq!(sql, "SELECT `id`, `na``me`, LEFT(`body`, 2001) AS `body`, LEFT(`raw`, 2001) AS `raw` FROM `d`.`t` ORDER BY `t`.`id` LIMIT 101 OFFSET 200");
        assert!(p.is_empty());
        let f = |column: &str, op: &str, value: &str| Filter { column: column.into(), op: op.into(), value: value.into() };
        let b = Browse { search: "50%_\\".into(), sort: Some("na`me".into()), desc: true, filters: vec![f("id", ">", "1' OR 1"), f("body", "null", "")], ..b };
        let (sql, p) = browse_sql(&b, &cols).unwrap();
        assert!(sql.contains("WHERE `id` > ? AND `body` IS NULL AND (CONVERT(`id` USING utf8mb4) LIKE ? OR"), "{sql}");
        assert!(sql.contains("ORDER BY `t`.`na``me` DESC, `t`.`id` LIMIT"), "{sql}");
        assert_eq!(p.len(), 4);
        assert_eq!(p[1], Value::from("%50\\%\\_\\\\%"));
        assert!(browse_sql(&Browse { filters: vec![f("id; DROP", "=", "")], ..b.clone() }, &cols).is_err());
        assert!(browse_sql(&Browse { filters: vec![f("id", "= 1 OR", "")], ..b }, &cols).is_err());
    }

    #[test]
    fn makes_cells() {
        assert_eq!(cell(Value::UInt(u64::MAX)), Cell::Text("18446744073709551615".into()));
        assert_eq!(cell(Value::Bytes(vec![0, 255])), Cell::Bin { bin: "00ff".into(), len: 2 });
        assert_eq!(cell(Value::Bytes(vec![1])), Cell::Bin { bin: "01".into(), len: 1 });
        assert!(matches!(cell(Value::Bytes("س".repeat(2001).into())), Cell::Cut { cut } if cut.chars().count() == 2000));
        assert_eq!(cell(Value::Time(true, 1, 2, 3, 4, 0)), Cell::Text("-26:03:04".into()));
        assert_eq!(serde_json::to_string(&[Cell::Null, Cell::Text("a".into())]).unwrap(), r#"[null,"a"]"#);
    }

    #[test]
    fn keeps_no_passwords() {
        assert!(keepable("SELECT 1") && !keepable("ALTER USER a IDENTIFIED BY 'x'") && !keepable(""));
    }
}
