//! What Bauxite can install in a machine, what a machine already has (`probe.sh`),
//! and what to suggest from both plus the projects folder.

use serde::Serialize;
use std::collections::HashMap;

pub const PROBE_SCRIPT: &str = include_str!("../scripts/probe.sh");
pub const INSTALL_SCRIPT: &str = include_str!("../scripts/install.sh");

/// Node majors offered, newest first. The default matches the reference machine.
pub const NODE_MAJORS: [&str; 3] = ["26", "24", "22"];
pub const NODE_DEFAULT: &str = "22";

/// Root password the database items suggest; people can change it before installing.
#[cfg(test)]
pub const DEFAULT_DB_PASSWORD: &str = "password";

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    Core,
    Language,
    Service,
    Shell,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub category: Category,
    /// Suggested on every machine when missing.
    pub essential: bool,
    /// Items that must be installed first.
    pub needs: &'static [&'static str],
    /// Install takes a version (PHP, Node).
    pub versioned: bool,
    /// Install sets a database superuser password.
    pub asks_password: bool,
}

pub const CATALOG: &[Item] = &[
    Item { id: "base", name: "Base tools", description: "git, curl, zip, build-essential, ffmpeg, htop, tmux, ripgrep, vim, gh", category: Category::Core, essential: true, needs: &[], versioned: false, asks_password: false },
    Item { id: "nginx", name: "nginx", description: "Serves your sites at <folder>.test", category: Category::Core, essential: true, needs: &[], versioned: false, asks_password: false },
    Item { id: "php", name: "PHP", description: "FPM + CLI with bcmath, curl, gd, gmp, imagick, intl, mbstring, mysql, opcache, soap, xml, zip; 512M memory, 64M uploads", category: Category::Language, essential: true, needs: &[], versioned: true, asks_password: false },
    Item { id: "composer", name: "Composer", description: "PHP dependency manager (latest, signature checked)", category: Category::Language, essential: true, needs: &["php"], versioned: false, asks_password: false },
    Item { id: "node", name: "Node.js", description: "Node + npm from NodeSource, for Vite and front-end builds", category: Category::Language, essential: true, needs: &[], versioned: true, asks_password: false },
    Item { id: "rust", name: "Rust", description: "rustup + cargo, for Laravel for Rust apps", category: Category::Language, essential: false, needs: &["base"], versioned: false, asks_password: false },
    Item { id: "redis", name: "Redis", description: "Cache, queues and sessions (server + redis-cli)", category: Category::Service, essential: false, needs: &[], versioned: false, asks_password: false },
    Item { id: "mysql", name: "MariaDB", description: "MySQL-compatible database server, root user with a password", category: Category::Service, essential: false, needs: &[], versioned: false, asks_password: true },
    Item { id: "postgres", name: "PostgreSQL", description: "PostgreSQL server, postgres user with a password", category: Category::Service, essential: false, needs: &[], versioned: false, asks_password: true },
    Item { id: "mailpit", name: "Mailpit", description: "Catches the mail your apps send so you can read it in Bauxite (SMTP on port 1025)", category: Category::Service, essential: false, needs: &[], versioned: false, asks_password: false },
    Item { id: "zsh", name: "zsh + oh-my-zsh", description: "Nicer shell with autosuggestions, as your login shell", category: Category::Shell, essential: false, needs: &[], versioned: false, asks_password: false },
];

pub fn item(id: &str) -> Option<&'static Item> {
    CATALOG.iter().find(|i| i.id == id)
}

/// `probe.sh` output, parsed.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub os: String,
    pub codename: String,
    /// Debian/Ubuntu: the install scripts use apt.
    pub supported: bool,
    /// Item id → version string; only installed items.
    pub installed: HashMap<String, String>,
    pub php_versions: Vec<String>,
    pub php_default: Option<String>,
    pub php_available: Vec<String>,
}

pub fn parse_probe(out: &str) -> Probe {
    let kv: HashMap<&str, &str> = out
        .lines()
        .filter_map(|l| l.split_once('|'))
        .map(|(k, v)| (k.trim(), v.trim()))
        .collect();
    let get = |k: &str| kv.get(k).copied().unwrap_or("");
    let words = |k: &str| get(k).split_whitespace().map(str::to_string).collect::<Vec<_>>();

    let php_versions = words("php");
    let mut installed = HashMap::new();
    for item in CATALOG {
        let value = if item.id == "php" { php_versions.join(", ") } else { get(item.id).to_string() };
        if !value.is_empty() {
            installed.insert(item.id.to_string(), value);
        }
    }
    let php_default = Some(get("php_default")).filter(|s| !s.is_empty()).map(str::to_string);
    Probe {
        os: get("os").to_string(),
        codename: get("codename").to_string(),
        supported: get("apt") == "yes",
        installed,
        php_versions,
        php_default,
        php_available: words("php_available"),
    }
}

/// What the projects folder needs, from the project kinds found in it.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ProjectNeeds {
    pub php: bool,
    pub node: bool,
    pub rust: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Installed,
    Suggested,
    Optional,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    #[serde(flatten)]
    pub item: Item,
    pub status: Status,
    pub version: Option<String>,
    /// Why it's suggested, when it is.
    pub reason: Option<String>,
    /// Needs that aren't installed yet.
    pub missing_needs: Vec<&'static str>,
    /// Versions offered for a versioned item, newest first.
    pub versions: Vec<String>,
    pub default_version: Option<String>,
}

/// PHP 8+ versions apt can install, newest first.
fn php_offer(p: &Probe) -> Vec<String> {
    // Without the sury repo apt only offers the distro's PHP; show a sane list
    // that install.sh can satisfy once it has added the repo.
    if p.php_available.len() <= 1 {
        return ["8.5", "8.4", "8.3", "8.2"].map(String::from).to_vec();
    }
    p.php_available
        .iter()
        .filter(|v| v.split('.').next().and_then(|m| m.parse::<u32>().ok()).is_some_and(|m| m >= 8))
        .cloned()
        .collect()
}

pub fn suggestions(p: &Probe, needs: ProjectNeeds) -> Vec<Entry> {
    CATALOG
        .iter()
        .map(|item| {
            let version = p.installed.get(item.id).cloned();
            let reason = match item.id {
                _ if version.is_some() => None,
                "php" | "composer" if needs.php => Some("Your projects folder has PHP projects"),
                "node" if needs.node => Some("Your projects folder has projects with package.json"),
                "rust" | "base" if needs.rust => Some("Your projects folder has Rust projects"),
                _ if item.essential => Some("Needed to serve local sites"),
                _ => None,
            };
            let status = match (&version, reason) {
                (Some(_), _) => Status::Installed,
                (None, Some(_)) => Status::Suggested,
                (None, None) => Status::Optional,
            };
            let missing_needs = item
                .needs
                .iter()
                .copied()
                .filter(|n| !p.installed.contains_key(*n))
                .collect();
            let (versions, default_version) = match item.id {
                "php" => {
                    let offer: Vec<String> =
                        php_offer(p).into_iter().filter(|v| !p.php_versions.contains(v)).collect();
                    let default = offer.first().cloned();
                    (offer, default)
                }
                "node" => (NODE_MAJORS.map(String::from).to_vec(), Some(NODE_DEFAULT.to_string())),
                _ => (vec![], None),
            };
            Entry {
                item: *item,
                status,
                version,
                reason: reason.map(str::to_string),
                missing_needs,
                versions,
                default_version,
            }
        })
        .collect()
}

/// Database passwords: 1–64 printable ASCII characters, no spaces.
pub fn valid_password(p: &str) -> bool {
    (1..=64).contains(&p.len()) && p.chars().all(|c| c.is_ascii_graphic())
}

/// Versions are passed to a shell script, so only digits and dots.
pub fn valid_version(v: &str) -> bool {
    !v.is_empty() && v.len() <= 8 && v.chars().all(|c| c.is_ascii_digit() || c == '.')
}

#[cfg(test)]
mod tests {
    use super::*;

    const OUT: &str = "os|ubuntu\ncodename|noble\napt|yes\nbase|git version 2.43.0\nnginx|1.24.0 (Ubuntu)\n\
php|8.1 8.3 8.5\nphp_default|8.3\nphp_available|8.6 8.5 8.4 8.3 8.2 8.1 8.0 7.4 5.6 \nsury|yes\n\
composer|2.11.4\nnode|v22.22.2\nrust|\nredis|7.0.15\nmysql|\npostgres|\nzsh|\n";

    #[test]
    fn parses_probe() {
        let p = parse_probe(OUT);
        assert!(p.supported);
        assert_eq!(p.os, "ubuntu");
        assert_eq!(p.php_versions, ["8.1", "8.3", "8.5"]);
        assert_eq!(p.php_default.as_deref(), Some("8.3"));
        assert_eq!(p.installed["php"], "8.1, 8.3, 8.5");
        assert_eq!(p.installed["node"], "v22.22.2");
        assert!(!p.installed.contains_key("rust"));
        assert!(!p.installed.contains_key("zsh"));
    }

    #[test]
    fn suggests_from_projects() {
        let p = parse_probe(OUT);
        let s = suggestions(&p, ProjectNeeds { php: true, node: true, rust: true });
        let by = |id: &str| s.iter().find(|e| e.item.id == id).unwrap();
        assert_eq!(by("rust").status, Status::Suggested);
        assert_eq!(by("nginx").status, Status::Installed);
        assert_eq!(by("zsh").status, Status::Optional);
        // PHP offers only what isn't installed, from PHP 8 up.
        assert_eq!(by("php").versions, ["8.6", "8.4", "8.2", "8.0"]);
        let none = suggestions(&p, ProjectNeeds::default());
        assert_eq!(none.iter().find(|e| e.item.id == "rust").unwrap().status, Status::Optional);
    }

    #[test]
    fn empty_machine() {
        let p = parse_probe("os|debian\napt|yes\n");
        let s = suggestions(&p, ProjectNeeds::default());
        let by = |id: &str| s.iter().find(|e| e.item.id == id).unwrap();
        assert_eq!(by("nginx").status, Status::Suggested);
        assert_eq!(by("composer").missing_needs, ["php"]);
        assert_eq!(by("php").versions, ["8.5", "8.4", "8.3", "8.2"]);
        assert!(!parse_probe("os|fedora\n").supported);
    }

    #[test]
    fn passwords() {
        assert!(valid_password(DEFAULT_DB_PASSWORD));
        assert!(valid_password("p@ss'w\\rd!"));
        assert!(!valid_password(""));
        assert!(!valid_password("two words"));
        assert!(!valid_password(&"x".repeat(65)));
        assert!(item("mysql").unwrap().asks_password);
        assert!(!item("php").unwrap().asks_password);
    }

    #[test]
    fn versions() {
        assert!(valid_version("8.4"));
        assert!(valid_version("24"));
        assert!(!valid_version(""));
        assert!(!valid_version("8; rm"));
    }
}
