//! OrbStack detection and machine management, through the `orb` / `orbctl` CLIs.
//!
//! A GUI app launched from Finder doesn't inherit the login shell's PATH, so the
//! binaries are looked up at their known install locations first.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

const APP_PATH: &str = "/Applications/OrbStack.app";
const APP_BIN_DIR: &str = "/Applications/OrbStack.app/Contents/MacOS/bin";
const BREW_PATHS: [&str; 2] = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"];
pub const DOWNLOAD_URL: &str = "https://orbstack.dev/download";

/// What the app knows about OrbStack on this Mac.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OrbStatus {
    /// `OrbStack.app` or the `orb` CLI was found.
    pub installed: bool,
    pub app_present: bool,
    pub cli_path: Option<String>,
    pub version: Option<String>,
    /// The OrbStack engine is running (`orbctl status` says "Running").
    pub running: bool,
    /// Homebrew is available, so OrbStack can be installed with it.
    pub brew_path: Option<String>,
}

/// One OrbStack Linux machine, flattened from `orb list -f json`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub state: String,
    pub distro: String,
    pub distro_version: String,
    pub arch: String,
    pub pretty_name: Option<String>,
    pub username: Option<String>,
}

#[derive(Deserialize)]
struct RawMachine {
    #[serde(default)]
    id: String,
    name: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    image: RawImage,
    #[serde(default)]
    config: RawConfig,
    #[serde(default)]
    os_release: Option<RawOsRelease>,
}

#[derive(Deserialize, Default)]
struct RawImage {
    #[serde(default)]
    distro: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    arch: String,
}

#[derive(Deserialize, Default)]
struct RawConfig {
    default_username: Option<String>,
}

#[derive(Deserialize)]
struct RawOsRelease {
    pretty_name: Option<String>,
}

fn first_existing<'a>(paths: impl IntoIterator<Item = &'a str>) -> Option<PathBuf> {
    paths
        .into_iter()
        .map(PathBuf::from)
        .find(|p| p.exists())
}

fn home_bin(name: &str) -> Option<String> {
    std::env::var("HOME")
        .ok()
        .map(|h| format!("{h}/.orbstack/bin/{name}"))
}

/// Finds an OrbStack CLI (`orb` or `orbctl`).
fn find_cli(name: &str) -> Option<PathBuf> {
    let candidates = [
        format!("/usr/local/bin/{name}"),
        format!("/opt/homebrew/bin/{name}"),
        format!("{APP_BIN_DIR}/{name}"),
    ];
    let home = home_bin(name);
    first_existing(
        candidates
            .iter()
            .map(String::as_str)
            .chain(home.as_deref()),
    )
}

fn run(bin: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new(bin)
        .args(args)
        .output()
        .map_err(|e| format!("{} {}: {e}", bin.display(), args.join(" ")))?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() {
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let msg = if stderr.trim().is_empty() { stdout.trim().to_string() } else { stderr.trim().to_string() };
        Err(format!("{} {} failed: {msg}", bin.display(), args.join(" ")))
    }
}

pub fn orb() -> Result<PathBuf, String> {
    find_cli("orb").ok_or_else(|| "OrbStack CLI (orb) not found".to_string())
}

fn orbctl() -> Result<PathBuf, String> {
    find_cli("orbctl").ok_or_else(|| "OrbStack CLI (orbctl) not found".to_string())
}

/// `orb version` prints "Version: 2.2.5 (2020500)" on its first line.
pub fn parse_version(output: &str) -> Option<String> {
    output.lines().find_map(|l| {
        let rest = l.trim().strip_prefix("Version:")?;
        rest.split_whitespace().next().map(str::to_string)
    })
}

/// `orbctl status` prints "Running", "Stopped", …
pub fn parse_running(output: &str) -> bool {
    output.trim().eq_ignore_ascii_case("running")
}

pub fn parse_machines(json: &str) -> Result<Vec<Machine>, String> {
    let raw: Vec<RawMachine> =
        serde_json::from_str(json).map_err(|e| format!("can't read `orb list` output: {e}"))?;
    Ok(raw
        .into_iter()
        .map(|m| Machine {
            id: m.id,
            name: m.name,
            state: m.state,
            distro: m.image.distro,
            distro_version: m.image.version,
            arch: m.image.arch,
            pretty_name: m.os_release.and_then(|o| o.pretty_name),
            username: m.config.default_username,
        })
        .collect())
}

pub fn detect() -> OrbStatus {
    let app_present = Path::new(APP_PATH).exists();
    let cli = find_cli("orb");
    let version = cli
        .as_deref()
        .and_then(|p| run(p, &["version"]).ok())
        .and_then(|o| parse_version(&o));
    let running = find_cli("orbctl")
        .and_then(|p| run(&p, &["status"]).ok())
        .is_some_and(|o| parse_running(&o));
    OrbStatus {
        installed: app_present || cli.is_some(),
        app_present,
        cli_path: cli.map(|p| p.display().to_string()),
        version,
        running,
        brew_path: first_existing(BREW_PATHS).map(|p| p.display().to_string()),
    }
}

pub fn list_machines() -> Result<Vec<Machine>, String> {
    parse_machines(&run(&orb()?, &["list", "-f", "json"])?)
}

/// Machine names: what `orb create` accepts, and nothing a shell could misread.
pub fn valid_machine_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric())
        && name.len() <= 63
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

pub fn checked(name: &str) -> Result<&str, String> {
    if valid_machine_name(name) { Ok(name) } else { Err(format!("invalid machine name: {name:?}")) }
}

pub fn start_engine() -> Result<(), String> {
    run(&orbctl()?, &["start"]).map(|_| ())
}

pub fn start_machine(name: &str) -> Result<(), String> {
    run(&orb()?, &["start", checked(name)?]).map(|_| ())
}

pub fn stop_machine(name: &str) -> Result<(), String> {
    run(&orb()?, &["stop", checked(name)?]).map(|_| ())
}

/// Stops and deletes a machine with everything in it (`orb delete -f`).
pub fn delete_machine(name: &str) -> Result<(), String> {
    run(&orb()?, &["delete", "-f", checked(name)?]).map(|_| ())
}

/// One release of a distro, as `orb create` accepts it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DistroVersion {
    /// Passed as `DISTRO:VALUE` (e.g. "noble", "12", "edge").
    pub value: String,
    /// Shown to people (e.g. "24.04 (noble)").
    pub label: String,
    /// OrbStack's default for this distro.
    pub default: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Distro {
    pub name: String,
    pub versions: Vec<DistroVersion>,
    /// Bauxite can install tools on it (apt-based).
    pub tools_supported: bool,
}

/// Parses the "Supported distros:" block of `orb create --help`:
/// `  ubuntu: jammy/22.04, noble/24.04, resolute/26.04 (default)`.
/// Ubuntu and Debian come first (Bauxite's tools need apt), then OrbStack's order.
pub fn parse_distros(help: &str) -> Vec<Distro> {
    let mut out = vec![];
    let mut inside = false;
    for line in help.lines() {
        if line.trim_start().starts_with("Supported distros") {
            inside = true;
            continue;
        }
        if !inside {
            continue;
        }
        let Some((name, list)) = line.trim().split_once(':') else { break };
        if !line.starts_with(' ') || name.contains(' ') {
            break;
        }
        let versions = list
            .split(',')
            .filter_map(|v| {
                let v = v.trim();
                let (v, default) = match v.strip_suffix("(default)") {
                    Some(rest) => (rest.trim(), true),
                    None => (v, false),
                };
                if v.is_empty() {
                    return None;
                }
                let label = match v.split_once('/') {
                    Some((code, num)) => format!("{num} ({code})"),
                    None => v.to_string(),
                };
                let value = v.split('/').next().unwrap_or(v).to_string();
                Some(DistroVersion { value, label, default })
            })
            .collect();
        out.push(Distro {
            tools_supported: matches!(name, "ubuntu" | "debian"),
            name: name.to_string(),
            versions,
        });
    }
    out.sort_by_key(|d| match d.name.as_str() {
        "ubuntu" => 0,
        "debian" => 1,
        _ => 2,
    });
    out
}

pub fn distros() -> Result<Vec<Distro>, String> {
    let list = parse_distros(&run(&orb()?, &["create", "--help"])?);
    if list.is_empty() { Err("can't read the distro list from `orb create --help`".into()) } else { Ok(list) }
}

/// Creates a machine, handing over `orb create`'s progress line by line.
pub fn create_machine(
    distro: &str,
    version: Option<&str>,
    name: &str,
    on_line: impl FnMut(String),
) -> Result<(), String> {
    let list = distros()?;
    let d = list
        .iter()
        .find(|d| d.name == distro)
        .ok_or_else(|| format!("unsupported distro: {distro:?}"))?;
    let image = match version {
        Some(v) if d.versions.iter().any(|x| x.value == v) => format!("{distro}:{v}"),
        Some(v) => return Err(format!("{distro} has no version {v:?}")),
        None => distro.to_string(),
    };
    stream(&orb()?, &["create", &image, checked(name)?], on_line)
}

/// Where a macOS path lives inside an OrbStack machine: the Mac is mounted at
/// `/mnt/mac`, which is also how orb-dev's nginx reaches the sites.
pub fn machine_path(mac_path: &str) -> String {
    if mac_path.starts_with("/mnt/mac/") {
        mac_path.to_string()
    } else {
        format!("/mnt/mac{mac_path}")
    }
}

/// Runs a bash script in a machine as its default user; returns stdout.
pub fn run_script(machine: &str, script: &str, args: &[&str]) -> Result<String, String> {
    let mut all = vec!["-m", checked(machine)?, "bash", "-c", script, "bauxite"];
    all.extend_from_slice(args);
    run(&orb()?, &all)
}

/// Strips ANSI escape sequences (colors, cursor moves) from a line of CLI output.
pub fn clean_line(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
        } else if !c.is_control() || c == '\t' {
            out.push(c);
        }
    }
    out.trim_end().to_string()
}

/// Runs a program with stdout and stderr merged, handing over each non-empty
/// line (split on \n and on \r, which progress bars use). On failure the
/// error carries the last lines of output.
fn stream(bin: &Path, args: &[&str], mut on_line: impl FnMut(String)) -> Result<(), String> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = Command::new("/bin/sh")
        .arg("-c")
        .arg("exec \"$0\" \"$@\" 2>&1")
        .arg(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("can't start {}: {e}", bin.display()))?;
    let mut tail: Vec<String> = vec![];
    if let Some(mut out) = child.stdout.take() {
        let mut buf = [0u8; 4096];
        let mut pending: Vec<u8> = vec![];
        let mut emit = |bytes: &[u8], tail: &mut Vec<String>| {
            let line = clean_line(&String::from_utf8_lossy(bytes));
            if !line.trim().is_empty() {
                tail.push(line.clone());
                if tail.len() > 6 {
                    tail.remove(0);
                }
                on_line(line);
            }
        };
        while let Ok(n) = out.read(&mut buf) {
            if n == 0 {
                break;
            }
            for &b in &buf[..n] {
                if b == b'\n' || b == b'\r' {
                    emit(&pending, &mut tail);
                    pending.clear();
                } else {
                    pending.push(b);
                }
            }
        }
        emit(&pending, &mut tail);
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        let last = tail.last().cloned().unwrap_or_else(|| format!("exited with {status}"));
        Err(last)
    }
}

/// Like `run_script`, with stdout and stderr merged and handed over line by line.
pub fn stream_script(
    machine: &str,
    script: &str,
    args: &[&str],
    on_line: impl FnMut(String),
) -> Result<(), String> {
    // Merge inside the machine too, so stdout and stderr keep their order.
    let merged = format!("exec 2>&1\n{script}");
    let mut all = vec!["-m", checked(machine)?, "bash", "-c", &merged, "bauxite"];
    all.extend_from_slice(args);
    stream(&orb()?, &all, on_line)
}

/// `brew install --cask orbstack`. Returns the combined output.
pub fn install_with_brew() -> Result<String, String> {
    let brew = first_existing(BREW_PATHS).ok_or("Homebrew not found")?;
    run(&brew, &["install", "--cask", "orbstack"])
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST_JSON: &str = r#"[
      {
        "id": "01JJ5E9WCBNK4QPXFN0EGG28BV",
        "name": "ubuntu",
        "image": { "distro": "ubuntu", "version": "noble", "arch": "arm64", "variant": "default" },
        "config": { "isolated": false, "forward_ssh_agent": true, "isolate_network": false,
                    "default_username": "dev", "http_port": 0, "https_port": 0 },
        "os_release": { "name": "Ubuntu", "version_id": "24.04", "pretty_name": "Ubuntu 24.04.1 LTS" },
        "builtin": false,
        "state": "running"
      },
      { "name": "bare", "state": "stopped" }
    ]"#;

    #[test]
    fn parses_machines() {
        let m = parse_machines(LIST_JSON).unwrap();
        assert_eq!(m.len(), 2);
        assert_eq!(m[0].name, "ubuntu");
        assert_eq!(m[0].state, "running");
        assert_eq!(m[0].distro_version, "noble");
        assert_eq!(m[0].arch, "arm64");
        assert_eq!(m[0].pretty_name.as_deref(), Some("Ubuntu 24.04.1 LTS"));
        assert_eq!(m[0].username.as_deref(), Some("dev"));
        assert_eq!(m[1].distro, "");
        assert_eq!(m[1].pretty_name, None);
    }

    #[test]
    fn empty_and_bad_lists() {
        assert!(parse_machines("[]").unwrap().is_empty());
        assert!(parse_machines("not json").is_err());
    }

    #[test]
    fn parses_version() {
        let out = "Version: 2.2.5 (2020500)\nCommit: bf84232 (v2.2.5)\n";
        assert_eq!(parse_version(out).as_deref(), Some("2.2.5"));
        assert_eq!(parse_version("garbage"), None);
    }

    #[test]
    fn parses_status() {
        assert!(parse_running("Running\n"));
        assert!(!parse_running("Stopped\n"));
        assert!(!parse_running(""));
    }

    const CREATE_HELP: &str = "Create a new machine.\n\nSupported distros:\n  alpine: edge, 3.22, 3.23 (default)\n  arch: current (default)\n  debian: bullseye/11, bookworm/12 (default), trixie/13\n  ubuntu: jammy/22.04, noble/24.04, resolute/26.04 (default)\nSupported CPU architectures: arm64  amd64\n\nUsage:\n  orb create [flags] DISTRO[:VERSION] [MACHINE_NAME]\n";

    #[test]
    fn parses_distros() {
        let d = parse_distros(CREATE_HELP);
        let names: Vec<_> = d.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["ubuntu", "debian", "alpine", "arch"]);
        let u = &d[0];
        assert!(u.tools_supported);
        assert_eq!(u.versions.len(), 3);
        assert_eq!(u.versions[1].value, "noble");
        assert_eq!(u.versions[1].label, "24.04 (noble)");
        assert!(u.versions[2].default && !u.versions[1].default);
        assert_eq!(d[2].versions[0].value, "edge");
        assert!(d[2].versions[2].default);
        assert!(!d[3].tools_supported);
        assert!(parse_distros("nothing here").is_empty());
    }

    #[test]
    fn machine_paths() {
        assert_eq!(machine_path("/Users/me/www/dine"), "/mnt/mac/Users/me/www/dine");
        assert_eq!(machine_path("/mnt/mac/Users/me/www/dine"), "/mnt/mac/Users/me/www/dine");
    }

    #[test]
    fn cleans_lines() {
        assert_eq!(clean_line("\x1b[32mDone\x1b[0m  "), "Done");
        assert_eq!(clean_line("a\tb\x07"), "a\tb");
    }

    #[test]
    fn machine_names() {
        assert!(valid_machine_name("ubuntu"));
        assert!(valid_machine_name("dev-box_2"));
        assert!(!valid_machine_name(""));
        assert!(!valid_machine_name("-rf"));
        assert!(!valid_machine_name("a b"));
        assert!(!valid_machine_name("x;rm"));
    }
}

/// Against the real OrbStack on this Mac: `cargo test -- --ignored --nocapture`.
#[cfg(test)]
mod live {
    #[test]
    #[ignore]
    fn detect_and_list() {
        let s = super::detect();
        println!("{s:#?}");
        if s.installed && s.running {
            println!("{:#?}", super::list_machines().unwrap());
        }
        if s.installed {
            for d in super::distros().unwrap() {
                let v: Vec<_> = d.versions.iter().map(|v| format!("{}{}", v.label, if v.default { "*" } else { "" })).collect();
                println!("distro {} tools={} {:?}", d.name, d.tools_supported, v);
            }
        }
    }
}
