/**
 * db-pg.test.js — Postgres adapter tests. RUNS ONLY WHEN DATABASE_URL IS SET.
 *
 *   DATABASE_URL=postgresql://user:pass@host/db?sslmode=require npm test
 *
 * Without DATABASE_URL every test here is skipped — the SQLite suite
 * (db.test.js) is what runs in CI / local dev. Use a throwaway database
 * (a fresh Neon branch is ideal): the tests create their own rows with a
 * `pg-` prefix and delete them in `after()`, but they DO run the real
 * migration (CREATE TABLE IF NOT EXISTS) on the given database.
 *
 * No real credentials, tokens or IG user ids are used anywhere here —
 * every value is a fake test string, and only SHA-256 hashes land in the DB.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import {
  openPgDb,
  closeDb,
  createOAuthState,
  consumeOAuthState,
  completeOAuthState,
  findCompletedStateByDeliveryToken,
  createUploadTicket,
  countRecentTickets,
  getUploadTicket,
  consumeUploadTicketUse,
  insertMedia,
  getMedia,
  deleteMediaRow,
  listExpiredMedia,
  recordDownload,
  downloadStats,
  purgeExpired,
  createRefreshToken,
  getRefreshToken,
  rotateRefreshToken,
  revokeRefreshTokensForUser,
  getRelay,
  createRelay,
  touchRelayEnroll,
  deleteRelay,
  createRelayClient,
  getRelayClientByClientId,
  listRelayClients,
  countRelayClients,
  revokeRelayClient,
  createRelayCode,
  getRelayCode,
  consumeRelayCode,
  createRelayToken,
  getRelayToken,
  revokeRelayToken,
  revokeRelayTokenFamily,
} from "../src/db-pg.js";
import { hashToken } from "../src/security.js";

const DATABASE_URL = process.env.DATABASE_URL || "";
// Skip the whole file without a live Postgres to talk to.
const it = DATABASE_URL ? test : test.skip;

let pool = null;
if (DATABASE_URL) {
  pool = await openPgDb(DATABASE_URL);
}

after(async () => {
  if (!pool) return;
  // Remove every row these tests created (all carry the pg- prefix / marker).
  await pool.query(`DELETE FROM oauth_states WHERE state LIKE 'pg-%'`);
  await pool.query(`DELETE FROM upload_tickets WHERE ig_user_id_hash = 'pg-aabbcc'`);
  await pool.query(`DELETE FROM media_files WHERE media_id LIKE 'pg-%'`);
  await pool.query(`DELETE FROM download_counts WHERE version = 'pg-test-1.0.0'`);
  await pool.query(`DELETE FROM refresh_tokens WHERE ig_user_id_hash = 'pg-refresh-user'`);
  await pool.query(`DELETE FROM relay_oauth_tokens WHERE relay_id LIKE 'pg-relay-%'`);
  await pool.query(`DELETE FROM relay_oauth_codes WHERE relay_id LIKE 'pg-relay-%'`);
  await pool.query(`DELETE FROM relay_oauth_clients WHERE relay_id LIKE 'pg-relay-%'`);
  await pool.query(`DELETE FROM relays WHERE relay_id LIKE 'pg-relay-%'`);
  await closeDb(pool);
});

it("pg: oauth state single-use, 10-minute expiry, delivery token by hash only", async () => {
  await createOAuthState(pool, { state: "pg-s1", deliveryToken: "pg-deliv-1", returnTo: "http://127.0.0.1:8791/oauth-result" });
  const row = await consumeOAuthState(pool, "pg-s1");
  assert.ok(row);
  assert.equal(row.return_to, "http://127.0.0.1:8791/oauth-result");
  // BIGINT timestamps come back as JS numbers, like the SQLite rows.
  assert.equal(typeof row.created_at, "number");
  assert.equal(await consumeOAuthState(pool, "pg-s1"), null); // replay fails
  assert.equal(await consumeOAuthState(pool, "pg-nope"), null);
  assert.ok(!JSON.stringify(row).includes("pg-deliv-1"));
});

it("pg: completion + ticket trade works only after completion, within 24h", async () => {
  await createOAuthState(pool, { state: "pg-s2", deliveryToken: "pg-deliv-2", returnTo: "http://127.0.0.1:8791/x" });
  assert.equal(await findCompletedStateByDeliveryToken(pool, "pg-deliv-2"), null);
  await consumeOAuthState(pool, "pg-s2");
  await completeOAuthState(pool, "pg-s2", "999888777");
  const done = await findCompletedStateByDeliveryToken(pool, "pg-deliv-2");
  assert.ok(done);
  assert.equal(done.ig_user_id_hash.length, 64); // sha-256 hex, not the id
  assert.ok(!JSON.stringify(done).includes("999888777"));
  assert.equal(await findCompletedStateByDeliveryToken(pool, "pg-wrong"), null);
});

it("pg: upload ticket 24h, max 5 uploads, then exhausted; recent-ticket cap counts", async () => {
  const t = await createUploadTicket(pool, { ticket: "pg-tick-1", igUserIdHash: "pg-aabbcc" });
  assert.equal(t.maxUploads, 5);
  assert.ok(await getUploadTicket(pool, "pg-tick-1"));
  assert.equal(await countRecentTickets(pool, "pg-aabbcc"), 1);
  for (let i = 0; i < 5; i++) assert.ok(await consumeUploadTicketUse(pool, "pg-tick-1"));
  assert.equal(await getUploadTicket(pool, "pg-tick-1"), null); // used up
  assert.equal(await consumeUploadTicketUse(pool, "pg-tick-1"), null);
  assert.equal(await getUploadTicket(pool, "pg-nope"), null);
});

it("pg: media index insert / get / list-expired / delete round-trips", async () => {
  await insertMedia(pool, {
    mediaId: "pg-abc123.mp4",
    igUserIdHash: "pg-aabbcc",
    contentType: "video/mp4",
    bytes: 12345,
    deleteToken: "pg-del-1",
    expiresAt: Date.now() + 3600_000,
  });
  const row = await getMedia(pool, "pg-abc123.mp4");
  assert.equal(row.content_type, "video/mp4");
  assert.equal(row.bytes, 12345);
  assert.equal(typeof row.bytes, "number");
  assert.ok(!JSON.stringify(row).includes("pg-del-1")); // only the hash is stored
  assert.deepEqual(await listExpiredMedia(pool, Date.now() + 7200_000), [{ media_id: "pg-abc123.mp4" }]);
  assert.equal(await deleteMediaRow(pool, "pg-abc123.mp4"), true);
  assert.equal(await getMedia(pool, "pg-abc123.mp4"), null);
});

it("pg: download counts are anonymous aggregates only", async () => {
  await recordDownload(pool, { os: "windows", version: "pg-test-1.0.0" });
  await recordDownload(pool, { os: "windows", version: "pg-test-1.0.0" });
  await recordDownload(pool, { os: "macos", version: "pg-test-1.0.0" });
  await recordDownload(pool, { os: "'; DROP TABLE download_counts; --", version: "pg-test-1.0.0" });
  const stats = await downloadStats(pool, 30);
  const win = stats.find((r) => r.os === "windows" && r.version === "pg-test-1.0.0");
  assert.equal(win.count, 2);
  const mac = stats.find((r) => r.os === "macos" && r.version === "pg-test-1.0.0");
  assert.equal(mac.count, 1);
  // Hostile input was sanitised to "unknown", not executed.
  assert.ok(stats.some((r) => r.os === "unknown" && r.version === "pg-test-1.0.0"));
});

it("pg: purgeExpired removes stale states and tickets", async () => {
  await createOAuthState(pool, { state: "pg-old", deliveryToken: "pg-d", returnTo: "http://127.0.0.1:1/x" });
  await pool.query("UPDATE oauth_states SET created_at = $1 WHERE state = 'pg-old'", [Date.now() - 60 * 60 * 1000]);
  const purged = await purgeExpired(pool);
  assert.equal(purged.states, 1);
  assert.equal(await consumeOAuthState(pool, "pg-old"), null);
  // hashToken is what the adapter stores — the plain ticket is never in the DB.
  const { rows } = await pool.query("SELECT ticket_hash FROM upload_tickets WHERE ticket_hash = $1", [hashToken("pg-tick-1")]);
  assert.equal(rows.length, 1);
});

it("pg: refresh credential rotates once, reuse revokes family", async () => {
  await createRefreshToken(pool, { token: "pg-refresh-1", igUserIdHash: "pg-refresh-user" });
  const row = await getRefreshToken(pool, "pg-refresh-1");
  assert.ok(row && !row.revoked_at);
  assert.ok(await rotateRefreshToken(pool, "pg-refresh-1"));
  assert.equal(await rotateRefreshToken(pool, "pg-refresh-1"), null);
  await createRefreshToken(pool, { token: "pg-refresh-2", igUserIdHash: "pg-refresh-user" });
  await revokeRefreshTokensForUser(pool, "pg-refresh-user");
  assert.ok((await getRefreshToken(pool, "pg-refresh-2")).revoked_at);
});

it("pg: relay enroll/clients/codes/tokens round-trip, hashes only, disable wipes", async () => {
  const relayId = "pg-relay-1";
  assert.equal(await createRelay(pool, { relayId, secretHash: hashToken("pg-relay-secret") }), true);
  assert.equal(await createRelay(pool, { relayId, secretHash: hashToken("other") }), false);
  const relay = await getRelay(pool, relayId);
  assert.equal(relay.secret_hash, hashToken("pg-relay-secret"));
  assert.equal(typeof relay.created_at, "number");
  await touchRelayEnroll(pool, relayId);

  const client = await createRelayClient(pool, {
    id: "pg-relay-client-1", relayId, clientId: "pg-client", clientName: "PG AI",
    clientSecretHash: null, tokenEndpointAuthMethod: "none",
    redirectUris: ["https://example.com/cb"], grantTypes: ["authorization_code", "refresh_token"],
    applicationType: "web", scope: "mcp",
  });
  assert.equal(client.client_name, "PG AI");
  assert.equal((await getRelayClientByClientId(pool, relayId, "pg-client")).id, "pg-relay-client-1");
  assert.equal(await countRelayClients(pool, relayId), 1);
  // Registered but no active token yet: not "connected", not listed.
  assert.equal((await listRelayClients(pool, relayId)).length, 0);

  await createRelayCode(pool, {
    codeHash: hashToken("pg-code"), relayId, clientRecordId: client.id, clientId: "pg-client",
    clientName: "PG AI", redirectUri: "https://example.com/cb", codeChallenge: "chal",
    scope: "mcp", resource: "https://example.com/u/pg-relay-1/mcp", expiresAt: Date.now() + 300_000,
  });
  assert.ok(await getRelayCode(pool, hashToken("pg-code")));
  assert.ok(await consumeRelayCode(pool, hashToken("pg-code")));
  assert.equal(await consumeRelayCode(pool, hashToken("pg-code")), null); // single-use

  await createRelayToken(pool, {
    tokenHash: hashToken("pg-refresh"), relayId, clientRecordId: client.id, clientId: "pg-client",
    kind: "refresh", familyId: "pg-family", scope: "mcp",
    resource: "https://example.com/u/pg-relay-1/mcp", expiresAt: Date.now() + 300_000,
  });
  assert.ok(await revokeRelayToken(pool, hashToken("pg-refresh")));
  assert.equal(await revokeRelayToken(pool, hashToken("pg-refresh")), null);
  assert.ok((await getRelayToken(pool, hashToken("pg-refresh"))).revoked_at);
  assert.equal(await revokeRelayTokenFamily(pool, "pg-family"), 0); // already revoked

  // Revoke deletes tokens/codes but keeps the registration so the same
  // client_id can reconnect through a fresh approval.
  assert.equal(await revokeRelayClient(pool, relayId, client.id), true);
  assert.equal(await getRelayToken(pool, hashToken("pg-refresh")), null); // tokens deleted
  assert.ok(await getRelayClientByClientId(pool, relayId, "pg-client")); // registration kept
  assert.equal((await listRelayClients(pool, relayId)).length, 0);
  assert.equal(await deleteRelay(pool, relayId), true);
  assert.equal(await getRelay(pool, relayId), null);
});
