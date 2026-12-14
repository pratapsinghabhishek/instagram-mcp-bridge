#!/usr/bin/env bash
# package.sh — build the installer payload folder for the Instagram MCP Bridge.
#
# What this does:
#   1. Builds the TypeScript bridge (npm run build).
#   2. Copies the built bridge + production dependencies + start scripts
#      into dist-package/instagram-mcp-bridge/ — the folder the real
#      installer (Inno Setup / NSIS on Windows, .dmg on Mac, .deb/AppImage
#      on Linux — see INSTALL.md) wraps into a one-click installer.
#
# What this is NOT:
#   - Not a signed binary. Code signing is still pending (see SECURITY.md).
#     An unsigned installer will show a Windows SmartScreen warning until
#     the certificate + reputation are in place.
#   - Not a bundled Node runtime yet. The final installer must bundle a
#     Node runtime (the desktop app sidecar already embeds Node 22; see
#     INSTALL.md) so non-tech users never install
#     Node themselves. This payload still needs Node 18+ on the machine
#     that runs it — the start scripts check for it and say so in plain
#     language if it is missing.
#
# Run:  npm run package     (or: bash scripts/package.sh)
# Output: dist-package/instagram-mcp-bridge/
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Building bridge (npm run build)…"
npm run build

OUT="dist-package/instagram-mcp-bridge"
rm -rf dist-package
mkdir -p "$OUT"

echo "==> Copying payload to $OUT …"
cp -r dist "$OUT/dist"
cp wake-helper.js "$OUT/"
cp uninstall.html "$OUT/"
cp package.json "$OUT/"
cp README.md INSTALL.md LOCAL-AI.md INSTALLER-STEPS.md SECURITY.md "$OUT/"
cp .env.example RELEASE-SIGNING-KEY.asc "$OUT/"
# Production dependencies only — no TypeScript toolchain in the payload.
# (npm install --omit=dev needs a lockfile; use the existing node_modules
#  as the source and prune dev packages if npm is available.)
if command -v npm >/dev/null 2>&1; then
  mkdir -p "$OUT/node_modules"
  cp -r node_modules/@modelcontextprotocol "$OUT/node_modules/" 2>/dev/null || true
  cp -r node_modules/zod "$OUT/node_modules/" 2>/dev/null || true
  # Runtime deps of the SDK that live at top level:
  for dep in content-type cors express express-rate-limit raw-body zod-to-json-schema jose pkce-challenge undici-types; do
    if [ -d "node_modules/$dep" ]; then cp -r "node_modules/$dep" "$OUT/node_modules/"; fi
  done
  # Also copy whatever the SDK resolves at runtime (its own node_modules).
  if [ -d "node_modules/@modelcontextprotocol" ]; then
    find node_modules/@modelcontextprotocol -name node_modules -type d -exec cp -r {} "$OUT/node_modules/@modelcontextprotocol/" \; 2>/dev/null || true
  fi
fi

cat > "$OUT/start-bridge.bat" <<'BAT'
@echo off
REM Instagram MCP Bridge — double-click to start (Windows).
REM The real installer creates this shortcut for you; this file is the same
REM start script, for the packaged folder.
where node >nul 2>nul
if %errorlevel% neq 0 (
  echo Node.js is missing. Please install the full installer from the website — it includes Node for you.
  pause
  exit /b 1
)
node "%~dp0dist\index.js" %*
BAT

cat > "$OUT/start-bridge.sh" <<'SH'
#!/usr/bin/env bash
# Instagram MCP Bridge — double-click / run to start (Mac / Linux).
# The real installer creates the launcher for you; this is the same script.
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is missing. Please install the full installer from the website — it includes Node for you."
  exit 1
fi
exec node "$(dirname "$0")/dist/index.js" "$@"
SH
chmod +x "$OUT/start-bridge.sh"

cat > "$OUT/README-FIRST.txt" <<'TXT'
Instagram MCP Bridge — installer payload
========================================
You do NOT need to run any commands.

Normal users: download the one-click installer from the website
(Windows / Mac / Linux). It installs this for you, asks one
permission question (Yes/No), and asks whether you want auto-start
(recommended, 5-10 MB RAM) or on-demand (On button).

This folder is only for developers / testing:
  - Windows: double-click start-bridge.bat
  - Mac / Linux: run ./start-bridge.sh
  - Then connect your AI and Instagram — see INSTALL.md.

To uninstall: ask your AI "uninstall the Instagram MCP Bridge",
open the link it gives you, click Yes, then the final Uninstall
button. You will see "Thank you for using us".
TXT

echo "==> Payload ready: $OUT"
du -sh "$OUT" 2>/dev/null || true
ls "$OUT"
echo ""
echo "NOTE: this is the installer PAYLOAD, not a signed one-click installer."
echo "See INSTALL.md for how it becomes the Windows / Mac / Linux installer,"
echo "and SECURITY.md for the code-signing blocker before a public launch."
