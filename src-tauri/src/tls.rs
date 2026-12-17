//! HTTPS for `.test`: Bauxite's own certificate authority, trusted in the login
//! keychain, and one certificate that names every site (`<host>.test` and
//! `*.<host>.test`), rebuilt whenever the list of sites changes.
//!
//! Browsers refuse a bare `*.test` wildcard (it would cover a whole TLD), which
//! is why the site certificate lists the folders one by one.
//!
//! Files live in `<app config>/tls/`: `ca.crt`, `ca.key`, `sites.crt`,
//! `sites.key` and `sites.list` (the hosts the certificate was made for).

use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose,
};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use time::{Duration, OffsetDateTime};

pub const CA_NAME: &str = "Bauxite Local CA";
/// macOS rejects TLS certificates valid for more than 825 days, even from a private CA.
const SITE_DAYS: i64 = 820;
/// Rebuild the site certificate once it's this old.
const RENEW_AFTER_DAYS: u64 = 700;

pub struct Paths {
    pub dir: PathBuf,
}

impl Paths {
    pub fn new(config_dir: &Path) -> Self {
        Paths { dir: config_dir.join("tls") }
    }
    pub fn ca_crt(&self) -> PathBuf {
        self.dir.join("ca.crt")
    }
    pub fn ca_key(&self) -> PathBuf {
        self.dir.join("ca.key")
    }
    pub fn site_crt(&self) -> PathBuf {
        self.dir.join("sites.crt")
    }
    pub fn site_key(&self) -> PathBuf {
        self.dir.join("sites.key")
    }
    fn site_list(&self) -> PathBuf {
        self.dir.join("sites.list")
    }
}

fn write_private(path: &Path, text: &str) -> Result<(), String> {
    fs::write(path, text).map_err(|e| format!("{}: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())
}

fn ca_params() -> CertificateParams {
    let mut p = CertificateParams::new(Vec::<String>::new()).expect("no names");
    p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    p.distinguished_name.push(DnType::CommonName, CA_NAME);
    p.distinguished_name.push(DnType::OrganizationName, "Bauxite");
    p.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign, KeyUsagePurpose::DigitalSignature];
    let now = OffsetDateTime::now_utc();
    p.not_before = now - Duration::days(1);
    p.not_after = now + Duration::days(3650);
    p
}

/// Makes the CA once. `Ok(true)` when it was just created.
pub fn ensure_ca(paths: &Paths) -> Result<bool, String> {
    if paths.ca_crt().exists() && paths.ca_key().exists() {
        return Ok(false);
    }
    fs::create_dir_all(&paths.dir).map_err(|e| e.to_string())?;
    let key = KeyPair::generate().map_err(|e| e.to_string())?;
    let cert = ca_params().self_signed(&key).map_err(|e| e.to_string())?;
    write_private(&paths.ca_key(), &key.serialize_pem())?;
    fs::write(paths.ca_crt(), cert.pem()).map_err(|e| e.to_string())?;
    // A new CA invalidates the old site certificate.
    let _ = fs::remove_file(paths.site_list());
    Ok(true)
}

/// The names one host needs: itself and its subdomains.
pub fn names_for(hosts: &[String]) -> Vec<String> {
    hosts.iter().flat_map(|h| [h.clone(), format!("*.{h}")]).collect()
}

/// The `sites.list` text for a set of hosts (sorted, one per line).
fn list_text(hosts: &[String]) -> String {
    let mut h = hosts.to_vec();
    h.sort();
    h.dedup();
    h.join("\n")
}

fn site_is_current(paths: &Paths, hosts: &[String]) -> bool {
    let fresh = fs::metadata(paths.site_crt())
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age.as_secs() < RENEW_AFTER_DAYS * 86400);
    fresh && paths.site_key().exists() && fs::read_to_string(paths.site_list()).ok().as_deref() == Some(&list_text(hosts))
}

/// Signs a certificate for `hosts` (`dine.test`, …) unless the current one
/// already covers exactly them. `Ok(true)` when it was rebuilt.
pub fn ensure_site_cert(paths: &Paths, hosts: &[String]) -> Result<bool, String> {
    ensure_ca(paths)?;
    if site_is_current(paths, hosts) {
        return Ok(false);
    }
    let ca_key = KeyPair::from_pem(&fs::read_to_string(paths.ca_key()).map_err(|e| e.to_string())?)
        .map_err(|e| format!("CA key: {e}"))?;
    let ca_pem = fs::read_to_string(paths.ca_crt()).map_err(|e| e.to_string())?;
    let issuer = Issuer::from_ca_cert_pem(&ca_pem, ca_key).map_err(|e| format!("CA certificate: {e}"))?;

    // A certificate needs at least one name; `bauxite.test` keeps it valid with no sites yet.
    let mut names = names_for(hosts);
    if names.is_empty() {
        names.push("bauxite.test".into());
    }
    let mut p = CertificateParams::new(names).map_err(|e| e.to_string())?;
    p.distinguished_name.push(DnType::CommonName, "Bauxite sites");
    p.distinguished_name.push(DnType::OrganizationName, "Bauxite");
    p.key_usages = vec![KeyUsagePurpose::DigitalSignature, KeyUsagePurpose::KeyEncipherment];
    p.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    p.use_authority_key_identifier_extension = true;
    let now = OffsetDateTime::now_utc();
    p.not_before = now - Duration::days(1);
    p.not_after = now + Duration::days(SITE_DAYS);
    let key = KeyPair::generate().map_err(|e| e.to_string())?;
    let cert = p.signed_by(&key, &issuer).map_err(|e| e.to_string())?;

    write_private(&paths.site_key(), &key.serialize_pem())?;
    fs::write(paths.site_crt(), cert.pem()).map_err(|e| e.to_string())?;
    fs::write(paths.site_list(), list_text(hosts)).map_err(|e| e.to_string())?;
    Ok(true)
}

fn login_keychain() -> Result<String, String> {
    let home = std::env::var("HOME").map_err(|_| "HOME isn't set")?;
    Ok(format!("{home}/Library/Keychains/login.keychain-db"))
}

/// Whether macOS trusts certificates signed by the CA for TLS.
pub fn is_trusted(paths: &Paths) -> bool {
    paths.site_crt().exists()
        && Command::new("/usr/bin/security")
            .args(["verify-cert", "-q", "-p", "ssl", "-c"])
            .arg(paths.site_crt())
            .output()
            .is_ok_and(|o| o.status.success())
}

/// Adds the CA to the login keychain as a trusted root. macOS asks for the
/// user's password in its own dialog; no admin rights are needed.
pub fn trust(paths: &Paths) -> Result<(), String> {
    let out = Command::new("/usr/bin/security")
        .args(["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-p", "basic", "-k", &login_keychain()?])
        .arg(paths.ca_crt())
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.contains("authorization") || err.contains("canceled") {
            "Trusting the certificate was cancelled".into()
        } else {
            format!("Couldn't trust the Bauxite CA: {err}")
        })
    }
}

/// SHA-256 of a file, hex, for checking the machine sees the same bytes.
pub fn sha256_file(path: &Path) -> Result<String, String> {
    let out = Command::new("/usr/bin/shasum")
        .args(["-a", "256"])
        .arg(path)
        .output()
        .map_err(|e| e.to_string())?;
    String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .next()
        .map(str::to_string)
        .ok_or_else(|| format!("can't hash {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("bauxite-tls-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn ca_and_site_cert() {
        let root = tmp();
        let paths = Paths::new(&root);
        assert!(ensure_ca(&paths).unwrap());
        assert!(!ensure_ca(&paths).unwrap(), "made once");
        let mode = fs::metadata(paths.ca_key()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let hosts = vec!["dine.test".to_string(), "bil.test".to_string()];
        assert!(ensure_site_cert(&paths, &hosts).unwrap());
        assert!(!ensure_site_cert(&paths, &hosts).unwrap(), "same hosts: kept");
        let reordered = vec!["bil.test".to_string(), "dine.test".to_string()];
        assert!(!ensure_site_cert(&paths, &reordered).unwrap(), "order doesn't matter");
        let more = vec!["bil.test".to_string(), "dine.test".to_string(), "fur.test".to_string()];
        assert!(ensure_site_cert(&paths, &more).unwrap(), "new folder: rebuilt");

        // openssl confirms the chain and the names.
        let verify = Command::new("openssl")
            .args(["verify", "-CAfile"])
            .arg(paths.ca_crt())
            .arg(paths.site_crt())
            .output()
            .unwrap();
        assert!(verify.status.success(), "{}", String::from_utf8_lossy(&verify.stderr));
        let text = Command::new("openssl").args(["x509", "-noout", "-text", "-in"]).arg(paths.site_crt()).output().unwrap();
        let text = String::from_utf8_lossy(&text.stdout);
        assert!(text.contains("DNS:fur.test") && text.contains("DNS:*.fur.test"), "{text}");
        assert!(text.contains("TLS Web Server Authentication"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn empty_site_list_still_valid() {
        let root = tmp();
        let paths = Paths::new(&root);
        assert!(ensure_site_cert(&paths, &[]).unwrap());
        assert!(paths.site_crt().exists());
        let _ = fs::remove_dir_all(root);
    }
}
