// Writes the updater manifest (latest.json) for one macOS arm64 build to stdout.
// usage: node make-latest-json.mjs <version> <tar.gz url> <path to .sig> [notes]
import { readFileSync } from "node:fs";

const [version, url, sigPath, notes = ""] = process.argv.slice(2);
if (!version || !url || !sigPath) {
  console.error("usage: make-latest-json.mjs <version> <url> <sig file> [notes]");
  process.exit(1);
}
const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    "darwin-aarch64": { signature: readFileSync(sigPath, "utf8").trim(), url },
  },
};
process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
