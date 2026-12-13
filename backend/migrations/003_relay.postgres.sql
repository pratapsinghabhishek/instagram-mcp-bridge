-- 003_relay.postgres.sql — Postgres equivalent of 003_relay.sql (SQLite).
-- Web-relay + OAuth 2.1 tables. Hashes only; no plain secret/code/token,
-- and no Instagram token ever. See the SQLite file for the full notes.

CREATE TABLE IF NOT EXISTS relays (
  relay_id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_enroll_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS relay_oauth_clients (
  id TEXT PRIMARY KEY,
  relay_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_secret_hash TEXT,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  redirect_uris TEXT NOT NULL,
  grant_types TEXT NOT NULL,
  application_type TEXT,
  scope TEXT NOT NULL DEFAULT 'mcp',
  created_at BIGINT NOT NULL,
  last_used_at BIGINT,
  UNIQUE (relay_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_relay_clients_relay
  ON relay_oauth_clients (relay_id);

CREATE TABLE IF NOT EXISTS relay_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  relay_id TEXT NOT NULL,
  client_record_id TEXT,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'mcp',
  resource TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_relay_codes_relay
  ON relay_oauth_codes (relay_id);

CREATE TABLE IF NOT EXISTS relay_oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  relay_id TEXT NOT NULL,
  client_record_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  family_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'mcp',
  resource TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_relay_tokens_relay
  ON relay_oauth_tokens (relay_id);
CREATE INDEX IF NOT EXISTS idx_relay_tokens_client
  ON relay_oauth_tokens (client_record_id);
CREATE INDEX IF NOT EXISTS idx_relay_tokens_family
  ON relay_oauth_tokens (family_id);
