-- 002_refresh_tokens.sql — rotating refresh credentials for upload tickets.
-- Applied automatically on startup by src/db.js after 001 (CREATE TABLE
-- IF NOT EXISTS, safe on every boot and on existing production DBs).
--
-- A ticket lives 24h/5 uploads; without this the user reconnected
-- Instagram almost daily. The refresh credential is single-use and
-- rotates on every trade (30-day sliding expiry, hash only stored).
-- Presenting an already-rotated credential revokes the whole family
-- (reuse detection) and forces a reconnect.
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  ig_user_id_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,          -- unix ms
  expires_at INTEGER NOT NULL,          -- unix ms
  revoked_at INTEGER                    -- unix ms, set on rotation/reuse
);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user
  ON refresh_tokens (ig_user_id_hash);
