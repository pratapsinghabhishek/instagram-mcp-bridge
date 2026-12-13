#!/usr/bin/env node
/**
 * local-callback-listener.js — REFERENCE implementation for the installer.
 *
 * This is what the one-click installer runs on the USER'S OWN PC while the
 * user connects Instagram in the browser. It is NOT part of the hosted
 * backend — it listens on 127.0.0.1 only and exits after one successful
 * delivery (or --stay to keep listening).
 *
 * Flow:
 *   1. Installer starts this listener. It prints the backend OAuth start
 *      URL:  <BACKEND>/oauth/instagram/start?return_to=http://127.0.0.1:8791/oauth-result&delivery_token=<random>
 *      The delivery token is generated HERE — the installer knows it, the
 *      backend only ever sees its hash, and the callback page must present
 *      it back. That is what stops a random website from POSTing a fake
 *      token into the user's .env (the listener only accepts POSTs that
 *      carry the token it generated).
 *   2. User approves on Meta. The backend callback page POSTs the result
 *      from the user's browser to http://127.0.0.1:8791/oauth-result.
 *   3. This listener verifies the delivery token, then APPENDS the new
 *      account { id, username, ig_user_id, ig_access_token,
 *      token_expires_at } to the bridge's config.json `accounts` list
 *      (0600, every other key preserved). The short id is derived from
 *      the IG username; reconnecting an existing account updates its
 *      token/expiry in place — never a duplicate. A legacy single .env
 *      account is migrated into the list first (as id "default") so
 *      nothing is lost, and .env is never deleted. If this is the
 *      FIRST account ever, IG_USER_ID + IG_DRY_RUN=false are written
 *      to .env (never the token — config.json/OS store only) and the
 *      new account becomes the default. Then it asks the backend for an upload ticket
 *      (POST /media/ticket { delivery_token }) and stores that as
 *      MEDIA_UPLOAD_TICKET too — so the bridge can use temp uploads
 *      without ever sending the IG token to the backend again.
 *   4. Prints success and exits. The token lives on this PC only, in
 *      config.json, until the bridge migrates it into the OS
 *      credential store (DPAPI/Keychain/Secret Service).
 *
 * Usage:
 *   node src/local-callback-listener.js --backend https://ig-bridge.onrender.com
 *   node src/local-callback-listener.js --backend http://localhost:3000 --env ../.env --config ../config.json --stay
 *
 * The real installer will embed equivalent logic; this file exists so the
 * whole loop can be tested end-to-end locally today.
 */
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const BACKEND = (arg("--backend", "http://localhost:3000") || "http://localhost:3000").replace(/\/$/, "");
const PORT = Number(arg("--port", "8791"));
const ENV_PATH = arg("--env", join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env"));
// Where the bridge's config.json lives. Explicit --config (or
// BRIDGE_CONFIG_PATH) wins; default is the config.json next to this
// repo's root (backend/src/../../config.json). Never guessed by
// scanning the disk — the installer knows where it put the bridge.
const CONFIG_PATH =
  arg("--config", process.env.BRIDGE_CONFIG_PATH) ||
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "config.json");
const STAY = args.includes("--stay");

const deliveryToken = randomBytes(32).toString("base64url");

function upsertEnv(path, values) {
  let lines = [];
  if (existsSync(path)) lines = readFileSync(path, "utf8").split("\n");
  const out = [];
  const seen = new Set();
  for (const line of lines) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (m && m[1] in values) {
      out.push(`${m[1]}=${values[m[1]]}`);
      seen.add(m[1]);
    } else {
      out.push(line);
    }
  }
  for (const [k, v] of Object.entries(values)) if (!seen.has(k)) out.push(`${k}=${v}`);
  // Token lives in this file — create it private (0600) so other users on
  // a shared machine cannot read it. writeFileSync without mode would
  // leave a new file at 0644 (fixed in the 2026-12-03 security audit).
  // mode only applies on creation, so also tighten an existing file.
  writeFileSync(path, out.join("\n").replace(/\n{3,}/g, "\n\n"), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch {}
}

// --- Multi-account storage (config.json) -------------------------------
// Same shape the bridge reads in src/accounts.ts: `accounts` is an
// array of { id, username, ig_user_id, ig_access_token, token_expires_at }
// plus `default_account_id`. This listener is the ONLY writer of that
// list (besides the user's own hand-edit) — the OAuth delivery is how
// accounts get in, never a pasted token.

/** Short account id from an IG username: "stud.playz" -> "stud-playz". */
function deriveAccountId(username, igUserId) {
  const slug = String(username || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug) return slug;
  return `ig-${String(igUserId).slice(-4)}`;
}

/** Absolute token expiry (epoch ms) or null when unknown/invalid. */
function validExpiresAt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function readConfigJson() {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeConfigJson(cfg) {
  // Tokens live in this file — same 0600 rule as .env.
  writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(CONFIG_PATH, 0o600); } catch {}
}

/** The legacy single account from .env, if one is configured there. */
function readLegacyEnvAccount() {
  if (!existsSync(ENV_PATH)) return null;
  const pairs = {};
  for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) pairs[m[1]] = m[2].trim();
  }
  if (pairs.IG_USER_ID && pairs.IG_ACCESS_TOKEN) {
    return { igUserId: pairs.IG_USER_ID, igAccessToken: pairs.IG_ACCESS_TOKEN };
  }
  return null;
}

function isStoredAccount(e) {
  return (
    e && typeof e === "object" &&
    typeof e.id === "string" && e.id.trim() &&
    typeof e.ig_user_id === "string" && e.ig_user_id.trim() &&
    typeof e.ig_access_token === "string" && e.ig_access_token.trim()
  );
}

/**
 * Append (or reconnect) one account in config.json. Returns
 * { id, username, reconnected, isFirstAccount, defaultAccountId }.
 *
 * Rules:
 * - Existing id (derived from the username) -> update its token and
 *   expiry in place, report reconnected:true. Never a duplicate.
 * - No accounts list + legacy .env account -> migrate the .env account
 *   first as { id: "default", username: "default" } so the list is
 *   complete and nothing is lost. .env is never deleted or overwritten.
 *   The previous effective default was that legacy account, so it
 *   stays the default (default_account_id: "default").
 * - First account ever (no list, no legacy) -> it becomes the default.
 * - A list that already exists keeps its default untouched.
 */
function upsertAccount({ igUserId, igUsername, accessToken, expiresAt }) {
  const cfg = readConfigJson();
  const rawList = Array.isArray(cfg.accounts) ? cfg.accounts : [];
  const accounts = rawList.filter((e) => e && typeof e === "object");
  const hadAccounts = accounts.some(isStoredAccount);
  const legacy = hadAccounts ? null : readLegacyEnvAccount();
  let migratedLegacy = false;
  if (!hadAccounts && legacy) {
    accounts.push({
      id: "default",
      username: "default",
      ig_user_id: legacy.igUserId,
      ig_access_token: legacy.igAccessToken,
      token_expires_at: null, // legacy .env account: expiry unknown, never guessed
    });
    migratedLegacy = true;
  }
  const id = deriveAccountId(igUsername, igUserId);
  const username = igUsername ? String(igUsername) : id;
  const existing = accounts.find((a) => isStoredAccount(a) && a.id === id);
  let reconnected = false;
  if (existing) {
    existing.ig_access_token = accessToken;
    existing.token_expires_at = validExpiresAt(expiresAt);
    existing.username = username;
    reconnected = true;
  } else {
    accounts.push({
      id,
      username,
      ig_user_id: String(igUserId),
      ig_access_token: accessToken,
      token_expires_at: validExpiresAt(expiresAt),
    });
  }
  cfg.accounts = accounts;
  const isFirstAccount = !hadAccounts && !migratedLegacy;
  if (isFirstAccount) {
    cfg.default_account_id = id;
  } else if (migratedLegacy && !cfg.default_account_id) {
    cfg.default_account_id = "default";
  }
  writeConfigJson(cfg);
  return { id, username, reconnected, isFirstAccount, defaultAccountId: cfg.default_account_id ?? null };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  // Chrome Private Network Access: public https callback page ->
  // loopback listener preflight needs this header or delivery is
  // blocked. Safe: deliveryToken in body still verified first.
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  if (req.method === "GET" && url.pathname === "/status") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ status: "listening", backend: BACKEND }));
  }
  if (req.method === "POST" && url.pathname === "/oauth-result") {
    let body = "";
    let tooBig = false;
    req.on("data", (c) => {
      if (tooBig) return;
      body += c;
      if (body.length > 65536) {
        // The delivery payload is a few hundred bytes; anything bigger
        // is not a real OAuth result. (Same body-cap rule as the
        // 2026-12-03 security audit applied to the bridge services.)
        tooBig = true;
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "body_too_large" }));
        req.destroy();
      }
    });
    req.on("end", async () => {
      if (tooBig) return;
      try {
        const data = JSON.parse(body);
        if (data.deliveryToken !== deliveryToken) {
          res.writeHead(403, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "bad_delivery_token" }));
        }
        // Verified error delivery from the backend callback page.
        if (typeof data.error === "string" && data.error) {
          const message = String(data.message ?? "").replace(/[<>\u0000-\u001f]/g, " ").trim().slice(0, 500) ||
            "Facebook could not finish the connection. Please try again.";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: data.error }));
          console.error(`Instagram connection failed: ${message}`);
          server.close(() => process.exit(1));
          return;
        }
        if (!data.igUserId || !data.accessToken) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "missing_token" }));
        }
        // Append the account to config.json (migrating a legacy .env
        // account first). The token is never printed or logged.
        const added = upsertAccount({
          igUserId: String(data.igUserId),
          igUsername: data.igUsername ? String(data.igUsername) : null,
          accessToken: String(data.accessToken),
          expiresAt: data.expiresAt ?? (data.expiresIn ? Date.now() + Number(data.expiresIn) * 1000 : null),
        });
        if (added.isFirstAccount) {
          // First account ever: write IG_USER_ID to .env (NOT the token —
          // the token lives only in config.json and is migrated into the
          // OS credential store by the bridge; a second plain-text copy
          // in .env would defeat that). Connecting Instagram is the
          // user's explicit "I want to post" step, so live mode is set
          // here too — otherwise the first post would silently simulate
          // in dry-run. Per-post approval still applies. Reversible:
          // set IG_DRY_RUN=true in .env to go back to simulation.
          upsertEnv(ENV_PATH, { IG_USER_ID: String(data.igUserId), IG_DRY_RUN: "false" });
          console.log("Live mode on (IG_DRY_RUN=false in .env) — posts still need your approval each time. Set IG_DRY_RUN=true to simulate instead.");
        }
        console.log(
          `Saved Instagram account "${added.id}" (@${added.username}) to ${CONFIG_PATH}` +
            (added.reconnected ? " (re-connected, token updated)." : " (new account).") +
            ` Default account: ${added.defaultAccountId ?? "(none set)"}. Token never printed.`,
        );
        // Trade the delivery token for an upload ticket (24h, 5 uploads).
        try {
          const r = await fetch(`${BACKEND}/media/ticket`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ delivery_token: deliveryToken }),
          });
          if (r.ok) {
            const t = await r.json();
            // BRIDGE_BACKEND_URL tells the bridge where to temp-upload
            // local files (it defaults to the hosted backend otherwise).
            const vals = { MEDIA_UPLOAD_TICKET: t.upload_ticket, BRIDGE_BACKEND_URL: BACKEND };
            if (t.refresh_token) vals.MEDIA_REFRESH_TOKEN = t.refresh_token;
            upsertEnv(ENV_PATH, vals);
            console.log("Saved MEDIA_UPLOAD_TICKET (24h, 5 uploads)" + (t.refresh_token ? " + MEDIA_REFRESH_TOKEN (auto-renews)" : "") + " to .env.");
          } else {
            console.log("Could not get an upload ticket (non-fatal) — temp uploads will need a reconnect.");
          }
        } catch {
          console.log("Backend unreachable for upload ticket (non-fatal).");
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            account: { id: added.id, username: added.username },
            reconnected: added.reconnected,
            default_account_id: added.defaultAccountId,
          }),
        );
        console.log("Instagram connected. You can close the browser tab.");
        if (!STAY) {
          server.close(() => process.exit(0));
        }
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json", message: err.message }));
      }
    });
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Local OAuth listener on http://127.0.0.1:${PORT} (loopback only)`);
  console.log(`Accounts will be saved to ${CONFIG_PATH} (.env only for the first account).`);
  console.log("Open this URL to connect Instagram:");
  const start = new URL(`${BACKEND}/oauth/instagram/start`);
  start.searchParams.set("return_to", `http://127.0.0.1:${PORT}/oauth-result`);
  start.searchParams.set("delivery_token", deliveryToken);
  console.log(start.toString());
});
