#!/usr/bin/env node
/**
 * check-versions.mjs — release version guard.
 *
 * Every place the product version lives must agree, or the release is
 * incoherent (installer says one version, /health another, MCP
 * serverInfo a third). CI runs this before building; run it locally
 * after any version bump:
 *
 *   node scripts/check-versions.mjs
 *   EXPECTED_TAG=v1.1.0 node scripts/check-versions.mjs   # tag pushes
 *
 * Exits 1 and lists every mismatch. No dependencies.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf-8");
const jsonVersion = (rel) => JSON.parse(read(rel)).version;
const match = (rel, re, label) => {
  const m = read(rel).match(re);
  if (!m) throw new Error(`${rel}: could not find ${label}`);
  return m[1];
};

const versions = {
  "package.json": jsonVersion("package.json"),
  "backend/package.json": jsonVersion("backend/package.json"),
  "desktop/package.json": jsonVersion("desktop/package.json"),
  "desktop/src-tauri/tauri.conf.json": jsonVersion("desktop/src-tauri/tauri.conf.json"),
  "desktop/src-tauri/Cargo.toml": match(
    "desktop/src-tauri/Cargo.toml",
    /^version\s*=\s*"([^"]+)"/m,
    "package version",
  ),
  "src/version.ts (BRIDGE_VERSION)": match(
    "src/version.ts",
    /BRIDGE_VERSION\s*=\s*"([^"]+)"/,
    "BRIDGE_VERSION",
  ),
  "backend/src/server.js (VERSION, /health)": match(
    "backend/src/server.js",
    /export const VERSION\s*=\s*"([^"]+)"/,
    "VERSION",
  ),
};

const expected = versions["package.json"];
const problems = [];
for (const [where, version] of Object.entries(versions)) {
  if (version !== expected) problems.push(`${where} is ${version}, expected ${expected}`);
}
const tag = process.env.EXPECTED_TAG;
if (tag && tag !== `v${expected}`) {
  problems.push(`git tag is ${tag}, expected v${expected} (package.json version)`);
}

if (problems.length) {
  console.error(`Version guard FAILED — everything must be ${expected}:`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`Version guard OK: ${expected} everywhere${tag ? `, tag ${tag} matches` : ""}.`);
