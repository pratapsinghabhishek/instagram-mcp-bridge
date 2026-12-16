/**
 * server.test.js — full end-to-end test with a FAKE Meta server.
 * No real network, no real token, no real Instagram call.
 *
 * Flow covered: /health -> OAuth start (302) -> callback (200 page, token
 * delivered to a fake local listener) -> replay rejected -> /media/ticket
 * -> PUT upload -> GET serve -> DELETE -> /stats/download -> /stats/downloads.
 * Also asserts the fake long-lived token appears NOWHERE in the DB file
 * and NOWHERE in any log line.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Env BEFORE importing the server (config is read at import time).
process.env.META_APP_ID = "TEST_APP_ID";
process.env.META_APP_SECRET = "TEST_APP_SECRET";
process.env.BACKEND_PUBLIC_URL = "http://127.0.0.1:0"; // replaced per-test below

const { createApp, config } = await import("../src/server.js");
const { openDb } = await import("../src/db.js");
const { LocalFilesystemStorage } = await import("../src/storage.js");

const FAKE_LONG_TOKEN = "LONG_LIVED_TOKEN_XYZ_12345";

/** Fake Meta: answers the exact three Graph calls the backend makes. */
function startFakeMeta() {
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url, "http://fake.meta");
      const json = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (u.pathname === "/v21.0/oauth/access_token" && u.searchParams.get("grant_type") === "fb_exchange_token") {
        return json(200, { access_token: FAKE_LONG_TOKEN, expires_in: 5184000 });
      }
      if (u.pathname === "/v21.0/oauth/access_token") {
        if (u.searchParams.get("code") !== "AUTHCODE123") return json(400, { error: { message: "bad code", code: 190 } });
        return json(200, { access_token: "SHORT_FAKE", expires_in: 3600 });
      }
      if (u.pathname === "/v21.0/me/accounts") {
        return json(200, { data: [{ id: "111", name: "Test Page", instagram_business_account: { id: "999888777", username: "stud.playz" } }] });
      }
      return json(404, { error: { message: "not mocked" } });
    });
    server.listen(0, "127.0.0.1", () => resolvePromise(server));
  });
}

/** Fake local installer listener: records what the callback page would POST. */
function startFakeLocalListener(expectedDeliveryToken) {
  return new Promise((resolvePromise) => {
    const received = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/oauth-result") {
          const data = JSON.parse(body);
          received.push(data);
          if (data.deliveryToken !== expectedDeliveryToken) {
            res.writeHead(403);
            return res.end("bad delivery token");
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: true }));
        }
        res.writeHead(404);
        res.end();
      });
    });
    server.listen(0, "127.0.0.1", () => resolvePromise({ server, received }));
  });
}

function fakeMp4(size = 1024) {
  const buf = Buffer.alloc(size);
  buf.write("ftyp", 4, "latin1");
  buf.write("isom", 8, "latin1");
  return buf;
}

test("full loop: health -> oauth -> ticket -> upload -> serve -> delete -> stats", async (t) => {
  const meta = await startFakeMeta();
  const metaPort = meta.address().port;
  // Point the backend at the fake Meta (test-only env override).
  config.graphBase = `http://127.0.0.1:${metaPort}`;
  config.oauthBase = `http://127.0.0.1:${metaPort}`;
  t.after(() => meta.close());

  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-e2e-"));
  const dbPath = join(dir, "test.db");
  const db = openDb(dbPath);
  const storage = new LocalFilesystemStorage({ dir: join(dir, "media"), publicBaseUrl: "http://127.0.0.1:0/media" });
  await storage.init();

  const logs = [];
  const { handler } = createApp({ db, storage, logger: (level, msg, metaInfo) => logs.push(`${level} ${msg} ${JSON.stringify(metaInfo ?? {})}`) });
  const app = createServer(handler);
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const port = app.address().port;
  const base = `http://127.0.0.1:${port}`;
  // The callback page's public_url is built from config — point it at this server.
  config.publicUrl = base;
  storage.publicBaseUrl = `${base}/media`;
  t.after(() => {
    app.close();
    db.close();
  });

  const local = await startFakeLocalListener("DELIV-TOKEN-1");
  const localPort = local.server.address().port;
  t.after(() => local.server.close());

  // 1. Health
  let res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  const health = await res.json();
  assert.equal(health.status, "ok");
  // /health version must track backend/package.json (release sync).
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
  assert.equal(health.version, pkg.version);

  // 2. OAuth start — must redirect to the (fake) Meta dialog.
  const returnTo = `http://127.0.0.1:${localPort}/oauth-result`;
  res = await fetch(`${base}/oauth/instagram/start?return_to=${encodeURIComponent(returnTo)}&delivery_token=DELIV-TOKEN-1&pickup_hash=83fc919e68808478c41467b80eea7fbce10c6e63a80f8ed05b41e5cd87f746be`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const location = res.headers.get("location");
  assert.ok(location.includes("/v21.0/dialog/oauth"));
  assert.ok(location.includes("instagram_content_publish"));
  const metaState = new URL(location).searchParams.get("state");
  assert.ok(metaState.includes(".")); // state.deliveryToken

  // 3. Callback from Meta — page embeds the result for the browser to deliver.
  res = await fetch(`${base}/oauth/instagram/callback?code=AUTHCODE123&state=${encodeURIComponent(metaState)}`);
  assert.equal(res.status, 200);
  const page = await res.text();
  const m = page.match(/window\.__OAUTH_RESULT__ = (\{.*?\});/s);
  assert.ok(m, "callback page must embed the result");
  const result = JSON.parse(m[1]);
  assert.equal(result.igUserId, "999888777");
  assert.equal(result.igUsername, "stud.playz");
  assert.equal(result.accessToken, FAKE_LONG_TOKEN);
  assert.equal(result.deliveryToken, "DELIV-TOKEN-1");
  // Attacker-link regression (2026-12-16): the pickup_hash in the
  // start link was attacker-chosen in this test (hash of a known
  // string) — it must be IGNORED. Polling with that secret gets
  // nothing; only the server-generated code shown on the callback
  // page picks the result up.
  const codeMatch = page.match(/letter-spacing:3px[^>]*>([A-Z2-9]{4}-[A-Z2-9]{4})</);
  assert.ok(codeMatch, "callback page shows the server pickup code");
  const pollResult = (pickup_code) => fetch(`${base}/oauth/instagram/result`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delivery_token: "DELIV-TOKEN-1", pickup_code }),
  }).then((r) => r.json());
  assert.equal((await pollResult("attacker-secret")).status, "pending");
  assert.equal((await pollResult("")).status, "pending");
  // Fast-path discard (v1.1.8): callback page JS carries the pickup
  // code and, after loopback delivery succeeds, discards the server
  // copy with it. Simulate that discard, then even the correct code
  // must get pending — token no longer lingers in server memory.
  assert.ok(page.includes("/oauth/instagram/result"), "callback page discards server copy");
  assert.ok(page.includes("discard: true"), "callback page sends discard with code");
  const discardRes = await fetch(`${base}/oauth/instagram/result`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delivery_token: "DELIV-TOKEN-1", pickup_code: codeMatch[1], discard: true }),
  }).then((r) => r.json());
  assert.equal(discardRes.status, "discarded");
  assert.equal((await pollResult(codeMatch[1])).status, "pending");

  // 4. Simulate the browser: POST the result to the local listener.
  res = await fetch(returnTo, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deliveryToken: result.deliveryToken, igUserId: result.igUserId, igUsername: result.igUsername, accessToken: result.accessToken, expiresIn: result.expiresIn }),
  });
  assert.equal(res.status, 200);
  assert.equal(local.received.length, 1);
  assert.equal(local.received[0].accessToken, FAKE_LONG_TOKEN);

  // 5. Replay the SAME callback URL — must fail (state is single-use).
  res = await fetch(`${base}/oauth/instagram/callback?code=AUTHCODE123&state=${encodeURIComponent(metaState)}`);
  assert.equal(res.status, 400);

  // 6. The token must appear NOWHERE in the DB file and NOWHERE in logs.
  const dbBytes = readFileSync(dbPath).toString("latin1");
  assert.ok(!dbBytes.includes(FAKE_LONG_TOKEN), "token leaked into the database file");
  assert.ok(!logs.join("\n").includes(FAKE_LONG_TOKEN), "token leaked into logs");

  // 7. Upload ticket from the delivery token.
  res = await fetch(`${base}/media/ticket`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delivery_token: "DELIV-TOKEN-1" }),
  });
  assert.equal(res.status, 201);
  const { upload_ticket } = await res.json();
  assert.ok(upload_ticket);

  // 8. Upload without a ticket -> 401.
  res = await fetch(`${base}/media/upload`, { method: "PUT", headers: { "Content-Type": "video/mp4" }, body: fakeMp4() });
  assert.equal(res.status, 401);

  // 9. Upload with the ticket -> 201 + public URL.
  res = await fetch(`${base}/media/upload`, {
    method: "PUT",
    headers: { "Content-Type": "video/mp4", "X-Upload-Ticket": upload_ticket },
    body: fakeMp4(2048),
  });
  assert.equal(res.status, 201);
  const up = await res.json();
  assert.match(up.media_id, /\.mp4$/);
  assert.equal(up.public_url, `${base}/media/${up.media_id}`);
  assert.ok(up.delete_token);

  // 10. Serve the file back — bytes must match.
  res = await fetch(up.public_url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "video/mp4");
  assert.equal((await res.arrayBuffer()).byteLength, 2048);

  // 11. Delete with the wrong token -> 403; with the right one -> 200.
  res = await fetch(`${base}/media/${up.media_id}`, { method: "DELETE", headers: { "X-Delete-Token": "wrong" } });
  assert.equal(res.status, 403);
  res = await fetch(`${base}/media/${up.media_id}`, { method: "DELETE", headers: { "X-Delete-Token": up.delete_token } });
  assert.equal(res.status, 200);
  res = await fetch(up.public_url);
  assert.equal(res.status, 404);

  // 12. Anonymous download stats — totals only, no per-user data.
  res = await fetch(`${base}/stats/download`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ os: "windows", version: "1.0.0" }),
  });
  assert.equal(res.status, 201);
  res = await fetch(`${base}/stats/downloads`);
  const stats = await res.json();
  assert.equal(stats.totals.find((r) => r.os === "windows")?.count, 1);

  // 13. Bad return_to is refused at /start (tokens never leave loopback).
  res = await fetch(`${base}/oauth/instagram/start?return_to=${encodeURIComponent("https://evil.example.com/steal")}`);
  assert.equal(res.status, 400);
});

test("oauth config_id dialog + friendly HTML callback error with error delivery", async (t) => {
  // Fake Meta: exchange works, discovery finds nothing anywhere.
  const meta = createServer((req, res) => {
    const u = new URL(req.url, "http://fake.meta");
    const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (u.pathname === "/v21.0/oauth/access_token" && u.searchParams.get("grant_type") === "fb_exchange_token") {
      return json(200, { access_token: FAKE_LONG_TOKEN, expires_in: 5184000 });
    }
    if (u.pathname === "/v21.0/oauth/access_token") return json(200, { access_token: "SHORT_FAKE", expires_in: 3600 });
    if (u.pathname === "/v21.0/me/accounts") return json(200, { data: [] });
    if (u.pathname === "/v21.0/me/permissions") return json(200, { data: [{ permission: "instagram_basic", status: "granted" }] });
    if (u.pathname === "/v21.0/debug_token") return json(200, { data: { granular_scopes: [] } });
    return json(404, { error: { message: "not mocked" } });
  });
  await new Promise((r) => meta.listen(0, "127.0.0.1", r));
  t.after(() => meta.close());
  const prev = { graphBase: config.graphBase, oauthBase: config.oauthBase, publicUrl: config.publicUrl, metaConfigId: config.metaConfigId };
  config.graphBase = `http://127.0.0.1:${meta.address().port}`;
  config.oauthBase = `http://127.0.0.1:${meta.address().port}`;
  t.after(() => Object.assign(config, prev));

  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-oauth-err-"));
  const db = openDb(join(dir, "test.db"));
  const storage = new LocalFilesystemStorage({ dir: join(dir, "media"), publicBaseUrl: "http://127.0.0.1:0/media" });
  await storage.init();
  const logs = [];
  const { handler } = createApp({ db, storage, logger: (level, msg, metaInfo) => logs.push(`${level} ${msg} ${JSON.stringify(metaInfo ?? {})}`) });
  const app = createServer(handler);
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;
  config.publicUrl = base;
  t.after(() => { app.close(); db.close(); });

  const returnTo = "http://127.0.0.1:8791/oauth-result";

  // With META_CONFIG_ID: dialog uses config_id, no scope, no warning.
  config.metaConfigId = "CFG42";
  let res = await fetch(`${base}/oauth/instagram/start?return_to=${encodeURIComponent(returnTo)}&delivery_token=DELIV-ERR-1&pickup_hash=83fc919e68808478c41467b80eea7fbce10c6e63a80f8ed05b41e5cd87f746be`, { redirect: "manual" });
  assert.equal(res.status, 302);
  let loc = new URL(res.headers.get("location"));
  assert.equal(loc.searchParams.get("config_id"), "CFG42");
  assert.equal(loc.searchParams.get("override_default_response_type"), "true");
  assert.equal(loc.searchParams.get("scope"), null);
  assert.ok(!logs.join("\n").includes("META_CONFIG_ID is not set"));
  const metaState = loc.searchParams.get("state");

  // Callback discovery failure -> friendly HTML (not raw JSON) that
  // delivers the error to the local bridge listener.
  res = await fetch(`${base}/oauth/instagram/callback?code=AUTHCODE123&state=${encodeURIComponent(metaState)}`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(res.status, 502);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const page = await res.text();
  assert.ok(page.includes("Instagram connection did not finish"));
  assert.ok(page.includes("No Instagram Business/Creator account"));
  assert.ok(page.includes("type the code above"));
  assert.match(page, /[A-Z2-9]{4}-[A-Z2-9]{4}/, "error page shows server pickup code");
  assert.ok(page.includes("meta_exchange_failed"));
  assert.ok(page.includes("DELIV-ERR-1"), "error delivery carries the delivery token");
  assert.ok(page.includes(returnTo), "error delivery targets the local listener");
  assert.ok(!page.includes(FAKE_LONG_TOKEN), "token never rendered on the error page");
  assert.ok(!logs.join("\n").includes(FAKE_LONG_TOKEN), "token never logged");
  assert.ok(logs.join("\n").includes("instagram_basic"), "diagnostics logged permission names");

  // Without META_CONFIG_ID: legacy scope dialog + warning log.
  config.metaConfigId = "";
  res = await fetch(`${base}/oauth/instagram/start?return_to=${encodeURIComponent(returnTo)}&delivery_token=DELIV-ERR-2&pickup_hash=83fc919e68808478c41467b80eea7fbce10c6e63a80f8ed05b41e5cd87f746be`, { redirect: "manual" });
  loc = new URL(res.headers.get("location"));
  assert.ok(loc.searchParams.get("scope").includes("instagram_content_publish"));
  assert.equal(loc.searchParams.get("config_id"), null);
  assert.ok(logs.join("\n").includes("META_CONFIG_ID is not set"));
  const metaState2 = loc.searchParams.get("state");

  // API clients asking for JSON still get JSON.
  res = await fetch(`${base}/oauth/instagram/callback?code=AUTHCODE123&state=${encodeURIComponent(metaState2)}`, {
    headers: { Accept: "application/json" },
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error, "meta_exchange_failed");
  assert.match(body.message, /No Instagram Business\/Creator account/);

  // Cancelled at Meta -> friendly page + error delivery, state consumed.
  config.metaConfigId = "CFG42";
  res = await fetch(`${base}/oauth/instagram/start?return_to=${encodeURIComponent(returnTo)}&delivery_token=DELIV-ERR-3&pickup_hash=83fc919e68808478c41467b80eea7fbce10c6e63a80f8ed05b41e5cd87f746be`, { redirect: "manual" });
  const metaState3 = new URL(res.headers.get("location")).searchParams.get("state");
  res = await fetch(`${base}/oauth/instagram/callback?error=access_denied&error_description=User+cancelled&state=${encodeURIComponent(metaState3)}`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(res.status, 400);
  const cancelPage = await res.text();
  assert.ok(cancelPage.includes("Instagram connection cancelled"));
  assert.ok(cancelPage.includes("oauth_cancelled"));
  assert.ok(cancelPage.includes("DELIV-ERR-3"));
});
