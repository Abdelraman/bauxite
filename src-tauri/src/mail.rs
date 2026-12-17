//! Mail caught by Mailpit in the machine, and pointing a project's `.env` at it.
//!
//! Mailpit runs with `--tags-username`, so mail sent with `MAIL_USERNAME=<tag>`
//! is tagged with it; each project gets its own tag, made from its folder name.

use crate::orb;
use crate::reverb::parse_env;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::Path;

pub const SMTP_PORT: u16 = 1025;

/// Calls Mailpit's API from inside the machine: <method> <path> [json body].
const CURL: &str = r#"
code=0
out="$(curl -sS --max-time 8 -X "$1" -H 'Content-Type: application/json' ${3:+--data "$3"} \
    -w '\n%{http_code}' "http://127.0.0.1:8025$2" 2>&1)" || code=$?
if [ "$code" = 7 ]; then echo "MAILPIT_DOWN" >&2; exit 7; fi
if [ "$code" != 0 ]; then echo "$out" >&2; exit "$code"; fi
status="${out##*$'\n'}"; body="${out%$'\n'*}"
case "$status" in 2*) printf '%s' "$body" ;; *) echo "Mailpit answered $status: $body" >&2; exit 1 ;; esac
"#;

/// Mailpit isn't listening (not installed or stopped).
pub const DOWN: &str = "Mailpit isn't running";

fn call(machine: &str, method: &str, path: &str, body: Option<&str>) -> Result<String, String> {
    orb::run_script(machine, CURL, &[method, path, body.unwrap_or("")]).map_err(|e| {
        if e.contains("MAILPIT_DOWN") || e.contains("Failed to connect") {
            DOWN.to_string()
        } else if e.contains("curl: command not found") {
            "curl isn't installed in the machine".to_string()
        } else {
            e
        }
    })
}

fn json(machine: &str, method: &str, path: &str, body: Option<&str>) -> Result<Value, String> {
    let out = call(machine, method, path, body)?;
    if out.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&out).map_err(|e| format!("Mailpit sent something unexpected: {e}"))
}

/// The tag a project's mail carries: its folder name, lowercased, with
/// anything but letters, digits, `-`, `_` and `.` turned into `-`.
pub fn tag_for(name: &str) -> String {
    let t: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '-' })
        .collect();
    let t = t.trim_matches('-').to_string();
    if t.is_empty() { "project".into() } else { t }
}

fn valid_tag(t: &str) -> bool {
    !t.is_empty() && t.len() <= 64 && t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Newest first, up to 200; only the tag's mail when one is given.
pub fn list(machine: &str, tag: Option<&str>) -> Result<Value, String> {
    match tag {
        Some(t) if !valid_tag(t) => Err(format!("invalid tag: {t}")),
        Some(t) => json(machine, "GET", &format!("/api/v1/search?query=tag%3A{t}&limit=200"), None),
        None => json(machine, "GET", "/api/v1/messages?limit=200", None),
    }
}

/// One message with its HTML and text (Mailpit marks it read).
pub fn message(machine: &str, id: &str) -> Result<Value, String> {
    if !valid_id(id) {
        return Err(format!("invalid message id: {id}"));
    }
    json(machine, "GET", &format!("/api/v1/message/{id}"), None)
}

pub fn headers(machine: &str, id: &str) -> Result<Value, String> {
    if !valid_id(id) {
        return Err(format!("invalid message id: {id}"));
    }
    json(machine, "GET", &format!("/api/v1/message/{id}/headers"), None)
}

/// Deletes the given messages; with none given, all of the tag's (or every message).
pub fn delete(machine: &str, ids: &[String], tag: Option<&str>) -> Result<(), String> {
    if let Some(bad) = ids.iter().find(|i| !valid_id(i)) {
        return Err(format!("invalid message id: {bad}"));
    }
    if !ids.is_empty() {
        let body = serde_json::json!({ "IDs": ids }).to_string();
        return call(machine, "DELETE", "/api/v1/messages", Some(&body)).map(|_| ());
    }
    match tag {
        Some(t) if !valid_tag(t) => Err(format!("invalid tag: {t}")),
        Some(t) => call(machine, "DELETE", &format!("/api/v1/search?query=tag%3A{t}"), None).map(|_| ()),
        None => call(machine, "DELETE", "/api/v1/messages", Some(r#"{"IDs":[]}"#)).map(|_| ()),
    }
}

/// The project's mail settings, as the Mail tab shows them.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MailEnv {
    pub has_env: bool,
    pub mailer: Option<String>,
    pub host: Option<String>,
    pub port: Option<String>,
    pub username: Option<String>,
    pub from: Option<String>,
    /// The tag this project's mail should carry.
    pub tag: String,
    /// Mail goes to Mailpit, tagged with `tag`.
    pub ready: bool,
}

/// The `.env` keys that send a project's mail to Mailpit, tagged with `tag`.
pub fn wanted(tag: &str) -> [(&'static str, String); 5] {
    [
        ("MAIL_MAILER", "smtp".into()),
        ("MAIL_HOST", "127.0.0.1".into()),
        ("MAIL_PORT", SMTP_PORT.to_string()),
        ("MAIL_USERNAME", tag.into()),
        // Mailpit accepts any password; one must be set for Laravel to log in.
        ("MAIL_PASSWORD", "mailpit".into()),
    ]
}

pub fn env_of(text: Option<&str>, name: &str) -> MailEnv {
    let env = text.map(parse_env).unwrap_or_default();
    let get = |k: &str| env.get(k).filter(|v| !v.is_empty() && *v != "null").cloned();
    let tag = tag_for(name);
    let mailer = get("MAIL_MAILER").or_else(|| get("MAIL_DRIVER"));
    let host = get("MAIL_HOST");
    let port = get("MAIL_PORT");
    let username = get("MAIL_USERNAME");
    let local = host.as_deref().is_some_and(|h| matches!(h, "127.0.0.1" | "localhost" | "mailpit"));
    MailEnv {
        has_env: text.is_some(),
        ready: mailer.as_deref() == Some("smtp")
            && local
            && port.as_deref() == Some("1025")
            && username.as_deref() == Some(tag.as_str()),
        mailer,
        host,
        port,
        username,
        from: get("MAIL_FROM_ADDRESS"),
        tag,
    }
}

pub fn env(dir: &Path) -> MailEnv {
    let name = dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    env_of(fs::read_to_string(dir.join(".env")).ok().as_deref(), &name)
}

/// Sets the keys in `.env` text: replaces each `KEY=` line (also a commented
/// `# KEY=` one) in place, and appends the ones it doesn't have.
pub fn apply(text: &str, keys: &[(&str, String)]) -> String {
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    for (k, v) in keys {
        let is_key = |l: &str, commented: bool| {
            let l = l.trim_start();
            let l = if commented { l.trim_start_matches('#').trim_start() } else { l };
            let l = l.strip_prefix("export ").unwrap_or(l);
            l.strip_prefix(k).is_some_and(|r| r.trim_start().starts_with('='))
        };
        let new = format!("{k}={v}");
        if let Some(i) = lines.iter().position(|l| is_key(l, false)) {
            lines[i] = new;
        } else if let Some(i) = lines.iter().position(|l| is_key(l, true)) {
            lines[i] = new;
        } else {
            // Next to the other MAIL_ keys when there are some.
            match lines.iter().rposition(|l| l.trim_start().starts_with("MAIL_")) {
                Some(i) => lines.insert(i + 1, new),
                None => {
                    if lines.last().is_some_and(|l| !l.trim().is_empty()) {
                        lines.push(String::new());
                    }
                    lines.push(new);
                }
            }
        }
    }
    let mut out = lines.join("\n");
    out.push('\n');
    out
}

/// Points the project's `.env` at Mailpit. Needs an existing `.env`.
pub fn use_mailpit(dir: &Path) -> Result<MailEnv, String> {
    let file = dir.join(".env");
    let text = fs::read_to_string(&file).map_err(|_| "This project has no .env file".to_string())?;
    let e = env(dir);
    fs::write(&file, apply(&text, &wanted(&e.tag))).map_err(|e| format!("Couldn't write .env: {e}"))?;
    Ok(env(dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags() {
        assert_eq!(tag_for("dine"), "dine");
        assert_eq!(tag_for("self_booking"), "self_booking");
        assert_eq!(tag_for("Landing Page"), "landing-page");
        assert_eq!(tag_for("***"), "project");
        assert!(!valid_tag("a b"));
        assert!(!valid_id("x&y"));
    }

    #[test]
    fn reads_env() {
        let e = env_of(Some("MAIL_MAILER=log\nMAIL_HOST=127.0.0.1\nMAIL_PORT=2525\nMAIL_USERNAME=null\n"), "dine");
        assert!(!e.ready);
        assert_eq!(e.username, None);
        assert_eq!(e.mailer.as_deref(), Some("log"));
        let e = env_of(Some("MAIL_MAILER=smtp\nMAIL_HOST=localhost\nMAIL_PORT=1025\nMAIL_USERNAME=dine\n"), "dine");
        assert!(e.ready);
        assert!(!env_of(None, "dine").has_env);
    }

    #[test]
    fn applies() {
        let before = "APP_NAME=Dine\nMAIL_MAILER=log\nMAIL_HOST=127.0.0.1\n# MAIL_PORT=2525\nMAIL_FROM_ADDRESS=\"hi@dine.test\"\nDB_HOST=x\n";
        let after = apply(before, &wanted("dine"));
        assert_eq!(
            after,
            "APP_NAME=Dine\nMAIL_MAILER=smtp\nMAIL_HOST=127.0.0.1\nMAIL_PORT=1025\nMAIL_FROM_ADDRESS=\"hi@dine.test\"\n\
MAIL_USERNAME=dine\nMAIL_PASSWORD=mailpit\nDB_HOST=x\n"
        );
        assert!(env_of(Some(&after), "dine").ready);
        // MAIL_MAILER_X isn't MAIL_MAILER.
        assert!(apply("MAIL_MAILER_X=1\n", &[("MAIL_MAILER", "smtp".into())]).contains("MAIL_MAILER_X=1\nMAIL_MAILER=smtp"));
        assert_eq!(apply("A=1", &[("MAIL_HOST", "h".into())]), "A=1\n\nMAIL_HOST=h\n");
    }
}
