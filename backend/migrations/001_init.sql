-- 001_init.sql — SQLite schema for the Instagram MCP Bridge backend.
-- Applied automatically on startup by src/db.js (CREATE TABLE IF NOT EXISTS).
--
-- DESIGN RULE: this database stores NO Instagram access token (any lifetime),
-- NO plain Instagram user id, NO IP address, NO user agent, NO file content
-- after expiry. Anything the server must forget, it forgets by design.
--
-- Tables:
--   oauth_states     CSRF state for one OAuth run. Single-use, 10-min expiry.
--                    After a successful callback the row is completed (not
--                    deleted yet) so the local installer can trade the
--                    one-time delivery token for an upload ticket within 24h.
--   upload_tickets   Short-lived tickets (24h, max 5 uploads) that let a
--                    local bridge upload temp media WITHOUT sending the IG
--                    token to this server. Bound to a SHA-256 hash of the IG
--                    user id, never the id itself.
--   download_counts  Anonymous installer-download counter, aggregated per
--                    (day, os, version). No per-user rows exist at all.
--   media_files      Index of temp uploads: id, hash of owner, expiry,
--                    delete token hash. The file itself lives in storage
--                    (local dir or S3); this table is how the sweeper finds
--                    expired files. No caption, no filename of the user.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1');

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  delivery_token_hash TEXT NOT NULL,
  return_to TEXT NOT NULL,
  created_at INTEGER NOT NULL,          -- unix ms
  used_at INTEGER,                      -- unix ms, NULL until consumed
  completed_at INTEGER,                 -- unix ms, NULL until callback succeeds
  ig_user_id_hash TEXT                  -- SHA-256 of the IG user id, set on completion
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_created
  ON oauth_states (created_at);

CREATE TABLE IF NOT EXISTS upload_tickets (
  ticket_hash TEXT PRIMARY KEY,
  ig_user_id_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,          -- unix ms
  expires_at INTEGER NOT NULL,          -- unix ms
  uploads_used INTEGER NOT NULL DEFAULT 0,
  max_uploads INTEGER NOT NULL DEFAULT 5
);

CREATE INDEX IF NOT EXISTS idx_upload_tickets_expires
  ON upload_tickets (expires_at);

CREATE TABLE IF NOT EXISTS media_files (
  media_id TEXT PRIMARY KEY,
  ig_user_id_hash TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  delete_token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,          -- unix ms
  expires_at INTEGER NOT NULL,          -- unix ms
  served_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_media_files_expires
  ON media_files (expires_at);

CREATE TABLE IF NOT EXISTS download_counts (
  day TEXT NOT NULL,                    -- YYYY-MM-DD (UTC)
  os TEXT NOT NULL,                     -- windows | macos | linux | unknown
  version TEXT NOT NULL,                -- installer version, e.g. 1.0.0
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, os, version)
);

