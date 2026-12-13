/**
 * connect.ts — "Connect Instagram" built into the bridge binary
 * (`--connect` mode), so download users can connect without a source
 * checkout. This is the packaged version of the reference listener
 * in backend/src/local-callback-listener.js (kept for backend tests);
 * behaviour is identical:
 *
 *   1. Generate a one-time delivery token HERE, print (and try to
 *      open) <BACKEND>/oauth/instagram/start?return_to=http://
 *      127.0.0.1:<port>/oauth-result&delivery_token=<random>.
 *      The backend only ever sees its hash; the callback page must
 *      present it back — that stops a random website POSTing a fake
 *      token into this PC.
 *   2. Listen on 127.0.0.1 only. On the verified POST, append/update
 *      the account in config.json `accounts` (0600, other keys
 *      preserved; reconnect updates in place; legacy .env account
 *      migrated first as "default", .env never deleted).
 *   3. First account ever: IG_USER_ID + IG_DRY_RUN=false go to .env
 *      (never the token). Then trade the delivery token for an
 *      upload ticket + rotating refresh credential and save those
 *      (MEDIA_UPLOAD_TICKET / MEDIA_REFRESH_TOKEN / BRIDGE_BACKEND_URL).
 *   4. Move the token into the OS credential store immediately
 *      (token-store path, verified read-back; plain text kept only
 *      if the store is unavailable). Print success, exit.
 *
 * Usage: <binary> --connect [--backend URL] [--port N] [--no-open]
 *        [--stay] [--env PATH] [--config PATH]
 */
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { bridgeDir, config } from "./config.js";
import { upsertEnvFile } from "./env-file.js";
import { migratePlaintextTokens, setForceTokenMigration } from "./accounts.js";

export interface ConnectOptions {
  backend?: string;
  port?: number;
  envPath?: string;
  configPath?: string;
  stay?: boolean;
  openBrowser?: boolean;
  log?: (msg: string) => void;
  /** Called after one successful connect (tests / exit handling). */
  onConnected?: (info: { id: string; username: string; reconnected: boolean }) => void;
  /** Called once the loopback listener is up, with the backend start URL (GUI button). */
  onReady?: (startUrl: string) => void;
  /** Called on listener failure or a verified delivery that could not be saved (GUI state). */
  onError?: (message: string) => void;
}

export function deriveAccountId(username: string | null, igUserId: string): string {
  const slug = String(username || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || `ig-${String(igUserId).slice(-4)}`;
}

function validExpiresAt(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

interface Paths { envPath: string; configPath: string }

function readConfigJson(p: string): Record<string, unknown> {
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function writeConfigJson(p: string, cfg: Record<string, unknown>): void {
  writeFileSync(p, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(p, 0o600); } catch { /* best-effort */ }
}

function readLegacyEnvAccount(envPath: string): { igUserId: string; igAccessToken: string } | null {
  if (!existsSync(envPath)) return null;
  const pairs: Record<string, string> = {};
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) pairs[m[1]] = m[2].trim();
  }
  return pairs.IG_USER_ID && pairs.IG_ACCESS_TOKEN
    ? { igUserId: pairs.IG_USER_ID, igAccessToken: pairs.IG_ACCESS_TOKEN }
    : null;
}

type Entry = Record<string, unknown>;
function isStoredAccount(e: unknown): e is Entry {
  if (!e || typeof e !== "object") return false;
  const a = e as Entry;
  const hasToken =
    (typeof a.ig_access_token === "string" && a.ig_access_token.trim()) ||
    (typeof a.ig_access_token_dpapi === "string" && a.ig_access_token_dpapi.trim()) ||
    (typeof a.token_ref === "string" && a.token_ref.trim());
  return typeof a.id === "string" && a.id.trim() !== "" &&
    typeof a.ig_user_id === "string" && a.ig_user_id.trim() !== "" && Boolean(hasToken);
}

/** Append/reconnect one account in config.json. Same rules as the reference listener. */
export function upsertAccount(
  paths: Paths,
  input: { igUserId: string; igUsername: string | null; accessToken: string; expiresAt: unknown },
): { id: string; username: string; reconnected: boolean; isFirstAccount: boolean; defaultAccountId: string | null } {
  const cfg = readConfigJson(paths.configPath);
  const rawList = Array.isArray(cfg.accounts) ? cfg.accounts : [];
  const accounts = rawList.filter((e) => e && typeof e === "object") as Entry[];
  const hadAccounts = accounts.some(isStoredAccount);
  const legacy = hadAccounts ? null : readLegacyEnvAccount(paths.envPath);
  let migratedLegacy = false;
  if (!hadAccounts && legacy) {
    accounts.push({ id: "default", username: "default", ig_user_id: legacy.igUserId, ig_access_token: legacy.igAccessToken, token_expires_at: null });
    migratedLegacy = true;
  }
  const id = deriveAccountId(input.igUsername, input.igUserId);
  const username = input.igUsername ? String(input.igUsername) : id;
  const existing = accounts.find((a) => isStoredAccount(a) && a.id === id);
  let reconnected = false;
  if (existing) {
    existing.ig_access_token = input.accessToken;
    // A reconnect supersedes any previously stored OS-store copy.
    delete existing.ig_access_token_dpapi;
    delete existing.token_ref;
    existing.token_expires_at = validExpiresAt(input.expiresAt);
    existing.username = username;
    reconnected = true;
  } else {
    accounts.push({ id, username, ig_user_id: String(input.igUserId), ig_access_token: input.accessToken, token_expires_at: validExpiresAt(input.expiresAt) });
  }
  cfg.accounts = accounts;
  const isFirstAccount = !hadAccounts && !migratedLegacy;
  if (isFirstAccount) cfg.default_account_id = id;
  else if (migratedLegacy && !cfg.default_account_id) cfg.default_account_id = "default";
  writeConfigJson(paths.configPath, cfg);
  return { id, username, reconnected, isFirstAccount, defaultAccountId: (cfg.default_account_id as string) ?? null };
}

function tryOpenBrowser(url: string): void {
  const [file, argv] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] :
    process.platform === "darwin" ? ["open", [url]] :
    ["xdg-open", [url]];
  execFile(file as string, argv as string[], () => { /* printed URL is the fallback */ });
}

export function startConnect(opts: ConnectOptions = {}): Server {
  const backend = (opts.backend || config.backendUrl).replace(/\/$/, "");
  const port = opts.port ?? 8791;
  const paths: Paths = {
    envPath: opts.envPath ?? join(bridgeDir(), ".env"),
    configPath: opts.configPath ?? join(bridgeDir(), "config.json"),
  };
  const log = opts.log ?? ((m: string) => console.log(m));
  const deliveryToken = randomBytes(32).toString("base64url");
  const usingDefaultPaths = !opts.envPath && !opts.configPath;

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    // Chrome Private Network Access: the backend callback page is a
    // public https origin POSTing to this loopback listener, so its
    // preflight carries Access-Control-Request-Private-Network: true
    // and is blocked unless we answer with this header (live failure
    // 2026-12-13: token obtained, delivery blocked, copy-token
    // fallback shown). Safe here: the one-time deliveryToken in the
    // body is still verified before anything is saved.
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    if (req.method === "GET" && url.pathname === "/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "listening", backend }));
    }
    if (req.method !== "POST" || url.pathname !== "/oauth-result") {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "not_found" }));
    }
    let body = "";
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      if (tooBig) return;
      body += c;
      if (body.length > 65536) {
        tooBig = true;
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "body_too_large" }));
        req.destroy();
      }
    });
    req.on("end", async () => {
      if (tooBig) return;
      let verified = false;
      try {
        const data = JSON.parse(body);
        if (data.deliveryToken !== deliveryToken) {
          res.writeHead(403, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "bad_delivery_token" }));
        }
        verified = true;
        // Verified error delivery from the backend callback page: the
        // connection failed on Facebook/Meta's side, so end the waiting
        // state now with the plain reason instead of timing out.
        if (typeof data.error === "string" && data.error) {
          const message = String(data.message ?? "")
            .replace(/[<>\u0000-\u001f]/g, " ")
            .trim()
            .slice(0, 500) ||
            "Facebook could not finish the connection. Please click Connect Instagram and try again.";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: data.error }));
          log(`Instagram connection failed: ${message}`);
          opts.onError?.(message);
          if (!opts.stay) server.close(() => process.exit(1));
          return;
        }
        if (!data.igUserId || !data.accessToken) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "missing_token" }));
        }
        const added = upsertAccount(paths, {
          igUserId: String(data.igUserId),
          igUsername: data.igUsername ? String(data.igUsername) : null,
          accessToken: String(data.accessToken),
          expiresAt: data.expiresAt ?? (data.expiresIn ? Date.now() + Number(data.expiresIn) * 1000 : null),
        });
        if (added.isFirstAccount) {
          // IG_USER_ID + live mode to .env — never the token.
          upsertEnvFile(paths.envPath, { IG_USER_ID: String(data.igUserId), IG_DRY_RUN: "false" });
          log("Live mode on (IG_DRY_RUN=false in .env) — posts still need your approval each time. Set IG_DRY_RUN=true to simulate instead.");
        }
        log(`Saved Instagram account "${added.id}" (@${added.username}) to ${paths.configPath}${added.reconnected ? " (re-connected, token updated)" : " (new account)"}. Default account: ${added.defaultAccountId ?? "(none set)"}. Token never printed.`);
        // Move the token into the OS credential store right away
        // (verified read-back; plain text kept only on failure).
        // Only for the default config location — migratePlaintextTokens
        // resolves paths through bridgeDir().
        if (usingDefaultPaths) {
          setForceTokenMigration(true);
          for (const r of migratePlaintextTokens()) log(`Token storage (${r.account_id}): ${r.detail}`);
        }
        // Trade the delivery token for an upload ticket + refresh credential.
        try {
          const r = await fetch(`${backend}/media/ticket`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ delivery_token: deliveryToken }),
          });
          if (r.ok) {
            const t = (await r.json()) as Record<string, unknown>;
            const values: Record<string, string> = { MEDIA_UPLOAD_TICKET: String(t.upload_ticket), BRIDGE_BACKEND_URL: backend };
            if (typeof t.refresh_token === "string" && t.refresh_token) values.MEDIA_REFRESH_TOKEN = t.refresh_token;
            upsertEnvFile(paths.envPath, values);
            log(values.MEDIA_REFRESH_TOKEN
              ? "Saved upload ticket (24h, 5 uploads) + refresh credential — local-file posts will renew the ticket automatically, no daily reconnect."
              : "Saved MEDIA_UPLOAD_TICKET (24h, 5 uploads) to .env.");
          } else {
            log("Could not get an upload ticket (non-fatal) — temp uploads will need a reconnect.");
          }
        } catch {
          log("Backend unreachable for upload ticket (non-fatal).");
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, account: { id: added.id, username: added.username }, reconnected: added.reconnected, default_account_id: added.defaultAccountId }));
        log("Instagram connected. You can close the browser tab.");
        opts.onConnected?.({ id: added.id, username: added.username, reconnected: added.reconnected });
        if (!opts.stay) server.close(() => process.exit(0));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json", message: err instanceof Error ? err.message : String(err) }));
        // Only a verified delivery may fail the GUI flow — a stray or
        // forged POST must not cancel a real connect in progress.
        if (verified) opts.onError?.("Facebook approved the connection, but the bridge could not save it on this PC. Please click Connect Instagram and try again.");
      }
    });
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    opts.onError?.(err.code === "EADDRINUSE"
      ? "Another connection attempt is already using the local connect port. Close it, then click Connect Instagram again."
      : "The bridge could not start the local connection listener. Please click Connect Instagram and try again.");
  });
  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    const actual = typeof addr === "object" && addr ? addr.port : port;
    const start = new URL(`${backend}/oauth/instagram/start`);
    start.searchParams.set("return_to", `http://127.0.0.1:${actual}/oauth-result`);
    start.searchParams.set("delivery_token", deliveryToken);
    log(`Local OAuth listener on http://127.0.0.1:${actual} (loopback only)`);
    log(`Accounts will be saved to ${paths.configPath} (.env only for the first account).`);
    log("Open this URL to connect Instagram:");
    log(start.toString());
    opts.onReady?.(start.toString());
    if (opts.openBrowser !== false) tryOpenBrowser(start.toString());
  });
  return server;
}
