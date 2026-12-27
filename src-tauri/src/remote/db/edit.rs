//! Changing one value in a table, from its cell.

use super::super::config::RemoteServer;
use super::super::conn::Remotes;
use super::query::{cells, columns, ident, is_binary, select_list, Cell, Column};
use mysql_async::prelude::*;
use mysql_async::{Conn, Row, Value};
use serde::Deserialize;

/// Longest value opened for editing, in bytes.
const MAX_EDIT: usize = 2 << 20;

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum KeyValue {
    Text(String),
    /// Bytes as hex, whole (`len` of them).
    Bin { bin: String, len: usize },
}

/// A value in a table: its column, and the primary key of its row.
#[derive(Debug, Clone, Deserialize)]
pub struct Spot {
    pub database: String,
    pub table: String,
    pub column: String,
    pub key: Vec<(String, KeyValue)>,
}

/// A spot's table, the test for its row with its values, and its column, once it's known to
/// be one that can be changed.
fn find<'a>(s: &Spot, cols: &'a [Column]) -> Result<(String, String, Vec<Value>, &'a Column), String> {
    let col = cols.iter().find(|c| c.name == s.column).ok_or_else(|| format!("There's no column {}", s.column))?;
    if col.key == "PRI" {
        return Err("The primary key can't be changed here. Use SQL.".into());
    }
    if col.extra.contains("VIRTUAL") || col.extra.contains("STORED") || col.extra.contains("PERSISTENT") {
        return Err(format!("The database computes {}, so it can't be changed", col.name));
    }
    if is_binary(col) {
        return Err("Binary values can't be changed here".into());
    }
    let pri: Vec<_> = cols.iter().filter(|c| c.key == "PRI").collect();
    if pri.is_empty() {
        return Err("This table has no primary key, so there's no telling which row to change. Use SQL.".into());
    }
    let (mut tests, mut values) = (vec![], vec![]);
    for c in pri {
        let v = s.key.iter().find(|k| k.0 == c.name).map(|k| &k.1).ok_or_else(|| format!("The row's {} is missing", c.name))?;
        values.push(key_value(v, c)?);
        tests.push(format!("{} = ?", ident(&c.name)));
    }
    Ok((format!("{}.{}", ident(&s.database), ident(&s.table)), tests.join(" AND "), values, col))
}

fn key_value(v: &KeyValue, c: &Column) -> Result<Value, String> {
    let bad = || format!("Can't tell the row by its {}", c.name);
    match v {
        // as a number: big ones compared as text lose their last digits
        KeyValue::Text(t) if c.r#type.contains("int") => t.parse().map(Value::UInt).or_else(|_| t.parse().map(Value::Int)).map_err(|_| bad()),
        KeyValue::Text(t) => Ok(Value::from(t.as_str())),
        KeyValue::Bin { bin, len } if bin.len() == len * 2 && bin.is_ascii() => {
            (0..*len).map(|i| u8::from_str_radix(&bin[i * 2..i * 2 + 2], 16).map_err(|_| bad())).collect::<Result<Vec<u8>, _>>().map(Value::Bytes)
        }
        KeyValue::Bin { .. } => Err(bad()),
    }
}

fn sql(e: mysql_async::Error) -> String {
    super::text(&e)
}

async fn as_text(c: &mut Conn, column: &Column, table: &str, row: &str, key: &[Value], lock: &str) -> Result<Option<String>, String> {
    let n = ident(&column.name);
    let rows: Vec<Row> = c.exec(format!("SELECT CAST({n} AS CHAR) FROM {table} WHERE {row} LIMIT 2{lock}"), key.to_vec()).await.map_err(sql)?;
    match rows.len() {
        0 => return Err("This row isn't there anymore. Refresh to see what changed.".into()),
        1 => {}
        _ => return Err("More than one row has this key, so nothing was changed".into()),
    }
    match rows.into_iter().next().and_then(|r| r.unwrap_raw().pop()?) {
        Some(Value::Bytes(b)) => String::from_utf8(b).map(Some).map_err(|_| "This value isn't text".into()),
        _ => Ok(None),
    }
}

async fn change(c: &mut Conn, s: &Spot, value: Option<String>, old: Option<String>) -> Result<Vec<Cell>, String> {
    let cols = columns(c, &s.database, &s.table).await.map_err(sql)?;
    let (table, row, key, col) = find(s, &cols)?;
    c.query_drop("START TRANSACTION").await.map_err(sql)?;
    if as_text(c, col, &table, &row, &key, " FOR UPDATE").await? != old {
        return Err("Someone changed this value after you opened it, so yours wasn't saved. Refresh to see it.".into());
    }
    let mut params = vec![value.map_or(Value::NULL, Value::from)];
    params.extend(key.iter().cloned());
    c.exec_drop(format!("UPDATE {table} SET {} = ? WHERE {row}", ident(&col.name)), params).await.map_err(sql)?;
    // the whole row: the database may have tidied the value, or updated updated_at with it
    let now: Option<Row> = c.exec_first(format!("SELECT {} FROM {table} WHERE {row}", select_list(&cols)), key).await.map_err(sql)?;
    let now = now.ok_or("The row went away while saving")?;
    c.query_drop("COMMIT").await.map_err(sql)?;
    Ok(cells(now))
}

impl Remotes {
    /// A value in full, to edit it.
    pub async fn db_value(&self, s: &RemoteServer, spot: Spot) -> Result<Option<String>, String> {
        let (session, ssh) = self.db(s).await?;
        let found = session
            .read(&ssh, async |c| {
                let cols = columns(c, &spot.database, &spot.table).await?;
                Ok(match find(&spot, &cols) {
                    Ok((table, row, key, col)) => as_text(c, col, &table, &row, &key, "").await,
                    Err(e) => Err(e),
                })
            })
            .await??;
        if found.as_ref().is_some_and(|v| v.len() > MAX_EDIT) {
            return Err("This value is too long to edit here. Use SQL.".into());
        }
        Ok(found)
    }

    /// Changes one value, if it's still `old`. Gives back its row as it is now.
    pub async fn db_edit(&self, s: &RemoteServer, spot: Spot, value: Option<String>, old: Option<String>) -> Result<Vec<Cell>, String> {
        let (session, ssh) = self.db(s).await?;
        let mut slot = session.edit.lock().await;
        if !session.writes() {
            return Err("This database is read-only. Allow changes first.".into());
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
                // strict: a value that doesn't fit is refused, never cut to fit
                for q in ["SET SESSION sql_mode = CONCAT_WS(',', @@sql_mode, 'STRICT_ALL_TABLES')", "SET SESSION innodb_lock_wait_timeout = 10", "SET SESSION TRANSACTION READ WRITE"] {
                    c.query_drop(q).await.map_err(sql)?;
                }
                c
            }
        };
        let work = tokio::time::timeout(std::time::Duration::from_secs(30), change(&mut c, &spot, value, old)).await;
        match work {
            // dropped, which rolls it back
            Err(_) => Err("Saving took too long, so it was given up. Refresh to see the value.".into()),
            Ok(r) => {
                if r.is_ok() || c.query_drop("ROLLBACK").await.is_ok() {
                    *slot = Some(c);
                }
                r
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_only_what_can_change() {
        let col = |name: &str, t: &str, key: &str, extra: &str| Column { name: name.into(), r#type: t.into(), null: true, default: None, key: key.into(), extra: extra.into() };
        let cols = [col("id", "bigint unsigned", "PRI", ""), col("uid", "binary(2)", "PRI", ""), col("a", "text", "", ""), col("g", "int", "", "VIRTUAL GENERATED"), col("b", "blob", "", ""), col("at", "timestamp", "", "DEFAULT_GENERATED on update CURRENT_TIMESTAMP")];
        let spot = |column: &str| Spot {
            database: "d".into(),
            table: "t`x".into(),
            column: column.into(),
            key: vec![("id".into(), KeyValue::Text("18446744073709551615".into())), ("uid".into(), KeyValue::Bin { bin: "00ff".into(), len: 2 })],
        };
        let (table, row, key, _) = find(&spot("a"), &cols).unwrap();
        assert_eq!((table.as_str(), row.as_str()), ("`d`.`t``x`", "`id` = ? AND `uid` = ?"));
        assert_eq!(key, [Value::UInt(u64::MAX), Value::Bytes(vec![0, 255])]);
        assert!(find(&spot("at"), &cols).is_ok());
        for c in ["id", "g", "b", "nope"] {
            assert!(find(&spot(c), &cols).is_err(), "{c}");
        }
        assert!(find(&spot("a"), &cols[2..]).unwrap_err().contains("no primary key"));
        assert!(find(&Spot { key: vec![], ..spot("a") }, &cols).is_err());
        assert!(key_value(&KeyValue::Text("1 OR 1".into()), &cols[0]).is_err());
    }
}
