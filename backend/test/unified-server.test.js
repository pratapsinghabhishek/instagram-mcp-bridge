/** unified-server.test.js — Unified Login endpoints: 503 until
 * META_UNIFIED_CONFIG_ID is set, /health flag, start redirect shape,
 * callback exchange + pickup delivery. Fake Meta only. */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.META_APP_ID = "TEST_APP_ID";
process.env.META_APP_SECRET = "TEST_APP_SECRET";
delete process.env.META_UNIFIED_CONFIG_ID;
delete process.env.META_UNIFIED_APP_ID;
delete process.env.META_UNIFIED_APP_SECRET;

const { createApp, config } = await import("../src/server.js");
const { openDb } = await import("../src/db.js");
const { LocalFilesystemStorage } = await import("../src/storage.js");

test("unified endpoints: 503 unconfigured, then full start/callback/pickup loop", async (t) => {
  const meta = createServer((req, res) => {
    const u = new URL(req.url, "http://fake.meta");
    const json = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (u.pathname === "/v21.0/oauth/access_token") return json({ access_token: "SYS_TOKEN_FAKE" });
    if (u.pathname === "/v21.0/me/assigned_instagram_accounts") return json({ data: [{ id: "17840001", username: "creator.one" }] });
    res.writeHead(404); res.end("{}");
  });
  await new Promise((r) => meta.listen(0, "127.0.0.1", r));
  t.after(() => meta.close());
  config.graphBase = `http://127.0.0.1:${meta.address().port}`;
  config.oauthBase = "https://www.facebook.com";
  config.metaUnifiedConfigId = "";
  config.metaUnifiedAppId = config.metaAppId;
  config.metaUnifiedAppSecret = config.metaAppSecret;

  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-unified-"));
  const db = openDb(join(dir, "test.db"));
  const storage = new LocalFilesystemStorage({ dir: join(dir, "media"), publicBaseUrl: "http://127.0.0.1:0/media" });
  await storage.init();
  const { handler } = createApp({ db, storage, logger: () => {} });
  const app = createServer(handler);
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;
  config.publicUrl = base;
  t.after(() => { app.close(); db.close(); });

  const returnTo = "http://127.0.0.1:8791/oauth-result";
  const startQs = `return_to=${encodeURIComponent(returnTo)}&delivery_token=DELIV-UNI-1`;

  // Unconfigured: health flag false + start answers 503 with setup steps.
  let health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.unified_login_configured, false);
  let res = await fetch(`${base}/oauth/unified/start?${startQs}`, { redirect: "manual" });
  assert.equal(res.status, 503);
  const err = await res.json();
  assert.equal(err.error, "unified_login_not_configured");
  assert.match(err.message, /META_UNIFIED_CONFIG_ID/);
  assert.match(err.message, /\/oauth\/unified\/callback/);

  // Configured: health flag true, start redirects to FLB dialog.
  config.metaUnifiedConfigId = "CFG42";
  health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.unified_login_configured, true);
  res = await fetch(`${base}/oauth/unified/start?${startQs}`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location"));
  assert.equal(loc.hostname, "www.facebook.com");
  assert.equal(loc.pathname, "/dialog/oauth");
  assert.equal(loc.searchParams.get("config_id"), "CFG42");
  assert.equal(loc.searchParams.get("prompt"), "login");
  assert.equal(loc.searchParams.get("scope"), null);
  assert.equal(loc.searchParams.get("redirect_uri"), `${base}/oauth/unified/callback`);
  const state = loc.searchParams.get("state");

  // Callback: exchange runs, page shows pickup code, poll delivers once.
  res = await fetch(`${base}/oauth/unified/callback?code=CODE1&state=${encodeURIComponent(state)}`);
  assert.equal(res.status, 200);
  const page = await res.text();
  const codeMatch = page.match(/letter-spacing:3px[^>]*>([A-Z2-9]{4}-[A-Z2-9]{4})</);
  assert.ok(codeMatch, "callback page shows pickup code");
  const poll = (pickup_code) => fetch(`${base}/oauth/instagram/result`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delivery_token: "DELIV-UNI-1", pickup_code }),
  }).then((r) => r.json());
  assert.equal((await poll("wrong-code")).status, "pending");
  const ready = await poll(codeMatch[1]);
  assert.equal(ready.status, "ready");
  assert.equal(ready.result.route, "unified");
  assert.equal(ready.result.igUserId, "17840001");
  assert.equal(ready.result.igUsername, "creator.one");
  assert.equal(ready.result.pageId, null);
  assert.equal((await poll(codeMatch[1])).status, "pending"); // one-time
});
