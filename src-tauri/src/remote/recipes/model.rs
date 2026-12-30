//! What a recipe is: a form (options), and bash steps that get its values as env vars.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    Setup,
    Deploy,
    Maintain,
    Delete,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Recipe {
    pub id: String,
    pub name: String,
    pub category: Category,
    /// The system families it runs on, matched against `ID` and `ID_LIKE` in os-release.
    pub os: Vec<String>,
    pub description: String,
    /// After a successful run, a server with this login is added (or its password updated).
    pub host: Option<HostTemplate>,
    /// The app it puts on the server, so a project here can be linked to it.
    pub link: Option<LinkTemplate>,
    /// It deletes an app: the form starts by picking one from the server, and the app's
    /// name is typed before it runs.
    pub removes: Option<RemoveTemplate>,
    pub options: Vec<Opt>,
    pub steps: Vec<Step>,
}

/// Each a `{{key}}` template.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostTemplate {
    pub label: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkTemplate {
    pub repo: String,
    pub path: String,
    pub log_file: String,
    /// `when` conditions: the app runs Octane, Horizon.
    pub octane: String,
    pub horizon: String,
}

/// What's gone after a successful run, so what Bauxite keeps for it goes too.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveTemplate {
    pub path: String,
    pub user: String,
    pub db_user: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Opt {
    pub key: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub help: Option<String>,
    /// Starts a section covering this option and the ones after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    /// Shown (and required) only when met; see [`when_met`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    /// A secret, file or conditional text that may stay empty.
    #[serde(default)]
    pub optional: bool,
    /// A text that must be filled in although it has no condition.
    #[serde(default)]
    pub required: bool,
    /// Filled in by picking an app, not typed.
    #[serde(default)]
    pub hidden: bool,
    /// The value (as text) that destroys data on the server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub danger: Option<String>,
    #[serde(flatten)]
    pub kind: Kind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum Kind {
    /// A default with `{{key}}` in it is computed from other options until it's edited.
    Text {
        #[serde(default)]
        default: String,
    },
    Textarea {
        #[serde(default)]
        default: String,
    },
    /// Remembered in the Keychain per server, unless `remember` is false; `remember_by`
    /// keeps one per value of another option (the project, the database user).
    Secret {
        #[serde(default)]
        generate: bool,
        #[serde(default = "yes")]
        remember: bool,
        #[serde(default)]
        remember_by: Option<String>,
    },
    Select {
        choices: Vec<String>,
        #[serde(default)]
        default: Option<String>,
    },
    /// Joined with spaces.
    Multi {
        choices: Vec<String>,
        #[serde(default)]
        default: Vec<String>,
    },
    /// `1` when on, empty when off.
    Toggle {
        #[serde(default)]
        default: bool,
    },
    /// Local files, uploaded before the steps run. Scripts get the path of a list:
    /// `<uploaded copy>\t<path>\t<env key>` per line.
    Files {
        #[serde(default)]
        default: Vec<FileRow>,
        #[serde(default)]
        env: bool,
        /// One file, with no path or .env key; its own name stands in for the path.
        #[serde(default)]
        single: bool,
        #[serde(default, rename = "maxMB")]
        max_mb: Option<u64>,
    },
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct FileRow {
    /// The local path; empty until picked.
    pub file: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    /// The settings that shape it, in the form's order: the plan leads to them.
    #[serde(default)]
    pub options: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum Value {
    Bool(bool),
    Text(String),
    List(Vec<String>),
    Files(Vec<FileRow>),
}

pub type Values = BTreeMap<String, Value>;

/// A value as scripts see it. File rows have no text: they become a list on the server.
pub fn text(v: Option<&Value>) -> String {
    match v {
        Some(Value::Bool(true)) => "1".into(),
        Some(Value::Text(s)) => s.clone(),
        Some(Value::List(l)) => l.join(" "),
        _ => String::new(),
    }
}

/// `key` (a toggle that's on) or `key=value` (that choice is picked). No condition is always met.
pub fn when_met(when: Option<&str>, values: &Values) -> bool {
    let Some(when) = when else { return true };
    match when.split_once('=') {
        Some((k, want)) => text(values.get(k)) == want,
        None => !text(values.get(when)).is_empty(),
    }
}

/// The env var an option's value is exported as.
pub fn env_name(key: &str) -> String {
    key.to_uppercase()
}

fn filter(name: &str, v: &str) -> Option<String> {
    Some(match name {
        // the last part of a path or URL, without .git
        "basename" => {
            let v = v.trim_end_matches(|c: char| c == '/' || c.is_whitespace());
            let v = v.strip_suffix(".git").unwrap_or(v);
            v.rsplit(['/', ':']).next().unwrap_or_default().to_string()
        }
        // My-Shop -> my_shop
        "slug" => v
            .to_lowercase()
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join("_"),
        // my-shop -> My Shop
        "title" => v
            .split(|c: char| !c.is_alphanumeric())
            .filter(|p| !p.is_empty())
            .map(|p| {
                let mut c = p.chars();
                c.next().map(|f| f.to_uppercase().chain(c).collect::<String>()).unwrap_or_default()
            })
            .collect::<Vec<_>>()
            .join(" "),
        _ => return None,
    })
}

/// The `{{key|filter}}` parts of a template, as (whole, key, filters).
fn parts(t: &str) -> Vec<(&str, &str, Vec<&str>)> {
    let mut out = vec![];
    let mut rest = t;
    while let Some(i) = rest.find("{{") {
        let Some(len) = rest[i..].find("}}") else { break };
        let whole = &rest[i..i + len + 2];
        let mut inner = whole[2..whole.len() - 2].split('|');
        out.push((whole, inner.next().unwrap_or_default(), inner.collect()));
        rest = &rest[i + len + 2..];
    }
    out
}

pub fn fill(template: &str, values: &Values) -> String {
    let mut out = String::new();
    let mut rest = template;
    for (whole, key, filters) in parts(template) {
        let i = rest.find(whole).unwrap_or(0);
        out.push_str(&rest[..i]);
        let v = text(values.get(key)).trim().to_string();
        out.push_str(&filters.iter().fold(v, |v, f| filter(f, &v).unwrap_or(v)));
        rest = &rest[i + whole.len()..];
    }
    out + rest
}

impl Opt {
    /// The default is worked out from other options.
    pub fn computed(&self) -> bool {
        matches!(&self.kind, Kind::Text { default } if !parts(default).is_empty())
    }

    /// Where a secret is remembered for a server; `None` when it isn't (or can't be yet).
    pub fn slot(&self, values: &Values) -> Option<String> {
        match &self.kind {
            Kind::Secret { remember: true, remember_by: None, .. } => Some(self.key.clone()),
            Kind::Secret { remember: true, remember_by: Some(by), .. } => {
                let v = text(values.get(by));
                // the Keychain's list of accounts is split at spaces
                let v = v.split_whitespace().collect::<Vec<_>>().join("_");
                (!v.is_empty()).then(|| format!("{}@{v}", self.key))
            }
            _ => None,
        }
    }

    fn fits(&self, v: &Value) -> bool {
        match (&self.kind, v) {
            (Kind::Text { .. } | Kind::Textarea { .. } | Kind::Secret { .. }, Value::Text(_)) => true,
            (Kind::Select { choices, .. }, Value::Text(s)) => choices.contains(s),
            (Kind::Multi { choices, .. }, Value::List(l)) => l.iter().all(|x| choices.contains(x)),
            (Kind::Toggle { .. }, Value::Bool(_)) => true,
            (Kind::Files { .. }, Value::Files(_)) => true,
            // an empty JSON list reads as `List`
            (Kind::Files { .. }, Value::List(l)) => l.is_empty(),
            _ => false,
        }
    }
}

impl Recipe {
    pub fn supports(&self, os: &super::super::config::ServerOs) -> bool {
        self.os.iter().any(|want| *want == os.id || os.id_like.split_whitespace().any(|l| l == want))
    }

    /// Checks the form's values before anything reaches the server.
    pub fn check(&self, values: &Values) -> Result<(), String> {
        for key in values.keys() {
            if !self.options.iter().any(|o| o.key == *key) {
                return Err(format!("This recipe has no setting called {key}"));
            }
        }
        let mut missing = vec![];
        for o in &self.options {
            let v = values.get(&o.key);
            if let Some(v) = v {
                if !o.fits(v) {
                    return Err(format!("{} has a value it can't take", o.label));
                }
                if text(Some(v)).contains('\0') {
                    return Err(format!("{} has a character it can't take", o.label));
                }
            }
            if !when_met(o.when.as_deref(), values) {
                continue;
            }
            let empty = match (&o.kind, v) {
                (Kind::Files { single, .. }, Some(Value::Files(rows))) => {
                    let picked: Vec<_> = rows.iter().filter(|r| !r.file.is_empty()).collect();
                    if !single && picked.iter().any(|r| r.path.trim().is_empty()) {
                        return Err(format!("{}: give each file a path on the server", o.label));
                    }
                    picked.is_empty()
                }
                _ => text(v).trim().is_empty(),
            };
            let needed = match o.kind {
                Kind::Secret { .. } | Kind::Files { .. } => !o.optional,
                Kind::Text { .. } => o.required || (o.when.is_some() && !o.optional),
                _ => false,
            };
            if needed && empty {
                missing.push(o.label.as_str());
            }
        }
        if missing.is_empty() {
            Ok(())
        } else {
            Err(format!("Fill in: {}", missing.join(", ")))
        }
    }

    /// Settings that will destroy data with these values.
    pub fn dangers(&self, values: &Values) -> Vec<String> {
        self.options
            .iter()
            .filter(|o| when_met(o.when.as_deref(), values))
            .filter(|o| o.danger.as_ref().is_some_and(|d| text(values.get(&o.key)) == *d))
            .map(|o| o.label.clone())
            .collect()
    }

    /// The name to type before a recipe that deletes an app runs.
    pub fn removes_name(&self, values: &Values) -> Option<String> {
        let path = fill(&self.removes.as_ref()?.path, values);
        Some(path.trim_end_matches('/').rsplit('/').next().unwrap_or_default().to_string())
    }

    /// Mistakes in the recipe itself; the tests run it on every built-in.
    #[cfg(test)]
    pub fn problems(&self) -> Vec<String> {
        let mut out = vec![];
        let when_ok = |w: &str| {
            let (k, v) = w.split_once('=').map(|(k, v)| (k, Some(v))).unwrap_or((w, None));
            self.options.iter().find(|o| o.key == k).is_some_and(|o| match (&o.kind, v) {
                (Kind::Toggle { .. }, None) => true,
                (Kind::Select { choices, .. }, Some(v)) => choices.iter().any(|c| c == v),
                _ => false,
            })
        };
        let has = |k: &str| self.options.iter().any(|o| o.key == k);
        let template = |t: &str| parts(t).iter().all(|(_, k, fs)| has(k) && fs.iter().all(|f| filter(f, "").is_some()));
        for (i, o) in self.options.iter().enumerate() {
            if !o.key.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') || o.key.starts_with(|c: char| c.is_ascii_digit()) {
                out.push(format!("bad key {}", o.key));
            }
            if self.options[..i].iter().any(|p| p.key == o.key) {
                out.push(format!("{} is there twice", o.key));
            }
            if let Some(w) = &o.when {
                if !when_ok(w) {
                    out.push(format!("{}: when {w}", o.key));
                }
            }
            match &o.kind {
                // {{name}}-style placeholders in long texts belong to the script
                Kind::Text { default } if !template(default) => out.push(format!("{}: default {default}", o.key)),
                Kind::Secret { remember_by: Some(by), .. } if !has(by) => out.push(format!("{}: rememberBy {by}", o.key)),
                Kind::Select { choices, default: Some(d) } if !choices.contains(d) => out.push(format!("{}: default {d}", o.key)),
                _ => {}
            }
        }
        for s in &self.steps {
            if s.when.as_deref().is_some_and(|w| !when_ok(w)) {
                out.push(format!("step {}: when", s.id));
            }
            for k in s.options.iter().filter(|k| !has(k)) {
                out.push(format!("step {}: option {k}", s.id));
            }
            // a step that's off must lead to something on the form: the setting that turns it on
            let switch = s.when.as_deref().map(|w| w.split('=').next().unwrap_or(w));
            if switch.is_some_and(|k| !s.options.iter().any(|o| o == k)) {
                out.push(format!("step {}: options without its when", s.id));
            }
        }
        if let Some(h) = &self.host {
            if ![&h.label, &h.username, &h.password].into_iter().all(|t| template(t)) {
                out.push("host template".into());
            }
        }
        if let Some(l) = &self.link {
            if !template(&l.repo) || !template(&l.path) || !when_ok(&l.octane) || !when_ok(&l.horizon) {
                out.push("link template".into());
            }
        }
        if let Some(r) = &self.removes {
            if ![&r.path, &r.user, &r.db_user].into_iter().all(|t| template(t)) {
                out.push("removes template".into());
            }
        }
        out
    }
}
