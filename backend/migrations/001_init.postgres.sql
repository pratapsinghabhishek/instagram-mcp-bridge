-- 001_init.postgres.sql — Postgres equivalent of 001_init.sql (SQLite).
-- Use this when moving off the free-tier ephemeral disk (see backend/README.md
-- "SQLite -> Postgres"). Same tables, same rules: NO Instagram access token,
-- NO plain IG user id, NO IP, NO user agent is ever stored.
--
-- How to switch:
--   1. Create a free Postgres database (Neon / Supabase / Render free tier).
--   2. Run: psql "$DATABASE_URL" -f migrations/001_init.postgres.sql
--   3. Set DATABASE_URL in the hosted environment.
--   4. Install the only extra dependency the Postgres path needs:
--        npm install pg
--      and point src/db.js at the Postgres adapter (see the TODO at the top
--      of src/db.js — the SQL below is written so the queries translate
--      1:1; only the driver calls change).
--   5. Keep using SQLite locally — nothing about local dev changes.

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO meta (key, value) VALUES ('schema_version', '1')
  ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  delivery_token_hash TEXT NOT NULL,
  return_to TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  used_at BIGINT,
  completed_at BIGINT,
  ig_user_id_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_created
  ON oauth_states (created_at);

CREATE TABLE IF NOT EXISTS upload_tickets (
  ticket_hash TEXT PRIMARY KEY,
  ig_user_id_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  uploads_used INTEGER NOT NULL DEFAULT 0,
  max_uploads INTEGER NOT NULL DEFAULT 5
);
CREATE INDEX IF NOT EXISTS idx_upload_tickets_expires
  ON upload_tickets (expires_at);

CREATE TABLE IF NOT EXISTS media_files (
  media_id TEXT PRIMARY KEY,
  ig_user_id_hash TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes BIGINT NOT NULL,
  delete_token_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  served_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_media_files_expires
  ON media_files (expires_at);

CREATE TABLE IF NOT EXISTS download_counts (
  day TEXT NOT NULL,
  os TEXT NOT NULL,
  version TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, os, version)
);

