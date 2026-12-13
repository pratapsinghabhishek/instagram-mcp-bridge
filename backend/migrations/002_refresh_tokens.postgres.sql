-- 002_refresh_tokens.postgres.sql — Postgres equivalent (see SQLite file).
-- Applied automatically on startup by src/db-pg.js after 001.
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  ig_user_id_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user
  ON refresh_tokens (ig_user_id_hash);
