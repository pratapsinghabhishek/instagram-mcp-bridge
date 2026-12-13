/**
 * db-pg.js — Postgres adapter for the backend (hosted deploys: Render + Neon).
 *
 * Same exported functions, same names, same argument shapes and same return
 * shapes as src/db.js (SQLite) — only the driver calls change
 * (DatabaseSync prepare/run/get/all -> pg Pool query with $1 placeholders).
 * The ONLY deliberate difference: these functions are async (they return
 * Promises), because Postgres I/O is async. Callers `await` them; awaiting
 * the SQLite versions works too, so the same call sites work for both.
 *
 * Privacy rules are identical to db.js — this adapter stores NO Instagram
 * access token, NO plain IG user id, NO IP address, NO user agent, NO
 * caption, NO user filename. Only hashes (SHA-256) of tokens / IG user ids.
 *
 * BIGINT columns (unix-ms timestamps, byte counts) are parsed to JS numbers
 * by pg by default as STRINGS — this file registers a type parser so they
 * come back as numbers, exactly like the SQLite rows. Values here are unix
 * milliseconds (~1.8e12), far below Number.MAX_SAFE_INTEGER, so no
 * precision is lost.
 *
 * SSL: pass the DATABASE_URL through unchanged. Neon connection strings
 * carry `?sslmode=require` and node-postgres honours it (TLS on, no local
 * CA file needed). Do NOT append ssl options here — the URL is the config.
 *
 * Pool size is deliberately small (max 5): Neon free compute is 0.25 CU
 * and Render free is 0.1 CPU / 512 MB. The backend is low-traffic — OAuth
 * callbacks and ticket trades, a few queries each — so 5 is plenty.
 */
import pg from "pg";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hashToken } from "./security.js";
import {
  OAUTH_STATE_TTL_MS,
  OAUTH_COMPLETION_TTL_MS,
  UPLOAD_TICKET_TTL_MS,
  UPLOAD_TICKET_MAX_UPLOADS,
  REFRESH_TOKEN_TTL_MS,
} from "./db.js";

export {
  OAUTH_STATE_TTL_MS,
  OAUTH_COMPLETION_TTL_MS,
  UPLOAD_TICKET_TTL_MS,
  UPLOAD_TICKET_MAX_UPLOADS,
  REFRESH_TOKEN_TTL_MS,
};

const { Pool, types } = pg;

// BIGINT (OID 20) -> JS number. See header: unix-ms values are safe.
types.setTypeParser(20, (v) => parseInt(v, 10));

const MIGRATIONS = ["001_init.postgres.sql", "002_refresh_tokens.postgres.sql", "003_relay.postgres.sql"].map((f) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "migrations", f), "utf8"),
);

/**
 * Open a Postgres connection pool and apply the schema (CREATE TABLE IF NOT
 * EXISTS — safe to run on every boot). The migration query itself proves
 * the connection works, so a bad DATABASE_URL fails fast here, not on the
 * first user request. Returns the Pool; callers pass it as the `db` handle
 * to every function below, exactly like the SQLite DatabaseSync object.
 */
export async function openPgDb(connectionString) {
  if (!connectionString) throw new Error("DATABASE_URL is not set — cannot open Postgres");
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on("error", (err) => {
    // Idle-client errors must not crash the server silently; log and keep
    // going — the next query opens a fresh client.
    console.error(`[pg] idle client error: ${err.message}`);
  });
  for (const m of MIGRATIONS) await pool.query(m);
  return pool;
}

/** Close the pool (server shutdown). No-op-safe. */
export async function closeDb(pool) {
  if (pool && typeof pool.end === "function") await pool.end();
}

// ---------------------------------------------------------------------------
// OAuth states
// ---------------------------------------------------------------------------

export async function createOAuthState(db, { state, deliveryToken, returnTo }) {
  await db.query(
    `INSERT INTO oauth_states (state, delivery_token_hash, return_to, created_at)
     VALUES ($1, $2, $3, $4)`,
    [state, hashToken(deliveryToken), returnTo, Date.now()],
  );
}

/**
 * Atomically consume a state: only succeeds when it exists, is unused and
 * is younger than OAUTH_STATE_TTL_MS. Returns the row, or null.
 * A consumed state can never be replayed — the callback URL is single-use.
 */
export async function consumeOAuthState(db, state) {
  const { rows } = await db.query(
    `UPDATE oauth_states SET used_at = $1
     WHERE state = $2 AND used_at IS NULL AND created_at > $3
     RETURNING state, delivery_token_hash, return_to, created_at`,
    [Date.now(), state, Date.now() - OAUTH_STATE_TTL_MS],
  );
  return rows[0] ?? null;
}

/** Mark a consumed state completed (callback succeeded). Keeps the row so the
 *  local installer can trade the delivery token for an upload ticket. */
export async function completeOAuthState(db, state, igUserId) {
  await db.query(
    `UPDATE oauth_states SET completed_at = $1, ig_user_id_hash = $2 WHERE state = $3`,
    [Date.now(), hashToken(String(igUserId)), state],
  );
}

/**
 * Find a completed state by delivery token (for POST /media/ticket).
 * Returns the row only when completed within OAUTH_COMPLETION_TTL_MS.
 * The delivery token itself is never stored — only its hash.
 */
export async function findCompletedStateByDeliveryToken(db, deliveryToken) {
  const { rows } = await db.query(
    `SELECT state, return_to, completed_at, ig_user_id_hash
     FROM oauth_states
     WHERE delivery_token_hash = $1 AND completed_at IS NOT NULL
       AND completed_at > $2`,
    [hashToken(deliveryToken), Date.now() - OAUTH_COMPLETION_TTL_MS],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Upload tickets
// ---------------------------------------------------------------------------

export async function createUploadTicket(db, { ticket, igUserIdHash }) {
  const now = Date.now();
  await db.query(
    `INSERT INTO upload_tickets (ticket_hash, ig_user_id_hash, created_at, expires_at, max_uploads)
     VALUES ($1, $2, $3, $4, $5)`,
    [hashToken(ticket), igUserIdHash, now, now + UPLOAD_TICKET_TTL_MS, UPLOAD_TICKET_MAX_UPLOADS],
  );
  return { ticket, expiresAt: now + UPLOAD_TICKET_TTL_MS, maxUploads: UPLOAD_TICKET_MAX_UPLOADS };
}

/** How many upload tickets this IG user has been issued in the last 24h.
 *  Used to cap ticket minting (see media.js): a delivery token must not
 *  become an unlimited ticket factory. */
export async function countRecentTickets(db, igUserIdHash, sinceMs = Date.now() - UPLOAD_TICKET_TTL_MS) {
  const { rows } = await db.query(
    `SELECT COUNT(*) AS n FROM upload_tickets
     WHERE ig_user_id_hash = $1 AND created_at > $2`,
    [igUserIdHash, sinceMs],
  );
  return rows[0]?.n ?? 0;
}

/** Look up a ticket without consuming it (used for the upload pre-check). */
export async function getUploadTicket(db, ticket) {
  const { rows } = await db.query(
    `SELECT ticket_hash, ig_user_id_hash, expires_at, uploads_used, max_uploads
     FROM upload_tickets WHERE ticket_hash = $1`,
    [hashToken(ticket)],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.expires_at <= Date.now() || row.uploads_used >= row.max_uploads) return null;
  return row;
}

/** Atomically count one upload against a ticket. Returns the row (with
 *  ig_user_id_hash) if the ticket had a use left, otherwise null. */
export async function consumeUploadTicketUse(db, ticket) {
  const { rows } = await db.query(
    `UPDATE upload_tickets SET uploads_used = uploads_used + 1
     WHERE ticket_hash = $1 AND expires_at > $2 AND uploads_used < max_uploads
     RETURNING ig_user_id_hash`,
    [hashToken(ticket), Date.now()],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Refresh credentials (rotating, single-use — see media.js)
// ---------------------------------------------------------------------------

export async function createRefreshToken(db, { token, igUserIdHash }) {
  const now = Date.now();
  await db.query(
    `INSERT INTO refresh_tokens (token_hash, ig_user_id_hash, created_at, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [hashToken(token), igUserIdHash, now, now + REFRESH_TOKEN_TTL_MS],
  );
  return { token, expiresAt: now + REFRESH_TOKEN_TTL_MS };
}

export async function getRefreshToken(db, token) {
  const { rows } = await db.query(
    `SELECT token_hash, ig_user_id_hash, created_at, expires_at, revoked_at
     FROM refresh_tokens WHERE token_hash = $1`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

export async function rotateRefreshToken(db, token) {
  const { rows } = await db.query(
    `UPDATE refresh_tokens SET revoked_at = $1
     WHERE token_hash = $2 AND revoked_at IS NULL AND expires_at > $1
     RETURNING ig_user_id_hash`,
    [Date.now(), hashToken(token)],
  );
  return rows[0] ?? null;
}

export async function revokeRefreshTokensForUser(db, igUserIdHash) {
  const { rowCount } = await db.query(
    `UPDATE refresh_tokens SET revoked_at = $1
     WHERE ig_user_id_hash = $2 AND revoked_at IS NULL`,
    [Date.now(), igUserIdHash],
  );
  return rowCount;
}

// ---------------------------------------------------------------------------
// Temp media index
// ---------------------------------------------------------------------------

export async function insertMedia(db, { mediaId, igUserIdHash, contentType, bytes, deleteToken, expiresAt }) {
  await db.query(
    `INSERT INTO media_files (media_id, ig_user_id_hash, content_type, bytes,
       delete_token_hash, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [mediaId, igUserIdHash, contentType, bytes, hashToken(deleteToken), Date.now(), expiresAt],
  );
}

export async function getMedia(db, mediaId) {
  const { rows } = await db.query(`SELECT * FROM media_files WHERE media_id = $1`, [mediaId]);
  return rows[0] ?? null;
}

export async function deleteMediaRow(db, mediaId) {
  const { rowCount } = await db.query(`DELETE FROM media_files WHERE media_id = $1`, [mediaId]);
  return rowCount > 0;
}

export async function listExpiredMedia(db, now = Date.now()) {
  const { rows } = await db.query(`SELECT media_id FROM media_files WHERE expires_at <= $1`, [now]);
  return rows;
}

export async function bumpServedCount(db, mediaId) {
  await db.query(`UPDATE media_files SET served_count = served_count + 1 WHERE media_id = $1`, [mediaId]);
}

// ---------------------------------------------------------------------------
// Anonymous download counts (aggregates only — no per-user rows)
// ---------------------------------------------------------------------------

const VALID_OS = new Set(["windows", "macos", "linux", "unknown"]);

export async function recordDownload(db, { os, version }) {
  const safeOs = VALID_OS.has(String(os).toLowerCase()) ? String(os).toLowerCase() : "unknown";
  const safeVersion = String(version ?? "unknown").slice(0, 32).replace(/[^A-Za-z0-9._-]/g, "") || "unknown";
  const day = new Date().toISOString().slice(0, 10); // UTC day
  await db.query(
    `INSERT INTO download_counts (day, os, version, count) VALUES ($1, $2, $3, 1)
     ON CONFLICT (day, os, version) DO UPDATE SET count = count + 1`,
    [day, safeOs, safeVersion],
  );
  return { day, os: safeOs, version: safeVersion };
}

export async function downloadStats(db, days = 30) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const { rows } = await db.query(
    `SELECT day, os, version, count FROM download_counts
     WHERE day >= $1 ORDER BY day DESC, os, version`,
    [since],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Web relay + OAuth 2.1 (see src/relay.js, migrations/003_relay.postgres.sql)
// Hashes only — identical rules to src/db.js.
// ---------------------------------------------------------------------------

export async function getRelay(db, relayId) {
  const { rows } = await db.query(
    `SELECT relay_id, secret_hash, created_at, last_enroll_at
     FROM relays WHERE relay_id = $1`,
    [relayId],
  );
  return rows[0] ?? null;
}

export async function createRelay(db, { relayId, secretHash }) {
  const now = Date.now();
  const { rowCount } = await db.query(
    `INSERT INTO relays (relay_id, secret_hash, created_at, last_enroll_at)
     VALUES ($1, $2, $3, $4) ON CONFLICT (relay_id) DO NOTHING`,
    [relayId, secretHash, now, now],
  );
  return rowCount > 0;
}

export async function touchRelayEnroll(db, relayId) {
  await db.query(`UPDATE relays SET last_enroll_at = $1 WHERE relay_id = $2`, [Date.now(), relayId]);
}

export async function deleteRelay(db, relayId) {
  await db.query(`DELETE FROM relay_oauth_tokens WHERE relay_id = $1`, [relayId]);
  await db.query(`DELETE FROM relay_oauth_codes WHERE relay_id = $1`, [relayId]);
  await db.query(`DELETE FROM relay_oauth_clients WHERE relay_id = $1`, [relayId]);
  const { rowCount } = await db.query(`DELETE FROM relays WHERE relay_id = $1`, [relayId]);
  return rowCount > 0;
}

export async function createRelayClient(db, c) {
  await db.query(
    `INSERT INTO relay_oauth_clients
       (id, relay_id, client_id, client_name, client_secret_hash,
        token_endpoint_auth_method, redirect_uris, grant_types,
        application_type, scope, created_at, last_used_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL)`,
    [
      c.id, c.relayId, c.clientId, c.clientName, c.clientSecretHash ?? null,
      c.tokenEndpointAuthMethod ?? "none", JSON.stringify(c.redirectUris),
      JSON.stringify(c.grantTypes ?? ["authorization_code", "refresh_token"]),
      c.applicationType ?? null, c.scope ?? "mcp", Date.now(),
    ],
  );
  return getRelayClientByRecordId(db, c.id);
}

export async function getRelayClientByClientId(db, relayId, clientId) {
  const { rows } = await db.query(
    `SELECT * FROM relay_oauth_clients WHERE relay_id = $1 AND client_id = $2`,
    [relayId, clientId],
  );
  return rows[0] ?? null;
}

export async function getRelayClientByRecordId(db, recordId) {
  const { rows } = await db.query(
    `SELECT * FROM relay_oauth_clients WHERE id = $1`,
    [recordId],
  );
  return rows[0] ?? null;
}

/** Connected clients only (active token required) — see src/db.js. */
export async function listRelayClients(db, relayId) {
  const { rows } = await db.query(
    `SELECT c.id, c.client_id, c.client_name, c.scope, c.created_at, c.last_used_at
     FROM relay_oauth_clients c
     WHERE c.relay_id = $1
       AND EXISTS (SELECT 1 FROM relay_oauth_tokens t
                   WHERE t.client_record_id = c.id
                     AND t.revoked_at IS NULL AND t.expires_at > $2)
     ORDER BY c.created_at ASC`,
    [relayId, Date.now()],
  );
  return rows;
}

export async function countRelayClients(db, relayId) {
  const { rows } = await db.query(
    `SELECT COUNT(*) AS n FROM relay_oauth_clients WHERE relay_id = $1`,
    [relayId],
  );
  return rows[0]?.n ?? 0;
}

export async function touchRelayClient(db, recordId) {
  await db.query(
    `UPDATE relay_oauth_clients SET last_used_at = $1
     WHERE id = $2 AND (last_used_at IS NULL OR last_used_at < $3)`,
    [Date.now(), recordId, Date.now() - 60_000],
  );
}

/** Revoke: tokens/codes deleted, registration kept — see src/db.js. */
export async function revokeRelayClient(db, relayId, recordId) {
  const { rows } = await db.query(
    `SELECT id, client_id FROM relay_oauth_clients WHERE relay_id = $1 AND id = $2`,
    [relayId, recordId],
  );
  if (!rows[0]) return false;
  await db.query(`DELETE FROM relay_oauth_tokens WHERE client_record_id = $1`, [recordId]);
  await db.query(`DELETE FROM relay_oauth_codes WHERE client_record_id = $1 OR (relay_id = $2 AND client_id = $3)`, [recordId, relayId, rows[0].client_id]);
  return true;
}

/** Prune oldest inactive registrations — see src/db.js. */
export async function pruneInactiveRelayClients(db, relayId, limit) {
  const now = Date.now();
  const { rows } = await db.query(
    `SELECT c.id FROM relay_oauth_clients c
     WHERE c.relay_id = $1
       AND NOT EXISTS (SELECT 1 FROM relay_oauth_tokens t
                       WHERE t.client_record_id = c.id
                         AND t.revoked_at IS NULL AND t.expires_at > $2)
       AND NOT EXISTS (SELECT 1 FROM relay_oauth_codes k
                       WHERE k.client_record_id = c.id
                         AND k.used_at IS NULL AND k.expires_at > $2)
     ORDER BY c.created_at ASC LIMIT $3`,
    [relayId, now, limit],
  );
  for (const row of rows) {
    await db.query(`DELETE FROM relay_oauth_tokens WHERE client_record_id = $1`, [row.id]);
    await db.query(`DELETE FROM relay_oauth_codes WHERE client_record_id = $1`, [row.id]);
    await db.query(`DELETE FROM relay_oauth_clients WHERE id = $1`, [row.id]);
  }
  return rows.length;
}

export async function createRelayCode(db, c) {
  await db.query(
    `INSERT INTO relay_oauth_codes
       (code_hash, relay_id, client_record_id, client_id, client_name,
        redirect_uri, code_challenge, scope, resource, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      c.codeHash, c.relayId, c.clientRecordId ?? null, c.clientId, c.clientName,
      c.redirectUri, c.codeChallenge, c.scope ?? "mcp", c.resource, Date.now(), c.expiresAt,
    ],
  );
}

export async function getRelayCode(db, codeHash) {
  const { rows } = await db.query(
    `SELECT * FROM relay_oauth_codes WHERE code_hash = $1`,
    [codeHash],
  );
  return rows[0] ?? null;
}

export async function consumeRelayCode(db, codeHash) {
  const { rows } = await db.query(
    `UPDATE relay_oauth_codes SET used_at = $1
     WHERE code_hash = $2 AND used_at IS NULL AND expires_at > $1
     RETURNING *`,
    [Date.now(), codeHash],
  );
  return rows[0] ?? null;
}

export async function createRelayToken(db, t) {
  await db.query(
    `INSERT INTO relay_oauth_tokens
       (token_hash, relay_id, client_record_id, client_id, kind, family_id,
        scope, resource, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      t.tokenHash, t.relayId, t.clientRecordId, t.clientId, t.kind, t.familyId,
      t.scope ?? "mcp", t.resource, Date.now(), t.expiresAt,
    ],
  );
}

export async function getRelayToken(db, tokenHash) {
  const { rows } = await db.query(
    `SELECT * FROM relay_oauth_tokens WHERE token_hash = $1`,
    [tokenHash],
  );
  return rows[0] ?? null;
}

export async function revokeRelayToken(db, tokenHash) {
  const { rows } = await db.query(
    `UPDATE relay_oauth_tokens SET revoked_at = $1
     WHERE token_hash = $2 AND revoked_at IS NULL AND expires_at > $1
     RETURNING *`,
    [Date.now(), tokenHash],
  );
  return rows[0] ?? null;
}

export async function revokeRelayTokenFamily(db, familyId) {
  const { rowCount } = await db.query(
    `UPDATE relay_oauth_tokens SET revoked_at = $1
     WHERE family_id = $2 AND revoked_at IS NULL`,
    [Date.now(), familyId],
  );
  return rowCount;
}

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

/** Delete expired OAuth states / tickets / media rows. Files are deleted by
 *  the sweeper in media.js, which calls listExpiredMedia() first. */
export async function purgeExpired(db, now = Date.now()) {
  const states = await db.query(
    `DELETE FROM oauth_states WHERE created_at < $1 AND completed_at IS NULL`,
    [now - OAUTH_STATE_TTL_MS],
  );
  const completed = await db.query(
    `DELETE FROM oauth_states WHERE completed_at IS NOT NULL AND completed_at < $1`,
    [now - OAUTH_COMPLETION_TTL_MS],
  );
  const tickets = await db.query(`DELETE FROM upload_tickets WHERE expires_at <= $1`, [now]);
  const refresh = await db.query(`DELETE FROM refresh_tokens WHERE expires_at <= $1`, [now]);
  const relayCodes = await db.query(`DELETE FROM relay_oauth_codes WHERE expires_at <= $1`, [now]);
  const relayTokens = await db.query(`DELETE FROM relay_oauth_tokens WHERE expires_at <= $1`, [now]);
  return { states: states.rowCount, completed: completed.rowCount, tickets: tickets.rowCount, refresh: refresh.rowCount, relayCodes: relayCodes.rowCount, relayTokens: relayTokens.rowCount };
}
