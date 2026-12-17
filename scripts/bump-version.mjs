// Bumps the patch version in package.json (the version tauri.conf.json reads) and keeps
// src-tauri/Cargo.toml and Cargo.lock in step. `node bump-version.mjs 0.2.0` sets an exact
// version; `--sync` only copies package.json's version to Cargo (run by `npm version`).
import { readFileSync, writeFileSync } from "node:fs";

const pkgPath = new URL("../package.json", import.meta.url);
const cargoPath = new URL("../src-tauri/Cargo.toml", import.meta.url);
const lockPath = new URL("../src-tauri/Cargo.lock", import.meta.url);
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));

const sync = process.argv[2] === "--sync";
let next = sync ? pkg.version : process.argv[2];
if (next && !/^\d+\.\d+\.\d+$/.test(next)) {
  console.error(`Not a version: ${next}`);
  process.exit(1);
}
if (!next) {
  const [maj, min, patch] = pkg.version.split(".").map(Number);
  next = `${maj}.${min}.${patch + 1}`;
}

if (!sync) {
  pkg.version = next;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
}
const cargo = readFileSync(cargoPath, "utf8").replace(/^version = ".*"$/m, `version = "${next}"`);
writeFileSync(cargoPath, cargo);
const lock = readFileSync(lockPath, "utf8").replace(/(\[\[package\]\]\nname = "bauxite"\nversion = )".*"/, `$1"${next}"`);
writeFileSync(lockPath, lock);
console.log(next);
