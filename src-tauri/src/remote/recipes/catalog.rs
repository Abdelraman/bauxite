//! The recipes that ship with Bauxite, from `src-tauri/recipes/`.
//!
//! `<id>/recipe.json` is the form and the list of steps; `<id>/steps/<step>.sh` is each
//! step's bash. A recipe that deletes an app also has `<id>/apps.sh`, which lists them. A line `# @include <name>` stands for `lib/<name>.sh`.
//!
//! Many of the files and markers these scripts leave on a server are named after Termy,
//! where they come from. They must stay: servers set up from Termy have them already, and
//! the scripts find their own earlier work by those names.

use super::model::Recipe;
use std::sync::OnceLock;

static FILES: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/recipe_files.rs"));

/// In the order they're listed.
const ORDER: [&str; 5] = ["lemp", "laravel", "db-import", "php-update", "laravel-delete"];

fn file(path: &str) -> Option<&'static str> {
    FILES.iter().find(|(p, _)| *p == path).map(|(_, t)| t.strip_suffix('\n').unwrap_or(t))
}

pub fn all() -> &'static [Recipe] {
    static R: OnceLock<Vec<Recipe>> = OnceLock::new();
    R.get_or_init(|| {
        ORDER
            .iter()
            .map(|id| {
                let json = file(&format!("{id}/recipe.json")).unwrap_or_else(|| panic!("no recipe {id}"));
                serde_json::from_str(json).unwrap_or_else(|e| panic!("recipe {id}: {e}"))
            })
            .collect()
    })
}

pub fn find(id: &str) -> Result<&'static Recipe, String> {
    all().iter().find(|r| r.id == id).ok_or_else(|| "That recipe doesn't exist".into())
}

fn compose(text: &str) -> Result<String, String> {
    let mut out = vec![];
    for line in text.split('\n') {
        match line.strip_prefix("# @include ") {
            Some(name) => out.push(compose(file(&format!("lib/{name}.sh")).ok_or_else(|| format!("No shared script {name}"))?)?),
            None => out.push(line.to_string()),
        }
    }
    Ok(out.join("\n"))
}

/// A step's full script, shared parts included.
pub fn script(recipe: &str, step: &str) -> Result<String, String> {
    compose(file(&format!("{recipe}/steps/{step}.sh")).ok_or("That step doesn't exist")?)
}

/// The script that lists the apps a recipe can delete.
pub fn apps_script(recipe: &str) -> Result<String, String> {
    compose(file(&format!("{recipe}/apps.sh")).ok_or("This recipe has no apps to list")?)
}

/// A step's script to read: its own lines, with the shared parts left as a note.
pub fn own_script(recipe: &str, step: &str) -> Result<String, String> {
    let own = file(&format!("{recipe}/steps/{step}.sh")).ok_or("That step doesn't exist")?;
    // a step that is only shared parts shows them
    if own.lines().all(|l| l.starts_with("# @include ")) {
        return script(recipe, step);
    }
    Ok(own.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_ins_are_sound() {
        for r in all() {
            assert_eq!(r.problems(), Vec::<String>::new(), "{}", r.id);
            for s in &r.steps {
                let text = script(&r.id, &s.id).unwrap();
                assert!(!text.contains("# @include"), "{}/{}", r.id, s.id);
                assert!(!text.trim().is_empty());
            }
        }
    }

    #[test]
    fn every_file_is_used() {
        for (path, _) in FILES {
            let used = match path.split('/').collect::<Vec<_>>()[..] {
                ["lib", f] => {
                    let line = format!("# @include {}", f.trim_end_matches(".sh"));
                    FILES.iter().any(|(_, t)| t.lines().any(|l| l == line))
                }
                [id, "recipe.json"] => ORDER.contains(&id),
                [id, "apps.sh"] => find(id).unwrap().removes.is_some(),
                [id, "steps", f] => find(id).unwrap().steps.iter().any(|s| format!("{}.sh", s.id) == f),
                _ => false,
            };
            assert!(used, "{path}");
        }
    }

    /// Without it a dump can run shell commands on the server (`\\! …`).
    #[test]
    fn imports_run_no_client_commands() {
        let texts = FILES.iter().map(|(_, t)| *t).chain([include_str!("../db/dump.rs")]);
        let clients: Vec<_> = texts.flat_map(str::lines).filter(|l| l.trim_start().starts_with("db_client() {")).collect();
        assert_eq!(clients.len(), 3);
        assert!(clients.iter().all(|l| l.contains("--binary-mode")), "{clients:?}");
    }

    /// Bash itself reads every composed step. macOS ships 3.2, which these scripts still parse in.
    #[test]
    fn scripts_parse() {
        use std::io::Write;
        for r in all() {
            let steps = r.steps.iter().map(|s| (s.id.as_str(), script(&r.id, &s.id).unwrap()));
            let apps = r.removes.iter().map(|_| ("apps", apps_script(&r.id).unwrap()));
            for (id, text) in steps.chain(apps) {
                let mut c = std::process::Command::new("bash")
                    .args(["-n"])
                    .stdin(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .unwrap();
                c.stdin.take().unwrap().write_all(text.as_bytes()).unwrap();
                let out = c.wait_with_output().unwrap();
                assert!(out.status.success(), "{}/{id}: {}", r.id, String::from_utf8_lossy(&out.stderr));
            }
        }
    }

    /// What runs as the project's user is the project's own code: it gets none of the secrets
    /// (only git, which fetches with it, gets the GitHub token).
    #[test]
    fn project_code_gets_no_secrets() {
        use super::super::model::{env_name, Kind};
        let r = find("laravel").unwrap();
        let mut seen = 0;
        for s in &r.steps {
            for line in script(&r.id, &s.id).unwrap().lines().filter(|l| l.contains("runuser -u \"$OWNER\"")) {
                seen += 1;
                for o in r.options.iter().filter(|o| matches!(o.kind, Kind::Secret { .. })) {
                    let name = env_name(&o.key);
                    let git = name == "GITHUB_TOKEN" && line.contains("-- git ");
                    assert!(git || line.contains(&format!("-u {name} ")), "{}: {name} reaches {line}", s.id);
                }
            }
        }
        assert!(seen > 1);
    }
}
