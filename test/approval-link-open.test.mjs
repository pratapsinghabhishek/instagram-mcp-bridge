/**
 * approval-link-open.test.mjs — live failure 2026-12-17: the dashboard
 * "Open the approval page" link did nothing inside the Tauri webview.
 * The sidecar must open the approval page in the system browser itself,
 * offer a re-open route, and only open allowlisted external hosts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ig-bridge-open-"));
process.env.BRIDGE_HOME = home;
process.env.BRIDGE_TOKEN_STORE = "off";

const { startGui, isAllowedExternalUrl } = await import("../dist/gui.js");

test("external-open allowlist: Meta/GitHub/backend https only", () => {
  assert.equal(isAllowedExternalUrl("https://www.facebook.com/dialog/oauth?x=1"), true);
  assert.equal(isAllowedExternalUrl("https://developers.facebook.com/apps"), true);
  assert.equal(isAllowedExternalUrl("https://github.com/pratapsinghabhishek/instagram-mcp-bridge/releases"), true);
  assert.equal(isAllowedExternalUrl("https://ig-bridge-backend.onrender.com/oauth/unified/start"), true);
  assert.equal(isAllowedExternalUrl("https://evil.example.com/"), false);
  assert.equal(isAllowedExternalUrl("http://www.facebook.com/"), false);
  assert.equal(isAllowedExternalUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedExternalUrl("not a url"), false);
});

test("connect start opens approval page server-side; re-open route works; bad external refused", async () => {
  const opened = [];
  const fakeServer = () => ({ close() {}, closeAllConnections() {} });
  const gui = await startGui({
    openBrowser: false,
    idleMs: 60_000,
    log: () => {},
    uploadDir: join(home, "uploads"),
    openExternalFn: (u) => opened.push(u),
    connectFn: (opts) => {
      queueMicrotask(() => opts.onReady("https://ig-bridge-backend.onrender.com/oauth/unified/start?delivery_token=TEST"));
      return fakeServer();
    },
  });
  const base = `http://127.0.0.1:${gui.port}`;
  const call = async (path, body) => {
    const r = await fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gui-Token": gui.token },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, j: await r.json() };
  };
  try {
    const start = await call("/api/connect/start", { route: "unified" });
    assert.equal(start.j.ok, true);
    assert.deepEqual(opened, ["https://ig-bridge-backend.onrender.com/oauth/unified/start?delivery_token=TEST"]);

    const reopen = await call("/api/connect/open", {});
    assert.equal(reopen.j.ok, true);
    assert.equal(opened.length, 2);

    const bad = await call("/api/open-external", { url: "https://evil.example.com/" });
    assert.equal(bad.status, 400);
    assert.equal(opened.length, 2);

    const good = await call("/api/open-external", { url: "https://developers.facebook.com/apps" });
    assert.equal(good.j.ok, true);
    assert.equal(opened[2], "https://developers.facebook.com/apps");
  } finally {
    await gui.close();
  }
});
