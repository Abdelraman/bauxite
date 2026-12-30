//! Recipes: forms and bash steps that set up a remote server as root.
//!
//! A run has an SSH connection of its own and lives here, not in the page that started it:
//! the UI reads where it stands ([`Recipes::snapshot`]) and follows from there.

pub mod catalog;
pub mod delete;
pub mod history;
pub mod model;
pub mod root;
mod run;
mod trace;

pub use run::{repo_slug, Event, Preflight, Recipes, Snapshot, Start};

use super::config;

/// The Keychain account of a remembered recipe secret.
pub fn secret_account(server_id: &str, slot: &str) -> String {
    format!("{server_id}|recipe|{slot}")
}

/// The slots remembered for a server (names only).
pub fn saved_slots(server_id: &str) -> Vec<String> {
    let prefix = secret_account(server_id, "");
    config::accounts(&prefix).into_iter().map(|a| a[prefix.len()..].to_string()).collect()
}

/// Forgets everything kept for a deleted server.
pub fn forget_server(config_dir: &std::path::Path, server_id: &str) {
    for a in config::accounts(&format!("{server_id}|")) {
        let _ = config::delete_secret(&a);
    }
    history::clear(config_dir, server_id);
}
