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

const MIGRATIONS = ["001_init.sql", "002_refresh_tokens.sql"].map((f) =>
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
  return { states, completed, tickets, refresh };
}
