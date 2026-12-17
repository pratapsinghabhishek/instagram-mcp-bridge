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
import { configDir, config, ensureParentDir } from "./config.js";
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
  /** Result-poll interval in ms (default 2000; tests use a short one). */
  pollIntervalMs?: number;
  /** Disable backend result polling (direct browser POST only). */
  disablePolling?: boolean;
  /** "unified" (default main route, no Page needed), "facebook" (Page-linked, cross-post) or "instagram" (legacy Instagram Login). */
  route?: "facebook" | "instagram" | "unified";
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
  ensureParentDir(p);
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
  input: { igUserId: string; igUsername: string | null; accessToken: string; expiresAt: unknown;
    route?: "facebook" | "instagram" | "unified"; pageId?: string | null; pageName?: string | null },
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
  const route = input.route === "instagram" || input.route === "unified" ? input.route : "facebook";
  let id = deriveAccountId(input.igUsername, input.igUserId);
  const username = input.igUsername ? String(input.igUsername) : id;
  let existing = accounts.find((a) => isStoredAccount(a) && a.id === id);
  // Same Instagram account connected via BOTH routes: keep both entries.
  // The Instagram-Login token cannot post to a Facebook Page, and the
  // Facebook token is what cross-posting/scheduling need — overwriting
  // one with the other would silently break that. Second entry gets a
  // route suffix; the user picks it for cross-posts.
  if (existing && (existing.route === "instagram" || existing.route === "unified" ? existing.route : "facebook") !== route) {
    id = `${id}-${route === "instagram" ? "ig" : route === "unified" ? "uni" : "fb"}`;
    existing = accounts.find((a) => isStoredAccount(a) && a.id === id);
  }
  let reconnected = false;
  if (existing) {
    existing.ig_access_token = input.accessToken;
    // A reconnect supersedes any previously stored OS-store copy.
    delete existing.ig_access_token_dpapi;
    delete existing.token_ref;
    existing.token_expires_at = validExpiresAt(input.expiresAt);
    existing.username = username;
    existing.route = route;
    existing.page_id = input.pageId ?? null;
    existing.page_name = input.pageName ?? null;
    existing.ig_user_id = String(input.igUserId);
    reconnected = true;
  } else {
    accounts.push({ id, username, ig_user_id: String(input.igUserId), ig_access_token: input.accessToken, token_expires_at: validExpiresAt(input.expiresAt),
      route, page_id: input.pageId ?? null, page_name: input.pageName ?? null });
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
    envPath: opts.envPath ?? join(configDir(), ".env"),
    configPath: opts.configPath ?? join(configDir(), "config.json"),
  };
  const log = opts.log ?? ((m: string) => console.log(m));
  const deliveryToken = randomBytes(32).toString("base64url");
  // Pickup code: generated by the SERVER at callback time and shown
  // only on the callback page; the user types it into the app
  // (submitPickupCode). It never travels in any URL and a crafted
  // start link cannot choose it — that was the token-theft hole
  // found 2026-12-16. Polling only starts once a code is entered
  // (the browser fast path may still finish first, delivering to
  // this loopback listener which only exists because the user
  // clicked Connect in this app).
  let pickupCode: string | null = null;
  const usingDefaultPaths = !opts.envPath && !opts.configPath;

  // --- Outcome handling, shared by both delivery channels -------------
  // Fast path: the backend callback page POSTs to this listener from
  // the user's browser. That is blocked by Private Network Access in
  // some browsers (live 2026-12-13, Edge), so the bridge ALSO polls
  // the backend over HTTPS with the delivery token and picks the
  // result up itself. Whichever arrives first wins; the other copy
  // is discarded server-side. `settled` makes double-save impossible.
  let settled = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const stopPolling = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };
  const discardServerCopy = () => {
    fetch(`${backend}/oauth/instagram/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delivery_token: deliveryToken, pickup_code: pickupCode ?? "", discard: true }),
    }).catch(() => { /* TTL cleans it up within 10 minutes */ });
  };

  async function handleOutcome(data: Record<string, unknown>, beforeNotify?: (out: { ok: boolean; error?: string }) => void): Promise<{ ok: boolean; error?: string }> {
    if (settled) return { ok: true };
    if (typeof data.error === "string" && data.error) {
      settled = true; stopPolling(); discardServerCopy();
      const message = String(data.message ?? "")
        .replace(/[<> -]/g, " ")
        .trim()
        .slice(0, 500) ||
        "Facebook could not finish the connection. Please click Connect Instagram and try again.";
      log(`Instagram connection failed: ${message}`);
      beforeNotify?.({ ok: false, error: data.error });
      opts.onError?.(message);
      if (!opts.stay) server.close(() => process.exit(1));
      return { ok: false, error: data.error };
    }
    if (!data.igUserId || !data.accessToken) return { ok: false, error: "missing_token" };
    settled = true; stopPolling(); discardServerCopy();
    const added = upsertAccount(paths, {
      igUserId: String(data.igUserId),
      igUsername: data.igUsername ? String(data.igUsername) : null,
      accessToken: String(data.accessToken),
      expiresAt: data.expiresAt ?? (data.expiresIn ? Date.now() + Number(data.expiresIn) * 1000 : null),
      route: data.route === "instagram" || data.route === "unified" || data.route === "facebook" ? data.route : (opts.route ?? "unified"),
      pageId: data.pageId ? String(data.pageId) : null,
      pageName: data.pageName ? String(data.pageName) : null,
    });
    if (added.isFirstAccount) {
      upsertEnvFile(paths.envPath, { IG_USER_ID: String(data.igUserId), IG_DRY_RUN: "false" });
      log("Live mode on (IG_DRY_RUN=false in .env) — posts still need your approval each time. Set IG_DRY_RUN=true to simulate instead.");
    }
    log(`Saved Instagram account "${added.id}" (@${added.username}) to ${paths.configPath}${added.reconnected ? " (re-connected, token updated)" : " (new account)"}. Default account: ${added.defaultAccountId ?? "(none set)"}. Token never printed.`);
    if (usingDefaultPaths) {
      setForceTokenMigration(true);
      for (const r of migratePlaintextTokens()) log(`Token storage (${r.account_id}): ${r.detail}`);
    }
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
    log("Instagram connected. You can close the browser tab.");
    beforeNotify?.({ ok: true });
    opts.onConnected?.({ id: added.id, username: added.username, reconnected: added.reconnected });
    if (!opts.stay) server.close(() => process.exit(0));
    return { ok: true };
  }

  async function pollOnce(): Promise<void> {
    if (settled || !pickupCode) return;
    try {
      const r = await fetch(`${backend}/oauth/instagram/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delivery_token: deliveryToken, pickup_code: pickupCode }),
      });
      if (!r.ok) return; // backend waking up / rate limited — next tick
      const j = (await r.json()) as Record<string, unknown>;
      if (j.status === "ready" && j.result && typeof j.result === "object") {
        await handleOutcome(j.result as Record<string, unknown>);
      } else if (j.status === "error") {
        await handleOutcome({ error: j.error, message: j.message });
      }
      // status "pending": approval not finished yet — keep polling.
    } catch { /* offline / backend asleep — next tick */ }
  }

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
        // Respond BEFORE onConnected/onError: the GUI closes this
        // listener in those callbacks, which would kill the response.
        let responded = false;
        const respond = (out: { ok: boolean; error?: string }) => {
          if (responded) return; responded = true;
          res.writeHead(out.ok ? 200 : out.error === "missing_token" ? 400 : 200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
        };
        respond(await handleOutcome(data, respond));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json", message: err instanceof Error ? err.message : String(err) }));
        // Only a verified delivery may fail the GUI flow — a stray or
        // forged POST must not cancel a real connect in progress.
        if (verified) opts.onError?.("Facebook approved the connection, but the bridge could not save it on this PC. Please click Connect Instagram and try again.");
      }
    });
  });

  server.on("close", stopPolling);
  server.on("error", (err: NodeJS.ErrnoException) => {
    opts.onError?.(err.code === "EADDRINUSE"
      ? "Another connection attempt is already using the local connect port. Close it, then click Connect Instagram again."
      : "The bridge could not start the local connection listener. Please click Connect Instagram and try again.");
  });
  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    const actual = typeof addr === "object" && addr ? addr.port : port;
    const start = new URL(`${backend}/oauth/${opts.route === "instagram" ? "instagram-login" : opts.route === "facebook" ? "instagram" : "unified"}/start`);
    start.searchParams.set("return_to", `http://127.0.0.1:${actual}/oauth-result`);
    start.searchParams.set("delivery_token", deliveryToken);
    log(`Local OAuth listener on http://127.0.0.1:${actual} (loopback only)`);
    log(`Accounts will be saved to ${paths.configPath} (.env only for the first account).`);
    log("Open this URL to connect Instagram:");
    log(start.toString());
    opts.onReady?.(start.toString());
    if (!opts.disablePolling) {
      pollTimer = setInterval(() => { void pollOnce(); }, opts.pollIntervalMs ?? 2000);
      pollTimer.unref?.();
    }
    if (opts.openBrowser !== false) tryOpenBrowser(start.toString());
    log(`After approving on ${opts.route === "instagram" ? "Instagram" : opts.route === "facebook" ? "Facebook" : "Meta (Instagram or Facebook)"}, type the code shown on that page into the bridge app (never share it).`);
  });
  (server as Server & { submitPickupCode?: (code: string) => boolean }).submitPickupCode = (code: string) => {
    const clean = String(code || "").trim();
    if (!clean || settled) return false;
    pickupCode = clean;
    void pollOnce();
    return true;
  };
  return server;
}
