//! Reads SQL well enough to run it one statement at a time, tell what only reads from what
//! may change something, and name what deserves a second look before it runs.
//!
//! Anything it doesn't recognise counts as a change. It isn't the only guard: a read-only
//! session also tells the database itself to refuse changes.

#[derive(Debug, Clone, PartialEq)]
pub struct Statement {
    pub sql: String,
    /// Bare words, uppercased, with how deep in parentheses each one is.
    words: Vec<(String, u32)>,
    /// Creates a routine, whose body has semicolons: it runs to the end of the text as one.
    routine: bool,
}

/// Splits `sql` at the semicolons that end statements; empty ones are left out.
pub fn split(sql: &str) -> Result<Vec<Statement>, String> {
    let b = sql.as_bytes();
    let mut out = vec![];
    let (mut i, mut start, mut depth) = (0, 0, 0u32);
    let mut words: Vec<(String, u32)> = vec![];
    let mut content = false;
    // inside /*! … */, which the database runs
    let mut hidden = false;
    let at = |i: usize| b.get(i).copied().unwrap_or(0);
    while i < b.len() {
        let c = b[i];
        match c {
            b'\'' | b'"' | b'`' => {
                content = true;
                i += 1;
                loop {
                    if i >= b.len() {
                        return Err(format!("A {} is never closed", c as char));
                    }
                    if b[i] == b'\\' && c != b'`' {
                        i += 2;
                    } else if b[i] == c {
                        i += 1;
                        if at(i) != c {
                            break;
                        }
                        i += 1;
                    } else {
                        i += 1;
                    }
                }
            }
            b'#' => i = line_end(b, i),
            b'-' if at(i + 1) == b'-' && (i + 2 >= b.len() || at(i + 2) <= b' ') => i = line_end(b, i),
            b'/' if at(i + 1) == b'*' => {
                if at(i + 2) == b'!' || (at(i + 2) == b'M' && at(i + 3) == b'!') {
                    hidden = true;
                    content = true;
                    words.push(("/*!".into(), 0));
                    i += if at(i + 2) == b'!' { 3 } else { 4 };
                    while at(i).is_ascii_digit() {
                        i += 1;
                    }
                } else {
                    match sql[i + 2..].find("*/") {
                        Some(n) => i += 2 + n + 2,
                        None => return Err("A comment is never closed".into()),
                    }
                }
            }
            b'*' if hidden && at(i + 1) == b'/' => {
                hidden = false;
                i += 2;
            }
            b';' => {
                if is_routine(&words) {
                    i += 1;
                    continue;
                }
                if content {
                    out.push(Statement { sql: sql[start..i].trim().into(), words: std::mem::take(&mut words), routine: false });
                }
                words.clear();
                content = false;
                depth = 0;
                i += 1;
                start = i;
            }
            b'(' => {
                depth += 1;
                content = true;
                i += 1;
            }
            b')' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            c if c.is_ascii_alphanumeric() || c == b'_' || c == b'@' || c == b'$' || c >= 0x80 => {
                let from = i;
                while i < b.len() && (b[i].is_ascii_alphanumeric() || matches!(b[i], b'_' | b'@' | b'$') || b[i] >= 0x80) {
                    i += 1;
                }
                content = true;
                // `t.delete` names a column
                if from == 0 || b[from - 1] != b'.' {
                    words.push((sql[from..i].to_uppercase(), depth));
                }
            }
            c => {
                content |= !c.is_ascii_whitespace();
                i += 1;
            }
        }
    }
    if content {
        let routine = is_routine(&words);
        out.push(Statement { sql: sql[start..].trim().into(), words, routine });
    }
    if out.iter().any(|s| s.words.first().is_some_and(|w| w.0 == "DELIMITER")) {
        return Err("DELIMITER isn't SQL: leave it out, and run the CREATE statement on its own".into());
    }
    Ok(out)
}

fn line_end(b: &[u8], i: usize) -> usize {
    b[i..].iter().position(|c| *c == b'\n').map_or(b.len(), |n| i + n + 1)
}

fn is_routine(words: &[(String, u32)]) -> bool {
    words.first().is_some_and(|w| w.0 == "CREATE")
        && words.iter().take(12).any(|w| matches!(w.0.as_str(), "PROCEDURE" | "FUNCTION" | "TRIGGER" | "EVENT"))
        && words.iter().any(|w| w.0 == "BEGIN")
}

impl Statement {
    fn has(&self, word: &str) -> bool {
        self.words.iter().any(|w| w.0 == word)
    }

    /// What it does: its first word, or for WITH the one after the common tables.
    fn verb(&self) -> &str {
        let mut words = self.words.iter().filter(|w| w.0 != "/*!");
        match words.next() {
            Some((w, _)) if w == "WITH" => words
                .find(|(w, d)| *d == 0 && matches!(w.as_str(), "SELECT" | "DELETE" | "UPDATE" | "INSERT" | "REPLACE"))
                .map_or("", |w| &w.0),
            Some((w, _)) => w,
            None => "",
        }
    }

    pub fn reads_only(&self) -> bool {
        if self.has("/*!") {
            return false;
        }
        match self.verb() {
            // INTO writes a file or a variable; FOR UPDATE and LOCK IN SHARE MODE hold rows
            "SELECT" => !self.has("INTO") && !self.has("LOCK") && !self.words.windows(2).any(|w| w[0].0 == "FOR" && matches!(w[1].0.as_str(), "UPDATE" | "SHARE")),
            "SHOW" | "EXPLAIN" | "DESCRIBE" | "DESC" => true,
            _ => false,
        }
    }

    /// Why this deserves a confirmation, if it does.
    pub fn danger(&self) -> Option<String> {
        if self.routine {
            return Some("Creates a routine, and runs everything after it as part of it".into());
        }
        let everywhere = !self.words.iter().any(|w| w.1 == 0 && w.0 == "WHERE");
        match self.verb() {
            "DROP" => Some("Drops it for good".into()),
            "TRUNCATE" => Some("Deletes every row in the table".into()),
            "ALTER" => Some("Changes the structure".into()),
            "RENAME" => Some("Renames it; anything using the old name stops working".into()),
            "DELETE" if everywhere => Some("DELETE without WHERE: deletes every row".into()),
            "UPDATE" if everywhere => Some("UPDATE without WHERE: changes every row".into()),
            _ => None,
        }
    }

    /// Has a password in it, so it isn't kept in the history.
    pub fn secret(&self) -> bool {
        self.has("IDENTIFIED") || self.has("PASSWORD")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(sql: &str) -> Statement {
        let mut s = split(sql).unwrap();
        assert_eq!(s.len(), 1, "{sql}: {s:?}");
        s.remove(0)
    }

    #[test]
    fn splits() {
        let texts = |s: &str| split(s).unwrap().into_iter().map(|s| s.sql).collect::<Vec<_>>();
        assert_eq!(texts("SELECT 1; SELECT 2;;\n"), ["SELECT 1", "SELECT 2"]);
        assert_eq!(texts("SELECT ';', \"a;b\", `c;d`, 'it''s; \\'; x'"), ["SELECT ';', \"a;b\", `c;d`, 'it''s; \\'; x'"]);
        assert_eq!(texts("SELECT 1 -- a; b\n, 2 # c; d\n; /* e; f */ SELECT 'سارة;'"), ["SELECT 1 -- a; b\n, 2 # c; d", "/* e; f */ SELECT 'سارة;'"]);
        assert_eq!(texts("-- only a comment"), Vec::<String>::new());
        // 5--3 is arithmetic, not a comment
        assert_eq!(texts("SELECT 5--3; SELECT 1").len(), 2);
        assert_eq!(texts("CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET @a=1; SET @b=2; END;").len(), 1);
        assert!(split("SELECT 'a").is_err() && split("SELECT 'a\\").is_err() && split("/* a").is_err());
        assert!(split("DELIMITER $$\nCREATE …").is_err());
    }

    #[test]
    fn knows_reads() {
        for s in ["select * from a where b = 'delete'", "(SELECT 1) UNION (SELECT 2)", "SHOW TABLES", "explain delete from a", "WITH x AS (SELECT 1) SELECT * FROM x", "SELECT a.delete FROM a"] {
            assert!(one(s).reads_only(), "{s}");
        }
        for s in [
            "DELETE FROM a", "WITH x AS (SELECT 1) DELETE FROM a", "SELECT 1 INTO OUTFILE '/tmp/a'", "SELECT * FROM a FOR UPDATE",
            "/*!50000 DROP TABLE a */", "SELECT 1 /*! INTO OUTFILE '/tmp/a' */", "/*M! DROP TABLE a */", "SET GLOBAL a = 1",
            "CALL p()", "ANALYZE TABLE a", "BEGIN", "LOAD DATA INFILE 'a' INTO TABLE a", "nonsense", "…",
        ] {
            assert!(!one(s).reads_only(), "{s}");
        }
    }

    #[test]
    fn names_dangers() {
        for s in [
            "DELETE FROM a", "update a set b = (select 1 from c where d = 1)", "DROP TABLE a", "truncate a", "ALTER TABLE a ADD b int",
            "DELETE FROM a -- WHERE id = 1", "DELETE FROM a LIMIT 5", "/*!50000 DROP TABLE a */", "WITH x AS (SELECT 1 WHERE 1) DELETE FROM a", "DELETE FROM `where`",
        ] {
            assert!(one(s).danger().is_some(), "{s}");
        }
        for s in ["DELETE FROM a WHERE id = 1", "UPDATE a SET b = 1 WHERE c", "INSERT INTO a VALUES (1)", "SELECT 1"] {
            assert!(one(s).danger().is_none(), "{s}");
        }
        assert!(one("CREATE USER a IDENTIFIED BY 'x'").secret());
    }
}
