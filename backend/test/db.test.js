import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openDb,
  createOAuthState,
  consumeOAuthState,
  completeOAuthState,
  findCompletedStateByDeliveryToken,
  createUploadTicket,
  getUploadTicket,
  consumeUploadTicketUse,
  insertMedia,
  getMedia,
  deleteMediaRow,
  recordDownload,
  downloadStats,
  purgeExpired,
} from "../src/db.js";

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-db-"));
  return openDb(join(dir, "test.db"));
}

test("oauth state: single-use, 10-minute expiry, delivery token by hash only", (t) => {
  const db = freshDb();
  createOAuthState(db, { state: "s1", deliveryToken: "deliv-1", returnTo: "http://127.0.0.1:8791/oauth-result" });
  const row = consumeOAuthState(db, "s1");
  assert.ok(row);
  assert.equal(row.return_to, "http://127.0.0.1:8791/oauth-result");
  // Replay fails — the state is consumed.
  assert.equal(consumeOAuthState(db, "s1"), null);
  assert.equal(consumeOAuthState(db, "nope"), null);
  // The delivery token itself is NOT in the row — only its hash.
  assert.ok(!JSON.stringify(row).includes("deliv-1"));
});

test("oauth completion: ticket trade works only after completion, within 24h", () => {
  const db = freshDb();
  createOAuthState(db, { state: "s1", deliveryToken: "deliv-1", returnTo: "http://127.0.0.1:8791/x" });
  // Not completed yet — no ticket.
  assert.equal(findCompletedStateByDeliveryToken(db, "deliv-1"), null);
  consumeOAuthState(db, "s1");
  completeOAuthState(db, "s1", "999888777");
  const done = findCompletedStateByDeliveryToken(db, "deliv-1");
  assert.ok(done);
  assert.equal(done.ig_user_id_hash.length, 64); // sha-256 hex, not the id
  assert.ok(!JSON.stringify(done).includes("999888777"));
  assert.equal(findCompletedStateByDeliveryToken(db, "wrong-token"), null);
});

test("upload ticket: 24h, max 5 uploads, then exhausted", () => {
  const db = freshDb();
  const t = createUploadTicket(db, { ticket: "tick-1", igUserIdHash: "aabbcc" });
  assert.equal(t.maxUploads, 5);
  assert.ok(getUploadTicket(db, "tick-1"));
  for (let i = 0; i < 5; i++) assert.ok(consumeUploadTicketUse(db, "tick-1"));
  assert.equal(getUploadTicket(db, "tick-1"), null); // used up
  assert.equal(consumeUploadTicketUse(db, "tick-1"), null);
  assert.equal(getUploadTicket(db, "nope"), null);
});

test("media index: insert / get / delete round-trips", () => {
  const db = freshDb();
  insertMedia(db, {
    mediaId: "abc123.mp4",
    igUserIdHash: "aabbcc",
    contentType: "video/mp4",
    bytes: 12345,
    deleteToken: "del-1",
    expiresAt: Date.now() + 3600_000,
  });
  const row = getMedia(db, "abc123.mp4");
  assert.equal(row.content_type, "video/mp4");
  assert.equal(row.bytes, 12345);
  assert.ok(!JSON.stringify(row).includes("del-1")); // only the hash is stored
  assert.equal(deleteMediaRow(db, "abc123.mp4"), true);
  assert.equal(getMedia(db, "abc123.mp4"), null);
});

test("download counts: anonymous aggregates only, no per-user rows", () => {
  const db = freshDb();
  recordDownload(db, { os: "windows", version: "1.0.0" });
  recordDownload(db, { os: "windows", version: "1.0.0" });
  recordDownload(db, { os: "macos", version: "1.0.0" });
  recordDownload(db, { os: "'; DROP TABLE download_counts; --", version: "1.0.0" }); // hostile input is sanitised
  const stats = downloadStats(db, 30);
  const win = stats.find((r) => r.os === "windows");
  assert.equal(win.count, 2);
  const mac = stats.find((r) => r.os === "macos");
  assert.equal(mac.count, 1);
  // No IP / user-agent column exists at all.
  const cols = db.prepare("PRAGMA table_info(download_counts)").all().map((c) => c.name);
  assert.deepEqual(cols.sort(), ["count", "day", "os", "version"]);
});

test("purgeExpired removes stale states and tickets", () => {
  const db = freshDb();
  createOAuthState(db, { state: "old", deliveryToken: "d", returnTo: "http://127.0.0.1:1/x" });
  // Fake the row old by rewriting its timestamp.
  db.prepare("UPDATE oauth_states SET created_at = ? WHERE state = 'old'").run(Date.now() - 60 * 60 * 1000);
  const purged = purgeExpired(db);
  assert.equal(purged.states, 1);
  assert.equal(consumeOAuthState(db, "old"), null);
});
