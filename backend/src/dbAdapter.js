/**
 * dbAdapter.js — picks the database backend for the server.
 *
 *   DATABASE_URL set    -> Postgres (src/db-pg.js, pg Pool) — hosted deploys
 *   DATABASE_URL unset  -> SQLite (src/db.js, node:sqlite) — local dev
 *
 * Both adapters export the same functions with the same names, argument
 * shapes and return shapes; the Postgres ones are async, the SQLite ones
 * are sync. Callers ALWAYS `await` the db functions — awaiting a sync
 * return value is a no-op — so the same call sites work for both.
 *
 * The `pg` package is loaded ONLY when DATABASE_URL is set (top-level
 * await + dynamic import below). Local dev never touches `pg`, so the
 * SQLite path stays zero-dependency even though `pg` is in package.json.
 *
 * `openDatabase({ databaseUrl, dbPath })` returns the handle to pass as
 * the first argument to every db function: a pg Pool in Postgres mode, a
 * DatabaseSync in SQLite mode. `closeDatabase(handle)` closes either.
 */
import * as sqlite from "./db.js";

export const isPostgres = Boolean(process.env.DATABASE_URL);

// Loaded only in Postgres mode — see header.
const pg = isPostgres ? await import("./db-pg.js") : null;
const impl = pg ?? sqlite;

export const {
  OAUTH_STATE_TTL_MS,
  OAUTH_COMPLETION_TTL_MS,
  UPLOAD_TICKET_TTL_MS,
  UPLOAD_TICKET_MAX_UPLOADS,
  REFRESH_TOKEN_TTL_MS,
} = sqlite;

export const createOAuthState = impl.createOAuthState;
export const consumeOAuthState = impl.consumeOAuthState;
export const completeOAuthState = impl.completeOAuthState;
export const findCompletedStateByDeliveryToken = impl.findCompletedStateByDeliveryToken;
export const createUploadTicket = impl.createUploadTicket;
export const countRecentTickets = impl.countRecentTickets;
export const getUploadTicket = impl.getUploadTicket;
export const consumeUploadTicketUse = impl.consumeUploadTicketUse;
export const createRefreshToken = impl.createRefreshToken;
export const getRefreshToken = impl.getRefreshToken;
export const rotateRefreshToken = impl.rotateRefreshToken;
export const revokeRefreshTokensForUser = impl.revokeRefreshTokensForUser;
export const insertMedia = impl.insertMedia;
export const getMedia = impl.getMedia;
export const deleteMediaRow = impl.deleteMediaRow;
export const listExpiredMedia = impl.listExpiredMedia;
export const bumpServedCount = impl.bumpServedCount;
export const recordDownload = impl.recordDownload;
export const downloadStats = impl.downloadStats;
export const purgeExpired = impl.purgeExpired;

export async function openDatabase({ databaseUrl, dbPath }) {
  if (databaseUrl) {
    // pg was loaded at import time (DATABASE_URL was set then).
    return pg.openPgDb(databaseUrl);
  }
  return sqlite.openDb(dbPath);
}

export async function closeDatabase(db) {
  if (!db) return;
  if (isPostgres) {
    await pg.closeDb(db);
  } else if (typeof db.close === "function") {
    db.close();
  }
}
