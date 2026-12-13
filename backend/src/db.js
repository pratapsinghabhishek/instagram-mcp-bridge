/**
 * db.js — SQLite storage (Node 24 built-in node:sqlite, no dependency).
 *
 * Postgres path (DONE 2026-12-03): src/db-pg.js is the `pg` adapter with
 * the same exported functions (async versions — callers `await` them), and
 * src/dbAdapter.js picks it when DATABASE_URL is set. The Postgres DDL is
 * migrations/001_init.postgres.sql. Local dev always stays on SQLite;
 * nothing else in the codebase knows which database is behind the adapter.
 *
 * What is stored — and what is NOT:
 *   Stored: CSRF state + delivery-token hash, upload-ticket hash + IG user
 *           id HASH, temp-media index rows, anonymous download aggregates.
 *   NEVER stored: any Instagram access token, any plain IG user id, any IP
 *           address, any user agent, any caption or filename from the user.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hashToken } from "./security.js";

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // state usable for 10 minutes
export const OAUTH_COMPLETION_TTL_MS = 24 * 60 * 60 * 1000; // ticket trade window
export const UPLOAD_TICKET_TTL_MS = 24 * 60 * 60 * 1000;
export const UPLOAD_TICKET_MAX_UPLOADS = 5;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // sliding, rotates on use

const MIGRATIONS = ["001_init.sql", "002_refresh_tokens.sql", "003_relay.sql"].map((f) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "migrations", f), "utf8"),
);

export function openDb(dbPath) {
  const abs = resolve(dbPath);
  mkdirSync(dirname(abs), { recursive: true });
  const db = new DatabaseSync(abs);
  for (const m of MIGRATIONS) db.exec(m);
  return db;
}

// ---------------------------------------------------------------------------
// OAuth states
// ---------------------------------------------------------------------------

export function createOAuthState(db, { state, deliveryToken, returnTo }) {
  db.prepare(
    `INSERT INTO oauth_states (state, delivery_token_hash, return_to, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(state, hashToken(deliveryToken), returnTo, Date.now());
}

/**
 * Atomically consume a state: only succeeds when it exists, is unused and
 * is younger than OAUTH_STATE_TTL_MS. Returns the row, or null.
 * A consumed state can never be replayed — the callback URL is single-use.
 */
export function consumeOAuthState(db, state) {
  const row = db
    .prepare(
      `UPDATE oauth_states SET used_at = ?
       WHERE state = ? AND used_at IS NULL AND created_at > ?
       RETURNING state, delivery_token_hash, return_to, created_at`,
    )
    .get(Date.now(), state, Date.now() - OAUTH_STATE_TTL_MS);
  return row ?? null;
}

/** Mark a consumed state completed (callback succeeded). Keeps the row so the
 *  local installer can trade the delivery token for an upload ticket. */
export function completeOAuthState(db, state, igUserId) {
  db.prepare(
    `UPDATE oauth_states SET completed_at = ?, ig_user_id_hash = ? WHERE state = ?`,
  ).run(Date.now(), hashToken(String(igUserId)), state);
}

/**
 * Find a completed state by delivery token (for POST /media/ticket).
 * Returns the row only when completed within OAUTH_COMPLETION_TTL_MS.
 * The delivery token itself is never stored — only its hash.
 */
export function findCompletedStateByDeliveryToken(db, deliveryToken) {
  const row = db
    .prepare(
      `SELECT state, return_to, completed_at, ig_user_id_hash
       FROM oauth_states
       WHERE delivery_token_hash = ? AND completed_at IS NOT NULL
         AND completed_at > ?`,
    )
    .get(hashToken(deliveryToken), Date.now() - OAUTH_COMPLETION_TTL_MS);
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Upload tickets
// ---------------------------------------------------------------------------

export function createUploadTicket(db, { ticket, igUserIdHash }) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO upload_tickets (ticket_hash, ig_user_id_hash, created_at, expires_at, max_uploads)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(hashToken(ticket), igUserIdHash, now, now + UPLOAD_TICKET_TTL_MS, UPLOAD_TICKET_MAX_UPLOADS);
  return { ticket, expiresAt: now + UPLOAD_TICKET_TTL_MS, maxUploads: UPLOAD_TICKET_MAX_UPLOADS };
}

/** How many upload tickets this IG user has been issued in the last 24h.
 *  Used to cap ticket minting (see media.js): a delivery token must not
 *  become an unlimited ticket factory. */
export function countRecentTickets(db, igUserIdHash, sinceMs = Date.now() - UPLOAD_TICKET_TTL_MS) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM upload_tickets
       WHERE ig_user_id_hash = ? AND created_at > ?`,
    )
    .get(igUserIdHash, sinceMs);
  return row?.n ?? 0;
}

/** Look up a ticket without consuming it (used for the upload pre-check). */
export function getUploadTicket(db, ticket) {
  const row = db
    .prepare(
      `SELECT ticket_hash, ig_user_id_hash, expires_at, uploads_used, max_uploads
       FROM upload_tickets WHERE ticket_hash = ?`,
    )
    .get(hashToken(ticket));
  if (!row) return null;
  if (row.expires_at <= Date.now() || row.uploads_used >= row.max_uploads) return null;
  return row;
}

/** Atomically count one upload against a ticket. Returns false if exhausted. */
export function consumeUploadTicketUse(db, ticket) {
  const row = db
    .prepare(
      `UPDATE upload_tickets SET uploads_used = uploads_used + 1
       WHERE ticket_hash = ? AND expires_at > ? AND uploads_used < max_uploads
       RETURNING ig_user_id_hash`,
    )
    .get(hashToken(ticket), Date.now());
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Refresh credentials (rotating, single-use — see media.js)
// ---------------------------------------------------------------------------

export function createRefreshToken(db, { token, igUserIdHash }) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO refresh_tokens (token_hash, ig_user_id_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?)`,
  ).run(hashToken(token), igUserIdHash, now, now + REFRESH_TOKEN_TTL_MS);
  return { token, expiresAt: now + REFRESH_TOKEN_TTL_MS };
}

/** Row in ANY state (active / revoked / expired) or null — reuse
 *  detection needs to see revoked rows, so no filtering here. */
export function getRefreshToken(db, token) {
  return db.prepare(
    `SELECT token_hash, ig_user_id_hash, created_at, expires_at, revoked_at
     FROM refresh_tokens WHERE token_hash = ?`,
  ).get(hashToken(token)) ?? null;
}

/** Atomically revoke one active, unexpired credential (rotation).
 *  Returns the row, or null when it was already revoked/expired/unknown. */
export function rotateRefreshToken(db, token) {
  const row = db.prepare(
    `UPDATE refresh_tokens SET revoked_at = ?
     WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
     RETURNING ig_user_id_hash`,
  ).get(Date.now(), hashToken(token), Date.now());
  return row ?? null;
}

/** Revoke every active credential for a user (reuse detected). */
export function revokeRefreshTokensForUser(db, igUserIdHash) {
  return db.prepare(
    `UPDATE refresh_tokens SET revoked_at = ?
     WHERE ig_user_id_hash = ? AND revoked_at IS NULL`,
  ).run(Date.now(), igUserIdHash).changes;
}

// ---------------------------------------------------------------------------
// Temp media index
// ---------------------------------------------------------------------------

export function insertMedia(db, { mediaId, igUserIdHash, contentType, bytes, deleteToken, expiresAt }) {
  db.prepare(
    `INSERT INTO media_files (media_id, ig_user_id_hash, content_type, bytes,
       delete_token_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(mediaId, igUserIdHash, contentType, bytes, hashToken(deleteToken), Date.now(), expiresAt);
}

export function getMedia(db, mediaId) {
  return db.prepare(`SELECT * FROM media_files WHERE media_id = ?`).get(mediaId) ?? null;
}

export function deleteMediaRow(db, mediaId) {
  return db.prepare(`DELETE FROM media_files WHERE media_id = ?`).run(mediaId).changes > 0;
}

export function listExpiredMedia(db, now = Date.now()) {
  return db.prepare(`SELECT media_id FROM media_files WHERE expires_at <= ?`).all(now);
}

export function bumpServedCount(db, mediaId) {
  db.prepare(`UPDATE media_files SET served_count = served_count + 1 WHERE media_id = ?`).run(mediaId);
}

// ---------------------------------------------------------------------------
// Anonymous download counts (aggregates only — no per-user rows)
// ---------------------------------------------------------------------------

const VALID_OS = new Set(["windows", "macos", "linux", "unknown"]);

export function recordDownload(db, { os, version }) {
  const safeOs = VALID_OS.has(String(os).toLowerCase()) ? String(os).toLowerCase() : "unknown";
  const safeVersion = String(version ?? "unknown").slice(0, 32).replace(/[^A-Za-z0-9._-]/g, "") || "unknown";
  const day = new Date().toISOString().slice(0, 10); // UTC day
  db.prepare(
    `INSERT INTO download_counts (day, os, version, count) VALUES (?, ?, ?, 1)
     ON CONFLICT (day, os, version) DO UPDATE SET count = count + 1`,
  ).run(day, safeOs, safeVersion);
  return { day, os: safeOs, version: safeVersion };
}

export function downloadStats(db, days = 30) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return db
    .prepare(
      `SELECT day, os, version, count FROM download_counts
       WHERE day >= ? ORDER BY day DESC, os, version`,
    )
    .all(since);
}

// ---------------------------------------------------------------------------
// Web relay + OAuth 2.1 (see src/relay.js, migrations/003_relay.sql)
// Hashes only: relay secret, client secret, authorization code and
// access/refresh tokens are stored as SHA-256 hex, never in plain text.
// ---------------------------------------------------------------------------

export function getRelay(db, relayId) {
  return db.prepare(
    `SELECT relay_id, secret_hash, created_at, last_enroll_at
     FROM relays WHERE relay_id = ?`,
  ).get(relayId) ?? null;
}

/** Insert a new relay. Returns false when the id already exists (the caller
 *  then verifies the secret against the stored hash — re-enroll). */
export function createRelay(db, { relayId, secretHash }) {
  const now = Date.now();
  const r = db.prepare(
    `INSERT INTO relays (relay_id, secret_hash, created_at, last_enroll_at)
     VALUES (?, ?, ?, ?) ON CONFLICT (relay_id) DO NOTHING`,
  ).run(relayId, secretHash, now, now);
  return r.changes > 0;
}

export function touchRelayEnroll(db, relayId) {
  db.prepare(`UPDATE relays SET last_enroll_at = ? WHERE relay_id = ?`).run(Date.now(), relayId);
}

/** Delete a relay and everything it owns (clients, codes, tokens). */
export function deleteRelay(db, relayId) {
  db.prepare(`DELETE FROM relay_oauth_tokens WHERE relay_id = ?`).run(relayId);
  db.prepare(`DELETE FROM relay_oauth_codes WHERE relay_id = ?`).run(relayId);
  db.prepare(`DELETE FROM relay_oauth_clients WHERE relay_id = ?`).run(relayId);
  return db.prepare(`DELETE FROM relays WHERE relay_id = ?`).run(relayId).changes > 0;
}

export function createRelayClient(db, c) {
  db.prepare(
    `INSERT INTO relay_oauth_clients
       (id, relay_id, client_id, client_name, client_secret_hash,
        token_endpoint_auth_method, redirect_uris, grant_types,
        application_type, scope, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    c.id, c.relayId, c.clientId, c.clientName, c.clientSecretHash ?? null,
    c.tokenEndpointAuthMethod ?? "none", JSON.stringify(c.redirectUris),
    JSON.stringify(c.grantTypes ?? ["authorization_code", "refresh_token"]),
    c.applicationType ?? null, c.scope ?? "mcp", Date.now(),
  );
  return getRelayClientByRecordId(db, c.id);
}

export function getRelayClientByClientId(db, relayId, clientId) {
  return db.prepare(
    `SELECT * FROM relay_oauth_clients WHERE relay_id = ? AND client_id = ?`,
  ).get(relayId, clientId) ?? null;
}

export function getRelayClientByRecordId(db, recordId) {
  return db.prepare(
    `SELECT * FROM relay_oauth_clients WHERE id = ?`,
  ).get(recordId) ?? null;
}

/** Connected clients only: a registration with no active (unexpired,
 *  unrevoked) token — never approved, expired, or revoked — is not
 *  "connected" and must not show in the bridge UI. The registration row
 *  itself is kept (see revokeRelayClient) so the same web AI can
 *  reconnect through a fresh approval instead of a dead end. */
export function listRelayClients(db, relayId) {
  return db.prepare(
    `SELECT c.id, c.client_id, c.client_name, c.scope, c.created_at, c.last_used_at
     FROM relay_oauth_clients c
     WHERE c.relay_id = ?
       AND EXISTS (SELECT 1 FROM relay_oauth_tokens t
                   WHERE t.client_record_id = c.id
                     AND t.revoked_at IS NULL AND t.expires_at > ?)
     ORDER BY c.created_at ASC`,
  ).all(relayId, Date.now());
}

export function countRelayClients(db, relayId) {
  return db.prepare(
    `SELECT COUNT(*) AS n FROM relay_oauth_clients WHERE relay_id = ?`,
  ).get(relayId)?.n ?? 0;
}

/** Update last_used_at, at most once a minute per client (MCP calls are
 *  frequent; this row is display metadata, not an audit log). */
export function touchRelayClient(db, recordId) {
  db.prepare(
    `UPDATE relay_oauth_clients SET last_used_at = ?
     WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`,
  ).run(Date.now(), recordId, Date.now() - 60_000);
}

/** Revoke one connected client: delete its tokens and pending codes so
 *  access dies immediately, but KEEP the DCR/CIMD registration row.
 *  Deleting the registration dead-ended reconnects ("Unknown client" —
 *  web AIs do not re-register on their own); keeping it means the same
 *  client_id can authorize again, which still needs a fresh approval
 *  in the bridge app, so no access is restored silently. The client
 *  disappears from listRelayClients because it has no active token.
 *  Scoped to the relay so one bridge can never revoke another's
 *  client. Returns false if unknown; revoking an already-revoked
 *  client is a no-op success. */
export function revokeRelayClient(db, relayId, recordId) {
  const row = db.prepare(
    `SELECT id, client_id FROM relay_oauth_clients WHERE relay_id = ? AND id = ?`,
  ).get(relayId, recordId);
  if (!row) return false;
  db.prepare(`DELETE FROM relay_oauth_tokens WHERE client_record_id = ?`).run(recordId);
  db.prepare(`DELETE FROM relay_oauth_codes WHERE client_record_id = ? OR (relay_id = ? AND client_id = ?)`).run(recordId, relayId, row.client_id);
  return true;
}

/** Delete up to `limit` oldest registrations that hold no active token
 *  and no live code. Revoked/never-approved registrations are kept for
 *  reconnect (above), so without this a DCR spam run could fill the
 *  per-relay client cap with dead rows the user cannot clear from the
 *  UI (they are not listed). Only called when a new registration would
 *  exceed the cap; a pruned client simply registers again. */
export function pruneInactiveRelayClients(db, relayId, limit) {
  const now = Date.now();
  const rows = db.prepare(
    `SELECT c.id FROM relay_oauth_clients c
     WHERE c.relay_id = ?
       AND NOT EXISTS (SELECT 1 FROM relay_oauth_tokens t
                       WHERE t.client_record_id = c.id
                         AND t.revoked_at IS NULL AND t.expires_at > ?)
       AND NOT EXISTS (SELECT 1 FROM relay_oauth_codes k
                       WHERE k.client_record_id = c.id
                         AND k.used_at IS NULL AND k.expires_at > ?)
     ORDER BY c.created_at ASC LIMIT ?`,
  ).all(relayId, now, now, limit);
  for (const row of rows) {
    db.prepare(`DELETE FROM relay_oauth_tokens WHERE client_record_id = ?`).run(row.id);
    db.prepare(`DELETE FROM relay_oauth_codes WHERE client_record_id = ?`).run(row.id);
    db.prepare(`DELETE FROM relay_oauth_clients WHERE id = ?`).run(row.id);
  }
  return rows.length;
}

export function createRelayCode(db, c) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO relay_oauth_codes
       (code_hash, relay_id, client_record_id, client_id, client_name,
        redirect_uri, code_challenge, scope, resource, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    c.codeHash, c.relayId, c.clientRecordId ?? null, c.clientId, c.clientName,
    c.redirectUri, c.codeChallenge, c.scope ?? "mcp", c.resource, now, c.expiresAt,
  );
}

/** Peek at a code in any state (validation happens before consumption). */
export function getRelayCode(db, codeHash) {
  return db.prepare(
    `SELECT * FROM relay_oauth_codes WHERE code_hash = ?`,
  ).get(codeHash) ?? null;
}

/** Atomically consume a code: succeeds once, only while unexpired. */
export function consumeRelayCode(db, codeHash) {
  const row = db.prepare(
    `UPDATE relay_oauth_codes SET used_at = ?
     WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
     RETURNING *`,
  ).get(Date.now(), codeHash, Date.now());
  return row ?? null;
}

export function createRelayToken(db, t) {
  db.prepare(
    `INSERT INTO relay_oauth_tokens
       (token_hash, relay_id, client_record_id, client_id, kind, family_id,
        scope, resource, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    t.tokenHash, t.relayId, t.clientRecordId, t.clientId, t.kind, t.familyId,
    t.scope ?? "mcp", t.resource, Date.now(), t.expiresAt,
  );
}

/** Token row in ANY state (active / revoked / expired) or null — refresh
 *  reuse detection needs to see revoked rows. */
export function getRelayToken(db, tokenHash) {
  return db.prepare(
    `SELECT * FROM relay_oauth_tokens WHERE token_hash = ?`,
  ).get(tokenHash) ?? null;
}

/** Atomically revoke one active, unexpired token (refresh rotation).
 *  Returns the row, or null when already revoked/expired/unknown. */
export function revokeRelayToken(db, tokenHash) {
  const row = db.prepare(
    `UPDATE relay_oauth_tokens SET revoked_at = ?
     WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
     RETURNING *`,
  ).get(Date.now(), tokenHash, Date.now());
  return row ?? null;
}

/** Revoke every active token in a rotation family (refresh reuse). */
export function revokeRelayTokenFamily(db, familyId) {
  return db.prepare(
    `UPDATE relay_oauth_tokens SET revoked_at = ?
     WHERE family_id = ? AND revoked_at IS NULL`,
  ).run(Date.now(), familyId).changes;
}

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

/** Delete expired OAuth states / tickets / media rows. Files are deleted by
 *  the sweeper in media.js, which calls listExpiredMedia() first. */
export function purgeExpired(db, now = Date.now()) {
  const states = db.prepare(
    `DELETE FROM oauth_states WHERE created_at < ? AND completed_at IS NULL`,
  ).run(now - OAUTH_STATE_TTL_MS).changes;
  const completed = db.prepare(
    `DELETE FROM oauth_states WHERE completed_at IS NOT NULL AND completed_at < ?`,
  ).run(now - OAUTH_COMPLETION_TTL_MS).changes;
  const tickets = db.prepare(`DELETE FROM upload_tickets WHERE expires_at <= ?`).run(now).changes;
  // Expired refresh rows only — revoked-but-unexpired rows must stay
  // so reuse of a rotated credential is still detected.
  const refresh = db.prepare(`DELETE FROM refresh_tokens WHERE expires_at <= ?`).run(now).changes;
  // Relay OAuth: expired codes and tokens (revoked refresh rows stay until
  // expiry so reuse is still detected — same rule as refresh_tokens).
  const relayCodes = db.prepare(`DELETE FROM relay_oauth_codes WHERE expires_at <= ?`).run(now).changes;
  const relayTokens = db.prepare(`DELETE FROM relay_oauth_tokens WHERE expires_at <= ?`).run(now).changes;
  return { states, completed, tickets, refresh, relayCodes, relayTokens };
}
