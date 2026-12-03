/**
 * oauth-config.test.js — runs WITHOUT Meta credentials set, so /start must
 * answer 503 with a clear message instead of crashing or redirecting
 * to a broken Meta URL. (Separate file because env is read at import time
 * and node:test runs each file in its own process.)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env.META_APP_ID;
delete process.env.META_APP_SECRET;

const { createApp } = await import("../src/server.js");
const { openDb } = await import("../src/db.js");
const { LocalFilesystemStorage } = await import("../src/storage.js");

test("oauth start without Meta credentials answers 503, clearly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-nocreds-"));
  const db = openDb(join(dir, "test.db"));
  const storage = new LocalFilesystemStorage({ dir: join(dir, "media"), publicBaseUrl: "http://127.0.0.1:0/media" });
  await storage.init();
  const { handler } = createApp({ db, storage });
  const app = createServer(handler);
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  t.after(() => {
    app.close();
    db.close();
  });
  const res = await fetch(`http://127.0.0.1:${app.address().port}/oauth/instagram/start?return_to=${encodeURIComponent("http://127.0.0.1:8791/oauth-result")}`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, "oauth_not_configured");
  assert.match(body.message, /META_APP_ID/);
});
