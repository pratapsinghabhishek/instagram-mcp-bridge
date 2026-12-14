#!/usr/bin/env node
/**
 * build-sidecar.mjs — build the bridge core as a Node SEA (Single Executable
 * Application) binary and place it where Tauri's `externalBin` expects it:
 *
 *   desktop/src-tauri/binaries/instagram-bridge-core-<target-triple>[.exe]
 *
 * Pipeline (same process the standalone releases already use):
 *   1. `npm run build` at the repo root (tsc: src/ -> dist/)
 *      — skipped with --skip-core-build (CI builds the core in its own step,
 *        and `tauri dev` reuses the last build).
 *   2. esbuild bundles dist/index.js (+ deps) to one CommonJS file.
 *   3. `node --experimental-sea-config` turns it into a SEA blob.
 *   4. The blob is injected with postject into a copy of the current Node
 *      binary. That copy IS the sidecar: it embeds the Node runtime, so end
 *      users never install Node.
 *
 * The sidecar must be built on (or for) the same OS/arch it will run on:
 * SEA injection copies the host Node binary, so CI builds it natively on
 * each runner (windows-latest, macos-15 arm64, macos-15-intel x64). The target
 * triple only names the output file; set TARGET_TRIPLE to override the
 * auto-detected host triple (CI passes the Rust target it builds for).
 *
 * Usage:
 *   node desktop/scripts/build-sidecar.mjs [--skip-core-build] [--smoke]
 *   --smoke additionally runs the finished binary with --list-tools and
 *   fails if it does not exit 0 (proves the SEA injection worked).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(desktopDir, "..");
const args = new Set(process.argv.slice(2));
const skipCoreBuild = args.has("--skip-core-build");
const smoke = args.has("--smoke");

const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

function run(cmd, cmdArgs, opts = {}) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(" ")}`);
  execFileSync(cmd, cmdArgs, { stdio: "inherit", ...opts });
}

function hostTriple() {
  if (process.env.TARGET_TRIPLE) return process.env.TARGET_TRIPLE;
  // Prefer rustc's own answer when a toolchain is present (local dev).
  const rustc = spawnSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" });
  if (rustc.status === 0 && rustc.stdout.trim()) return rustc.stdout.trim();
  const map = {
    "win32-x64": "x86_64-pc-windows-msvc",
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
    "linux-x64": "x86_64-unknown-linux-gnu",
    "linux-arm64": "aarch64-unknown-linux-gnu",
  };
  const triple = map[`${process.platform}-${process.arch}`];
  if (!triple) {
    throw new Error(
      `No known target triple for ${process.platform}-${process.arch}; set TARGET_TRIPLE.`,
    );
  }
  return triple;
}

/** Resolve a dependency's CLI entry so we never depend on npx/PATH quirks. */
function depCli(name) {
  const require = createRequire(join(desktopDir, "package.json"));
  const pkgPath = require.resolve(`${name}/package.json`);
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[name];
  if (!bin) throw new Error(`${name} has no bin entry`);
  return join(dirname(pkgPath), bin);
}

// 1. Core build (tsc).
if (!skipCoreBuild) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  run(npm, ["run", "build"], { cwd: repoRoot, shell: process.platform === "win32" });
}
const entry = join(repoRoot, "dist", "index.js");
if (!existsSync(entry)) {
  throw new Error(`Missing ${entry}. Run \`npm run build\` at the repo root first.`);
}

// 2. esbuild: one CJS bundle (SEA main must be CommonJS).
const workDir = join(desktopDir, ".sidecar-build");
mkdirSync(workDir, { recursive: true });
const bundlePath = join(workDir, "bridge.cjs");
const { build } = await import("esbuild").catch(() => {
  throw new Error(
    "esbuild not found. Run `npm install` inside desktop/ first (it is a devDependency there).",
  );
});
await build({
  entryPoints: [entry],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: bundlePath,
  logLevel: "info",
});

// 3. SEA blob.
const blobPath = join(workDir, "sea-prep.blob");
const seaConfigPath = join(workDir, "sea-config.json");
writeFileSync(
  seaConfigPath,
  JSON.stringify(
    {
      main: bundlePath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    },
    null,
    2,
  ),
);
run(process.execPath, ["--experimental-sea-config", seaConfigPath]);

// 4. Inject into a copy of the Node binary, named for Tauri externalBin.
const triple = hostTriple();
const exeSuffix = process.platform === "win32" ? ".exe" : "";
const binariesDir = join(desktopDir, "src-tauri", "binaries");
mkdirSync(binariesDir, { recursive: true });
const outPath = join(binariesDir, `instagram-bridge-core-${triple}${exeSuffix}`);
copyFileSync(process.execPath, outPath);
if (process.platform !== "win32") chmodSync(outPath, 0o755);

if (process.platform === "darwin") {
  // postject cannot inject into a signed Mach-O; strip, inject, ad-hoc sign.
  run("codesign", ["--remove-signature", outPath]);
}
const postjectArgs = [outPath, "NODE_SEA_BLOB", blobPath, "--sentinel-fuse", SEA_FUSE];
if (process.platform === "darwin") postjectArgs.push("--macho-segment-name", "NODE_SEA");
run(process.execPath, [depCli("postject"), ...postjectArgs]);
if (process.platform === "darwin") {
  // Ad-hoc signature ("-"): no paid Apple certificate. Gatekeeper will
  // still warn on first open — see desktop/README.md for the user steps.
  // The allow-jit entitlement is required for Node/V8 JIT under macOS
  // code-signing rules; the same file is applied to the app bundle via
  // tauri.conf.json (bundle.macOS.entitlements). CI verifies both.
  const entitlements = join(desktopDir, "src-tauri", "entitlements.plist");
  run("codesign", ["--force", "--sign", "-", "--entitlements", entitlements, outPath]);
  run("codesign", ["--verify", "--strict", outPath]);
}

console.log(`\nSidecar ready: ${outPath}`);

if (smoke) {
  console.log("\nSmoke test: sidecar --list-tools");
  const result = spawnSync(outPath, ["--list-tools"], { encoding: "utf8", timeout: 30_000 });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.status !== 0) {
    throw new Error(`Smoke test failed: sidecar exited with ${result.status}`);
  }
  console.log("Smoke test passed.");
}
