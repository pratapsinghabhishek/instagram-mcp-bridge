-- 003_relay.sql — web-relay + OAuth 2.1 for web AI clients (Claude/ChatGPT/
-- Gemini connect to a per-user MCP URL; the bridge on the user's PC dials
-- out and long-polls, so no inbound port is opened on the PC).
--
-- Stored: relay id + SHA-256 of the relay secret, OAuth client registrations
-- (DCR + CIMD), single-use authorization-code hashes, access/refresh token
-- hashes. NEVER stored: relay secret, client secret, code, or token in
-- plain text, and never any Instagram token (that never reaches this server
-- on the relay path at all).
--
-- Revoked refresh-token rows are kept until expiry so reuse of a rotated
-- refresh token can be detected and the whole token family revoked.

CREATE TABLE IF NOT EXISTS relays (
  relay_id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,            -- SHA-256 hex of the relay secret
  created_at INTEGER NOT NULL,          -- unix ms
  last_enroll_at INTEGER NOT NULL       -- unix ms
);

CREATE TABLE IF NOT EXISTS relay_oauth_clients (
  id TEXT PRIMARY KEY,                  -- unguessable record id (bridge UI)
  relay_id TEXT NOT NULL,
  client_id TEXT NOT NULL,              -- DCR-issued id, or CIMD https URL
  client_name TEXT NOT NULL,
  client_secret_hash TEXT,              -- NULL for public clients ("none")
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  redirect_uris TEXT NOT NULL,          -- JSON array, exact-match only
  grant_types TEXT NOT NULL,            -- JSON array
  application_type TEXT,                -- 'web' | 'native' | NULL
  scope TEXT NOT NULL DEFAULT 'mcp',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  UNIQUE (relay_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_relay_clients_relay
  ON relay_oauth_clients (relay_id);

CREATE TABLE IF NOT EXISTS relay_oauth_codes (
  code_hash TEXT PRIMARY KEY,           -- SHA-256 hex of the code
  relay_id TEXT NOT NULL,
  client_record_id TEXT,                -- NULL for CIMD until first token
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,         -- PKCE S256, required
  scope TEXT NOT NULL DEFAULT 'mcp',
  resource TEXT NOT NULL,               -- token audience (per-user MCP URL)
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_relay_codes_relay
  ON relay_oauth_codes (relay_id);

CREATE TABLE IF NOT EXISTS relay_oauth_tokens (
  token_hash TEXT PRIMARY KEY,          -- SHA-256 hex of access/refresh token
  relay_id TEXT NOT NULL,
  client_record_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- 'access' | 'refresh'
  family_id TEXT NOT NULL,              -- rotation family (reuse detection)
  scope TEXT NOT NULL DEFAULT 'mcp',
  resource TEXT NOT NULL,               -- audience, exact per-user MCP URL
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_relay_tokens_relay
  ON relay_oauth_tokens (relay_id);
CREATE INDEX IF NOT EXISTS idx_relay_tokens_client
  ON relay_oauth_tokens (client_record_id);
CREATE INDEX IF NOT EXISTS idx_relay_tokens_family
  ON relay_oauth_tokens (family_id);
