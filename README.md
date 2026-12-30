# Bauxite

Herd-style local development on OrbStack: a macOS desktop app (Tauri 2: Rust core, React + TS UI).
See [PLAN.md](PLAN.md) for the roadmap.

## What works now

- Finds OrbStack (`OrbStack.app`, `orb`/`orbctl` at their install paths), its version and whether it's running.
- Not installed: install with Homebrew (`brew install --cask orbstack`) or open the download page; the screen moves on once it's found.
- Stopped: start it.
- Running: lists machines (`orb list -f json`) with start/stop, and creates a new one (`orb create`).
- **Manage** a machine: `scripts/probe.sh` reports what's installed (nginx, PHP versions, Composer, Node, Rust,
  Redis, MySQL/MariaDB, PostgreSQL, zsh); the catalog marks each item installed / suggested / optional, with
  suggestions from the projects folder (Laravel/PHP → PHP + Composer, `package.json` → Node, `Cargo.toml` → Rust).
  Install runs `scripts/install.sh <item> [version]` in the machine and streams its output. Ubuntu/Debian only.
- **Projects**: choose any folder (default `~/www`); each subfolder is listed with its kind and its future `.test` host.
  Settings live in the app config folder (`settings.json`).

- **Local domains** (Settings → Local domains → Set up): every folder in the projects folder opens at
  `https://<folder>.test`, with no orb-dev, dnsmasq or Homebrew:
  - DNS: `bauxite --dns` (a LaunchAgent, `dev.bauxite.dns`) answers `*.test` → 127.0.0.1 on port 5399, and
    `/etc/resolver/test` points macOS at it. OrbStack forwards the machine's 80/443 to 127.0.0.1.
  - HTTPS: Bauxite's own CA (`<app config>/tls/`), trusted in the login keychain and in the machine; one
    certificate lists every folder (`x.test` + `*.x.test`) and is rebuilt when folders are added or removed.
  - nginx: `/etc/nginx/sites-available/bauxite` maps `<folder>.test` → `<folder>/public` (or the folder), with
    the machine's default PHP. Sites with their own nginx file keep priority. orb-dev's `wildcard.test` is disabled.
  - The card shows the whole chain as checks; Fix re-runs only the broken steps.
- **Recipes**: set up a remote server (PHP + Nginx + MariaDB), deploy a Laravel app from GitHub, import a database dump,
  update PHP to its latest patch, or delete a Laravel app with everything that belongs to it (backed up on the server first). From the sidebar, or **Run recipe** on a server. Remote Ubuntu/Debian servers only.
  Every step and its script can be read first; steps run as root over their own SSH connection, can be stopped, and retry from
  the one that failed. Passwords stay in the Keychain and are masked in the output; the GitHub token is never saved.
  The scripts live in `src-tauri/recipes/`.
- **Database** (a tab on every remote server): the server's MariaDB or MySQL over its SSH connection, with nothing installed there.
  It logs in with the project's own `.env`, or as root or another user (saved in the Keychain). Browse, search and filter tables,
  change values in place, see their structure, run SQL, and export or import dumps. Production-looking servers start read-only until you choose
  Allow changes; statements like `DROP` or a `DELETE` without `WHERE` always ask first.

## Development

```bash
npm install
npm run tauri dev
```

Rust core: `src-tauri/src/orb.rs`. Tests: `cd src-tauri && cargo test`; against the real OrbStack: `cargo test -- --ignored --nocapture`.

## Releasing

Bauxite updates itself from [Abdelraman/bauxite-releases](https://github.com/Abdelraman/bauxite-releases). It checks when it opens and every hour, downloads new versions in the background (Settings → Updates), and installs them when you restart.

| Command | What it does |
|---|---|
| `npm run version:bump` | Bumps the patch version (`npm run version:bump -- 0.2.0` for an exact one). `package.json` is the source of truth; `Cargo.toml` follows. |
| `npm run release:local` | Builds, signs with the Developer ID, notarizes, and publishes the release with its `latest.json`. Notes: `NOTES="…" npm run release:local`. |
| `npm run install:local` | Ad-hoc signed build installed into `/Applications`, plus a zip in `dist-local/`. Nothing is uploaded. |

Credentials live in `~/.apple-release.env` (shared with Claudy): `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, `TAURI_SIGNING_PRIVATE_KEY_PATH` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

**Back up `~/.tauri/bauxite.key` and its password.** Installed copies only accept updates signed with that key. If it's lost, every user has to download a new version by hand.
