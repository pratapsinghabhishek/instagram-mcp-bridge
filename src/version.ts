/**
 * version.ts — the one bridge version, reported everywhere the core
 * identifies itself: MCP serverInfo (stdio + HTTP + web relay), the
 * dashboard (/api/status) and --help. Keep in sync with package.json,
 * backend/package.json (backend/src/server.js VERSION), desktop/
 * package.json, desktop/src-tauri/Cargo.toml and tauri.conf.json —
 * CI asserts all of them match (.github/workflows/desktop.yml).
 */
export const BRIDGE_VERSION = "1.2.0";

// v1.2.0 retrigger: macOS x64 runner was not acquired in Desktop #17 (infra).
// Desktop #18 also stalled on macOS x64 runner acquisition; retriggering.
// Desktop #19: macOS arm64 runner not acquired; retriggering once more.
// Desktop #20 retrigger 2026-12-17: macOS runner capacity retry for v1.2.0 release.
