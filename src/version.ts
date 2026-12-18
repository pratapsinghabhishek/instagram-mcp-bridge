/**
 * version.ts — the one bridge version, reported everywhere the core
 * identifies itself: MCP serverInfo (stdio + HTTP + web relay), the
 * dashboard (/api/status) and --help. Keep in sync with package.json,
 * backend/package.json (backend/src/server.js VERSION), desktop/
 * package.json, desktop/src-tauri/Cargo.toml and tauri.conf.json —
 * CI asserts all of them match (.github/workflows/desktop.yml).
 */
export const BRIDGE_VERSION = "1.3.3";


// v1.3.3: ChatGPT tools metadata (title/annotations/securitySchemes).
