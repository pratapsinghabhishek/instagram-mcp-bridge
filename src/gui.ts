/**
 * gui.ts — local web dashboard for normal (non-terminal) users.
 *
 * Double-clicking the binary used to open a terminal status screen.
 * Creators should not need a terminal: double-click (or --gui) now
 * starts this localhost-only server and opens the default browser.
 * --status keeps the terminal screen for tech users; an MCP client
 * launching over pipes (non-TTY) still gets the MCP stdio server,
 * untouched.
 *
 * Security:
 *  - binds 127.0.0.1 only, OS-picked free port
 *  - one-time random session token in the URL; every API route needs
 *    it as a header (constant-time compare)
 *  - Host must be loopback; Origin (when sent) must match this origin
 *  - token/app-secret from the setup form are used once server-side,
 *    never sent back to the browser, never logged
 *  - JSON body cap 1 MB, upload cap 100 MB, extension whitelist
 *  - idle auto-shutdown (default 15 min), uploads cleaned up
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { configDir, config, isSingleExecutable } from "./config.js";
import { listAccountsPublic } from "./accounts.js";
import { getStartupMode, getAutostartStatus, requestStartupModeChange, syncAutostartEntries, type StartupMode } from "./startup.js";
import { ffprobeAvailable } from "./validate.js";
import {
  completeSetup, completeOAuthSetup, startOAuthListener, buildFacebookOAuthUrl,
  newOAuthState, OAUTH_REDIRECT_URI, SETUP_PERMISSIONS,
  type SetupOptions, type OAuthListener, type CompleteSetupResult,
} from "./setup.js";
import { postReelCore, listPostsCore, type PostReelArgs } from "./tools.js";
import { entryPath } from "./status.js";
import { createUninstallRequest, consumeUninstallToken, performUninstall } from "./uninstall.js";
import {
  listAiClients, addAiClient, removeAiClient,
  type AiClientsOptions, type BridgeCommand,
} from "./ai-clients.js";
import { startConnect, type ConnectOptions } from "./connect.js";
import { getSharedRelay, RelayClient, type RelayOptions } from "./relay.js";

export const GUI_VERSION = "1.1.0-test";
const JSON_CAP = 1024 * 1024;
const UPLOAD_CAP = 100 * 1024 * 1024;
const UPLOAD_EXTS = new Set([".mp4", ".mov", ".jpg", ".jpeg", ".png", ".webp"]);

export interface GuiOptions {
  port?: number;
  openBrowser?: boolean;
  idleMs?: number;
  exitOnIdle?: boolean;
  log?: (msg: string) => void;
  /** Test seams (fake Meta API / temp paths / fake post). */
  setupOpts?: Omit<SetupOptions, "io">;
  postReelFn?: (args: PostReelArgs) => Promise<Record<string, unknown>>;
  listPostsFn?: (args: { limit?: number; account?: string }) => Promise<Record<string, unknown>>;
  uploadDir?: string;
  /** OAuth callback port (tests; 0 = any free port). */
  oauthPort?: number;
  /** AI-client detection/merge seams (tests use a temp home). */
  aiClientsOpts?: Omit<AiClientsOptions, "bridgeCommand">;
  /** One-click connect seams (tests: fake backend / temp paths). */
  connectOpts?: Pick<ConnectOptions, "backend" | "port" | "envPath" | "configPath">;
  connectFn?: typeof startConnect;
  /** One-click connect wait limit (default 10 minutes). */
  connectTimeoutMs?: number;
  /** Web-AI relay seams (tests: stubbed backend fetch / temp config). */
  relayOpts?: RelayOptions;
  relayClient?: RelayClient;
}

export interface GuiHandle {
  server: Server;
  url: string;
  token: string;
  port: number;
  close: () => Promise<void>;
}

function tokenOk(given: string | undefined, expected: string): boolean {
  if (!given || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function bridgeCommand(): BridgeCommand {
  return isSingleExecutable()
    ? { command: process.execPath }
    : { command: "node", args: [entryPath()] };
}

function mcpConfigJson(): string {
  const c = bridgeCommand();
  return JSON.stringify(
    { mcpServers: { "instagram-bridge": { command: c.command, ...(c.args ? { args: c.args } : {}) } } },
    null, 2,
  );
}

const AI_PROMPT =
  "Help me prepare an Instagram post. I will give you the topic or the video idea — " +
  "write a strong caption and 5–10 relevant hashtags for it. Keep the caption short and natural. " +
  "I will paste your caption into my Instagram Posting MCP Bridge dashboard, which publishes the post for me.";

export function startGui(opts: GuiOptions = {}): Promise<GuiHandle> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const token = randomBytes(24).toString("hex");
  const idleMs = opts.idleMs ?? 15 * 60_000;
  const uploadDir = opts.uploadDir ?? join(configDir(), ".gui-uploads");
  const uploads = new Map<string, { path: string; name: string }>();
  let idleTimer: NodeJS.Timeout | undefined;
  let closed = false;
  // One in-flight BYOA OAuth connect. Secret/token live only here, in
  // memory, and are cleared on finish; never sent to the browser.
  let oauthPending: {
    listener: OAuthListener;
    result: (CompleteSetupResult & { pendingToken?: string }) | null;
    error: string | null;
    done: boolean;
  } | null = null;
  // One-click Connect Instagram state. Only the username/reconnected
  // flag are ever exposed to the browser — never the token.
  type ConnectState = "starting" | "waiting" | "done" | "error" | "cancelled";
  let connectPending: {
    state: ConnectState;
    server: Server | null;
    timer: NodeJS.Timeout | null;
    result: { username: string; reconnected: boolean } | null;
    error: string | null;
  } | null = null;
  function stopConnectListener(): void {
    if (!connectPending) return;
    if (connectPending.timer) clearTimeout(connectPending.timer);
    connectPending.timer = null;
    const s = connectPending.server;
    connectPending.server = null;
    if (s) { try { s.close(); s.closeAllConnections?.(); } catch { /* already closed */ } }
  }

  // Web-AI relay: shared process-wide client in production (single
  // poll loop even if the GUI is reopened); tests inject their own.
  // The relay secret never reaches the browser — routes below only
  // expose status, the public Server URL, approvals and clients.
  const relay = opts.relayClient ?? (opts.relayOpts ? new RelayClient(opts.relayOpts) : getSharedRelay());

  const server = createServer((req, res) => {
    void handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
    });
  });

  function armIdle(): void {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      log("Bridge dashboard closed after 15 minutes idle. Double-click the bridge again any time.");
      void close().then(() => { if (opts.exitOnIdle) process.exit(0); });
    }, idleMs);
    idleTimer.unref?.();
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    if (oauthPending) { void oauthPending.listener.close(); oauthPending = null; }
    stopConnectListener(); connectPending = null;
    relay.stop();
    for (const u of uploads.values()) { try { rmSync(u.path, { force: true }); } catch { /* best effort */ } }
    uploads.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  function sendJson(res: ServerResponse, status: number, obj: unknown): void {
    const body = JSON.stringify(obj);
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(body);
  }
  function sendHtml(res: ServerResponse, html: string): void {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    });
    res.end(html);
  }

  async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > JSON_CAP) throw new Error("Request too large.");
      chunks.push(c);
    }
    if (!chunks.length) return {};
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const host = (req.headers.host ?? "").split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost") return sendJson(res, 403, { ok: false, error: "Local only." });
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) return sendJson(res, 403, { ok: false, error: "Bad origin." });
    armIdle();

    // Dashboard page itself needs the session token in the URL.
    if (req.method === "GET" && url.pathname === "/") {
      if (!tokenOk(url.searchParams.get("t") ?? undefined, token)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("This dashboard link has expired. Double-click the bridge again to get a fresh link.");
        return;
      }
      return sendHtml(res, DASHBOARD_HTML);
    }
    // Uninstall page: authorised by its own one-time uninstall token.
    if (req.method === "GET" && url.pathname === "/uninstall") {
      return sendHtml(res, UNINSTALL_HTML);
    }
    if (!url.pathname.startsWith("/api/")) return sendJson(res, 404, { ok: false, error: "Not found." });
    if (!tokenOk(req.headers["x-gui-token"] as string | undefined, token)) {
      return sendJson(res, 401, { ok: false, error: "Session expired — double-click the bridge again." });
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      return sendJson(res, 200, {
        ok: true, version: GUI_VERSION, dryRun: config.dryRun,
        accounts: listAccountsPublic(), startupMode: getStartupMode(),
        autostart: getAutostartStatus(), settingsFolder: configDir(),
        ffprobe: ffprobeAvailable(),
        mcpConfig: mcpConfigJson(), aiPrompt: AI_PROMPT,
        permissions: SETUP_PERMISSIONS, oauthRedirectUri: OAUTH_REDIRECT_URI,
      });
    }
    const aiOpts = (): AiClientsOptions => ({ ...(opts.aiClientsOpts ?? {}), bridgeCommand: bridgeCommand() });
    if (req.method === "GET" && url.pathname === "/api/ai-clients") {
      return sendJson(res, 200, { ok: true, clients: listAiClients(aiOpts()) });
    }
    if (req.method === "POST" && (url.pathname === "/api/ai-clients/add" || url.pathname === "/api/ai-clients/remove")) {
      const body = await readJson(req);
      const id = String(body.id ?? "");
      try {
        const r = url.pathname.endsWith("/add")
          ? await addAiClient(id, aiOpts())
          : await removeAiClient(id, aiOpts());
        return sendJson(res, r.ok ? 200 : 400, r);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/startup") {
      const body = await readJson(req);
      const mode = body.mode as StartupMode;
      if (mode !== "auto_start" && mode !== "on_demand") return sendJson(res, 400, { ok: false, error: "Unknown mode." });
      if (body.confirm !== true) return sendJson(res, 400, { ok: false, needs_confirmation: true, error: "Please confirm the switch first." });
      const r = await requestStartupModeChange(mode, true);
      return sendJson(res, r.ok ? 200 : 400, { ...r, startupMode: getStartupMode(), autostart: getAutostartStatus() });
    }

    // --- Web AI relay (all session-token authenticated, like every
    // /api route above; the relay secret is never sent to the browser) ---
    if (req.method === "GET" && url.pathname === "/api/relay/status") {
      const st = relay.status();
      let clients: unknown[] = [];
      let clientsError: string | null = null;
      if (st.enabled) {
        try { clients = await relay.listClients(); }
        catch { clientsError = "Could not load connected web AIs right now — the relay will keep retrying."; }
      }
      return sendJson(res, 200, { ok: true, ...st, clients, clientsError });
    }
    if (req.method === "POST" && url.pathname === "/api/relay/enable") {
      await readJson(req).catch(() => ({}));
      try {
        const st = await relay.enable();
        // If auto-start is on, add the relay login entry now so a
        // reboot does not silently disconnect web AIs.
        const sync = await syncAutostartEntries().catch(() => null);
        return sendJson(res, 200, {
          ok: true, ...st, autostart: getAutostartStatus(),
          ...(sync && !sync.ok ? { warning: `Web access is on, but the auto-start entry could not be updated: ${sync.error}` } : {}),
          ...(getStartupMode() !== "auto_start"
            ? { autostartHint: "Auto-start is off, so web AIs can only reach this PC while the bridge is running. Turn Auto-start at login ON in Status above to stay connected after a reboot." }
            : {}),
        });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/relay/disable") {
      await readJson(req).catch(() => ({}));
      try {
        const st = await relay.disable();
        // Remove the relay login entry; the wake helper stays.
        const sync = await syncAutostartEntries().catch(() => null);
        return sendJson(res, 200, {
          ok: true, ...st, autostart: getAutostartStatus(),
          ...(sync && !sync.ok ? { warning: `${st.warning ? st.warning + " " : ""}The auto-start entry could not be updated: ${sync.error}` } : {}),
        });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/relay/approval") {
      const body = await readJson(req);
      const decision = body.decision === "approve" ? "approve" : body.decision === "deny" ? "deny" : null;
      if (!decision || !body.id) return sendJson(res, 400, { ok: false, error: "Please choose Approve or Deny." });
      try {
        await relay.decideApproval(String(body.id), decision);
        return sendJson(res, 200, { ok: true, ...relay.status() });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/relay/clients/revoke") {
      const body = await readJson(req);
      const clientId = String(body.client_record_id ?? body.id ?? "");
      if (!clientId) return sendJson(res, 400, { ok: false, error: "No web AI selected." });
      try {
        await relay.revokeClient(clientId);
        return sendJson(res, 200, { ok: true, clients: await relay.listClients(true).catch(() => []) });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/connect/start") {
      if (connectPending && (connectPending.state === "starting" || connectPending.state === "waiting")) {
        return sendJson(res, 400, { ok: false, error: "A connection is already in progress. Finish it in the Facebook tab, or cancel it first." });
      }
      const pending: NonNullable<typeof connectPending> = { state: "starting", server: null, timer: null, result: null, error: null };
      connectPending = pending;
      const ready = new Promise<string>((resolve, reject) => {
        const fn = opts.connectFn ?? startConnect;
        try {
          pending.server = fn({
            backend: opts.connectOpts?.backend,
            port: opts.connectOpts?.port ?? 0,
            envPath: opts.connectOpts?.envPath ?? opts.setupOpts?.envPath,
            configPath: opts.connectOpts?.configPath ?? opts.setupOpts?.configPath,
            stay: true,
            openBrowser: false,
            log: () => { /* start URL carries the delivery token — never log it from the GUI */ },
            onReady: (startUrl) => { if (pending.state === "starting") pending.state = "waiting"; resolve(startUrl); },
            onConnected: (info) => {
              if (connectPending !== pending || pending.state === "cancelled") return;
              pending.state = "done";
              pending.result = { username: info.username, reconnected: info.reconnected };
              config.dryRun = false;
              process.env.IG_DRY_RUN = "false";
              stopConnectListener();
            },
            onError: (message) => {
              if (connectPending !== pending || pending.state === "cancelled" || pending.state === "done") return;
              pending.state = "error";
              pending.error = message;
              stopConnectListener();
              reject(new Error(message));
            },
          });
        } catch (e) {
          pending.state = "error";
          pending.error = "The bridge could not start the connection. Please click Connect Instagram and try again.";
          reject(e instanceof Error ? e : new Error(pending.error));
        }
      });
      let authUrl: string;
      try {
        authUrl = await ready;
      } catch {
        return sendJson(res, 400, { ok: false, error: pending.error ?? "The bridge could not start the connection. Please try again." });
      }
      pending.timer = setTimeout(() => {
        if (connectPending !== pending || pending.state !== "waiting") return;
        pending.state = "error";
        pending.error = "The connection timed out waiting for Facebook approval. Nothing was saved — click Connect Instagram to try again.";
        stopConnectListener();
      }, opts.connectTimeoutMs ?? 10 * 60_000);
      pending.timer.unref?.();
      return sendJson(res, 200, { ok: true, state: "waiting", authUrl });
    }
    if (req.method === "GET" && url.pathname === "/api/connect/status") {
      if (!connectPending) return sendJson(res, 200, { ok: true, state: "idle" });
      return sendJson(res, 200, {
        ok: true, state: connectPending.state,
        result: connectPending.result, error: connectPending.error,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/connect/cancel") {
      if (connectPending && (connectPending.state === "starting" || connectPending.state === "waiting")) {
        connectPending.state = "cancelled";
        stopConnectListener();
      }
      return sendJson(res, 200, { ok: true, state: connectPending?.state ?? "idle" });
    }

    if (req.method === "POST" && url.pathname === "/api/setup/oauth/start") {
      const body = await readJson(req);
      const appId = String(body.appId ?? "").trim();
      const appSecret = String(body.appSecret ?? "").trim();
      if (!appId || !appSecret) {
        return sendJson(res, 400, { ok: false, error: "Please enter your App ID and App Secret (App Dashboard → App settings → Basic)." });
      }
      if (oauthPending && !oauthPending.done) {
        return sendJson(res, 400, { ok: false, error: "A connection is already in progress. Finish it in the Facebook tab, or wait for it to time out." });
      }
      const state = newOAuthState();
      let listener: OAuthListener;
      try {
        listener = await startOAuthListener({ state, port: opts.oauthPort });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      const pending = { listener, result: null as (CompleteSetupResult & { pendingToken?: string }) | null, error: null as string | null, done: false };
      oauthPending = pending;
      void (async () => {
        try {
          const code = await listener.waitForCode;
          pending.result = await completeOAuthSetup(
            { appId, appSecret, code, redirectUri: listener.redirectUri },
            opts.setupOpts ?? {},
          );
          if (pending.result.ok) { config.dryRun = false; process.env.IG_DRY_RUN = "false"; }
        } catch (e) {
          pending.error = e instanceof Error ? e.message : String(e);
        } finally {
          pending.done = true;
          await listener.close();
        }
      })();
      const authUrl = buildFacebookOAuthUrl(appId, state, config.igApiVersion, listener.redirectUri);
      return sendJson(res, 200, { ok: true, authUrl, redirectUri: listener.redirectUri });
    }
    if (req.method === "GET" && url.pathname === "/api/setup/oauth/status") {
      if (!oauthPending) return sendJson(res, 200, { ok: true, state: "idle" });
      if (!oauthPending.done) return sendJson(res, 200, { ok: true, state: "waiting" });
      const { result, error } = oauthPending;
      // Strip pendingToken — it must never reach the browser.
      const safe = result ? { ...result, pendingToken: undefined } : null;
      return sendJson(res, 200, { ok: true, state: "done", result: safe, error });
    }
    if (req.method === "POST" && url.pathname === "/api/setup/oauth/pick") {
      const body = await readJson(req);
      const pending = oauthPending;
      if (!pending?.done || !pending.result?.needsChoice || !pending.result.pendingToken) {
        return sendJson(res, 400, { ok: false, error: "No account choice is waiting. Please run setup again." });
      }
      const r = await completeSetup(
        { token: pending.result.pendingToken, pickIndex: typeof body.pickIndex === "number" ? body.pickIndex : undefined, preUpgradedExpiresAt: pending.result.expiresAt ?? null },
        opts.setupOpts ?? {},
      );
      pending.result = r;
      if (r.ok) { config.dryRun = false; process.env.IG_DRY_RUN = "false"; }
      return sendJson(res, r.ok ? 200 : 400, r);
    }
    if (req.method === "POST" && url.pathname === "/api/setup") {
      const body = await readJson(req);
      const r = await completeSetup(
        {
          token: String(body.token ?? ""),
          igUserId: body.igUserId ? String(body.igUserId) : undefined,
          appId: body.appId ? String(body.appId) : undefined,
          appSecret: body.appSecret ? String(body.appSecret) : undefined,
          pickIndex: typeof body.pickIndex === "number" ? body.pickIndex : undefined,
          allowUpgradeFailure: body.allowUpgradeFailure === true,
        },
        opts.setupOpts ?? {},
      );
      if (r.ok) {
        // Setup set IG_DRY_RUN=false on disk; reflect it in this process
        // so the test-post card can really publish without a restart.
        config.dryRun = false;
        process.env.IG_DRY_RUN = "false";
      }
      // Never echo token/secret back — r contains neither by design.
      return sendJson(res, r.ok || r.needsChoice || r.upgradeFailed ? 200 : 400, r);
    }
    if (req.method === "POST" && url.pathname === "/api/test-read") {
      const body = await readJson(req);
      const fn = opts.listPostsFn ?? listPostsCore;
      const r = await fn({ limit: 10, account: body.account ? String(body.account) : undefined });
      return sendJson(res, r.ok ? 200 : 400, r);
    }
    if (req.method === "POST" && url.pathname === "/api/upload") {
      const name = url.searchParams.get("name") ?? "file";
      const ext = extname(name).toLowerCase();
      if (!UPLOAD_EXTS.has(ext)) return sendJson(res, 400, { ok: false, error: "Only MP4/MOV video or JPG/PNG/WebP image files." });
      mkdirSync(uploadDir, { recursive: true });
      const id = randomBytes(12).toString("hex");
      const path = join(uploadDir, `${id}${ext}`);
      let size = 0;
      let tooBig = false;
      const ws = createWriteStream(path, { mode: 0o600 });
      for await (const c of req as AsyncIterable<Buffer>) {
        size += c.length;
        if (size > UPLOAD_CAP) { tooBig = true; break; }
        ws.write(c);
      }
      await new Promise<void>((resolve) => ws.end(() => resolve()));
      if (tooBig || size === 0) {
        try { rmSync(path, { force: true }); } catch { /* ignore */ }
        return sendJson(res, 400, { ok: false, error: tooBig ? "File is over 100 MB." : "Empty file." });
      }
      uploads.set(id, { path, name });
      return sendJson(res, 200, { ok: true, uploadId: id, name, size });
    }
    if (req.method === "POST" && url.pathname === "/api/post-reel") {
      const body = await readJson(req);
      if (body.confirm !== true) {
        return sendJson(res, 400, { ok: false, needs_confirmation: true, error: "Please review and confirm before publishing." });
      }
      const video = uploads.get(String(body.uploadId ?? ""));
      if (!video) return sendJson(res, 400, { ok: false, error: "Video file not found — pick the file again." });
      const cover = body.coverUploadId ? uploads.get(String(body.coverUploadId)) : undefined;
      const hashtags = Array.isArray(body.hashtags) ? body.hashtags.map(String) : String(body.hashtags ?? "").split(/\s+/).filter(Boolean);
      const fn = opts.postReelFn ?? postReelCore;
      const r = await fn({
        file: video.path,
        caption: String(body.caption ?? ""),
        hashtags,
        cover: cover?.path,
        account: body.account ? String(body.account) : undefined,
      });
      if (r.ok) {
        for (const u of [video, cover]) if (u) { try { rmSync(u.path, { force: true }); } catch { /* ignore */ } }
        uploads.delete(String(body.uploadId));
        if (body.coverUploadId) uploads.delete(String(body.coverUploadId));
      }
      return sendJson(res, r.ok ? 200 : 400, r);
    }
    if (req.method === "POST" && url.pathname === "/api/uninstall-request") {
      const created = createUninstallRequest();
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      return sendJson(res, 200, { ok: true, url: `http://127.0.0.1:${port}/uninstall?token=${created.token}&t=${token}` });
    }
    if (req.method === "POST" && url.pathname === "/api/uninstall") {
      const body = await readJson(req);
      const ut = String(body.token ?? "");
      if (!consumeUninstallToken(ut)) return sendJson(res, 400, { ok: false, error: "This uninstall link is invalid, expired, or already used." });
      // Best-effort server-side revocation before local files go.
      let relayDisable: "disabled" | "failed" | "not_enabled" = "not_enabled";
      if (relay.status().enabled) {
        try {
          const d = await relay.disable();
          relayDisable = d.warning ? "failed" : "disabled";
        } catch { relayDisable = "failed"; }
      }
      const r = performUninstall({
        deleteToken: body.deleteToken !== false,
        feedbackText: body.feedback ? String(body.feedback).slice(0, 2000) : undefined,
        relayDisable,
      });
      sendJson(res, 200, r);
      setTimeout(() => { void close().then(() => { if (opts.exitOnIdle) process.exit(0); }); }, 500).unref?.();
      return;
    }
    return sendJson(res, 404, { ok: false, error: "Not found." });
  }

  return new Promise<GuiHandle>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const url = `http://127.0.0.1:${port}/?t=${token}`;
      armIdle();
      // If web access was left on, resume polling while the dashboard
      // is open (headless --relay covers the rest of the time).
      relay.startIfEnabled();
      log(`Instagram Posting MCP Bridge dashboard: ${url}`);
      log("Keep this window open while you use the dashboard. It closes itself after 15 minutes idle.");
      if (opts.openBrowser !== false) tryOpenBrowser(url);
      resolve({ server, url, token, port, close });
    });
  });
}

function tryOpenBrowser(url: string): void {
  const [file, argv] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] :
    process.platform === "darwin" ? ["open", [url]] :
    ["xdg-open", [url]];
  execFile(file as string, argv as string[], () => { /* printed URL is the fallback */ });
}

const UNINSTALL_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Uninstall — Instagram Posting MCP Bridge</title>
<style>*{box-sizing:border-box}html,body{max-width:100%;overflow-x:hidden}body{font-family:system-ui,sans-serif;background:#0f0f14;color:#f2f2f5;display:grid;place-items:center;min-height:100vh;margin:0;overflow-wrap:anywhere}
.card{background:#1a1a22;border:1px solid #2c2c38;border-radius:16px;padding:32px;max-width:min(440px,92vw);width:92%;min-width:0}
button{font-size:16px;padding:12px 20px;border-radius:10px;border:0;cursor:pointer;margin:6px 6px 0 0}
.yes{background:#e5484d;color:#fff}.no{background:#2c2c38;color:#f2f2f5}label{display:block;margin:14px 0}
textarea{width:100%;background:#121218;color:#f2f2f5;border:1px solid #2c2c38;border-radius:8px;padding:8px}</style></head>
<body><div class="card" id="c"><h2>Uninstall the bridge?</h2>
<p>Nothing is deleted until you click the final Uninstall button.</p>
<div id="s1"><button class="no" onclick="document.getElementById('c').innerHTML='<h2>Cancelled</h2><p>Nothing was deleted. You can close this tab.</p>'">No, keep it</button>
<button class="yes" onclick="document.getElementById('s1').style.display='none';document.getElementById('s2').style.display='block'">Yes, uninstall</button></div>
<div id="s2" style="display:none"><label><input type="checkbox" id="del" checked> Also delete my Instagram token and settings (recommended)</label>
<label>Feedback (optional, stays on this PC)<textarea id="fb" rows="3"></textarea></label>
<button class="yes" onclick="go()">Uninstall</button><p id="msg"></p></div></div>
<script>
const q=new URLSearchParams(location.search);
async function go(){const r=await fetch('/api/uninstall',{method:'POST',headers:{'Content-Type':'application/json','X-Gui-Token':q.get('t')||''},
body:JSON.stringify({token:q.get('token'),deleteToken:document.getElementById('del').checked,feedback:document.getElementById('fb').value})});
const j=await r.json();
document.getElementById('c').innerHTML=j.ok?'<h2>Thank you for using us</h2><p>'+(j.kept||[]).join('<br>')+'</p><p>You can close this tab.</p>':'<h2>Could not uninstall</h2><p>'+(j.error||'Unknown error')+'</p>';}
</script></body></html>`;

const DASHBOARD_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Instagram Posting MCP Bridge</title>
<style>
*{box-sizing:border-box}html,body{max-width:100%;overflow-x:hidden}
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#0f0f14;color:#f2f2f5;overflow-wrap:break-word}
header{background:linear-gradient(135deg,#833ab4,#fd1d1d 55%,#fcb045);padding:28px 20px}
header h1{margin:0;font-size:26px}header p{margin:6px 0 0;opacity:.92}
main{width:100%;max-width:860px;margin:0 auto;padding:20px 16px 60px;display:grid;grid-template-columns:minmax(0,1fr);gap:18px}
.card{background:#1a1a22;border:1px solid #2c2c38;border-radius:16px;padding:22px;min-width:0;max-width:100%}
p,div,span,b,label,summary{min-width:0;overflow-wrap:anywhere}
img,video{max-width:100%;height:auto}
.card h2{margin:0 0 6px;font-size:20px}.sub{color:#b9b9c7;margin:0 0 14px}
button{font-size:16px;padding:12px 20px;border-radius:10px;border:0;cursor:pointer;background:#fd1d1d;color:#fff;font-weight:600;flex:0 1 auto;max-width:100%}
button.ghost{background:#2c2c38;color:#f2f2f5}button:disabled{opacity:.5;cursor:wait}
input[type=text],input[type=password],input[type=file],textarea,select{width:100%;max-width:100%;min-width:0;background:#121218;color:#f2f2f5;border:1px solid #38384a;border-radius:10px;padding:12px;font-size:15px;margin:6px 0 12px}
label{font-weight:600;display:block;margin-top:10px}.hint{color:#b9b9c7;font-size:14px;font-weight:400}
pre{background:#121218;border:1px solid #2c2c38;border-radius:10px;padding:14px;overflow:auto;font-size:13px;max-width:100%;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.pill{display:inline-block;background:#123d24;color:#5eeaa0;border-radius:999px;padding:3px 12px;font-size:13px;font-weight:700}
.pill.warn{background:#4a2b00;color:#ffb84d}.pill.off{background:#2c2c38;color:#b9b9c7}
.step{border:1px solid #2c2c38;border-radius:12px;padding:16px;margin:12px 0;min-width:0;max-width:100%}.step h3{margin:0 0 8px}
.step.done{border-color:#1f7a45}.num{display:inline-grid;place-items:center;width:28px;height:28px;border-radius:50%;background:#fd1d1d;color:#fff;font-weight:700;margin-right:8px}
a{color:#ff8a5c;overflow-wrap:anywhere}.msg{margin-top:12px;white-space:pre-wrap;overflow-wrap:anywhere}.err{color:#ff7b7b}.ok{color:#5eeaa0}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;min-width:0;max-width:100%}
.row>*{min-width:0}
dialog{background:#1a1a22;color:#f2f2f5;border:1px solid #38384a;border-radius:16px;max-width:min(460px,92vw);width:92%}
.post{border-top:1px solid #2c2c38;padding:10px 0;min-width:0;max-width:100%}
@media (max-width:640px){main{padding:14px 10px 48px}.card{padding:16px}header{padding:22px 16px}button{padding:11px 16px}}
</style></head><body>
<header><h1>Instagram Posting MCP Bridge</h1><p>Post to Instagram through your AI — without opening the app. Everything stays on this PC.</p></header>
<main>
<section class="card"><h2>Status</h2><p class="sub" id="statusSub">Loading…</p><div id="accounts"></div>
<div class="row" style="margin-top:14px"><span>Auto-start at login:</span>
<button class="ghost" id="startupBtn" onclick="toggleStartup()">…</button>
<span class="hint" id="startupHint">On = a small helper starts at login, so your AI can post at any time.</span></div>
<p class="hint" id="settingsFolder"></p></section>

<section class="card" id="connectCard"><h2>Connect Instagram</h2>
<p class="sub">One click: approve your Page and Instagram account on Facebook, and you are connected. No Meta App to create, no token to copy.</p>
<p class="hint">Available now for the app team and invited testers. Public access opens after Meta App Review — if Facebook says this app is not available to you, you are not invited yet; use “Use your own Meta App” below instead. Your Instagram account must be a Business or Creator account linked to a Facebook Page you manage. Your token passes through our server only for the few seconds it takes to reach this PC, is never stored there, and is saved only on this PC — never paste it into any chat.</p>
<div class="row"><button id="oneClickBtn" onclick="doOneClick()">Connect Instagram</button>
<button class="ghost" id="oneClickCancel" onclick="cancelOneClick()" style="display:none">Cancel</button></div>
<div class="msg" id="oneClickMsg"></div>
</section>

<section class="card" id="setupCard"><h2>Use your own Meta App <span class="hint">(alternative — about 10–15 minutes, first time only)</span></h2>
<p class="sub">Prefer your own app, or not invited to one-click yet? For your own account, Meta requires no review and no business documents. Your token is saved only on this PC — never paste it into any chat.</p>
<div class="step" id="step1"><h3><span class="num">1</span>Instagram account check</h3>
<p>Your account must be a <b>Business or Creator</b> account, linked to a <b>Facebook Page</b>.</p>
<p class="hint">Instagram app → Settings → Account type → Switch to professional. To link a Page: Edit profile → Page. No Page yet? <a href="https://facebook.com/pages/create" target="_blank" rel="noopener">Create one free</a>.</p>
<button class="ghost" onclick="doneStep(1)">Done ✓</button></div>
<div class="step" id="step2"><h3><span class="num">2</span>Create your Meta App</h3>
<p><a href="https://developers.facebook.com/apps" target="_blank" rel="noopener">developers.facebook.com/apps</a> → Create App → Use case <b>Other</b> → Type <b>Business</b>.</p>
<p class="hint">Do not use Instagram / Insta / Gram / Facebook / FB / Meta in the app name — Meta will reject it.</p>
<p>Then add two products in the dashboard: <b>Add product → Instagram → Set up</b>, and <b>Add product → Facebook Login → Set up</b>.</p>
<p>Open <b>Facebook Login → Settings</b>, paste this exact address into <b>Valid OAuth Redirect URIs</b>, and click <b>Save changes</b>:</p>
<p class="hint">Newer apps may only offer <b>Facebook Login for Business</b> instead. If so, add that, create a configuration under <b>Facebook Login for Business → Configurations</b> (General, user access token, Pages + Instagram accounts assets, the 5 permissions the bridge asks for), and paste the address below into <b>Facebook Login for Business → Settings</b>. Honest note: this newer path is not yet verified end-to-end on a fresh app — if Connect fails there, note what Facebook showed rather than retrying blindly.</p>
<div class="row"><input type="text" id="redirectUri" readonly value="http://localhost:18787/oauth/callback" style="flex:1;margin:0">
<button class="ghost" onclick="copyRedirect()">Copy</button></div>
<p class="hint">This is a local address on your own PC — Facebook sends the approval back to the bridge there. It never changes, so you only paste it once.</p>
<button class="ghost" onclick="doneStep(2)">Done ✓</button></div>
<div class="step" id="step3"><h3><span class="num">3</span>Connect with your app</h3>
<p>Enter your App ID and App Secret (<b>App settings → Basic</b> in your app dashboard), then click Connect. Facebook will ask you to approve your Page and Instagram account — the permissions are requested automatically, nothing to tick and no token to copy.</p>
<label>App ID</label>
<input type="text" id="oauthAppId" autocomplete="off" placeholder="e.g. 1234567890123456">
<label>App Secret <span class="hint">(used once, never saved)</span></label>
<input type="password" id="oauthAppSecret" autocomplete="off">
<div id="oauthPickBox"></div>
<button id="connectBtn" onclick="doConnect()">Connect with my app</button>
<div class="msg" id="connectMsg"></div>
<details id="tokenPasteDetails" style="margin-top:16px"><summary class="hint" style="cursor:pointer">Advanced: paste a token instead</summary>
<p class="hint">Only if Connect does not work: generate a token in <a href="https://developers.facebook.com/tools/explorer" target="_blank" rel="noopener">Graph API Explorer</a>, tick all 5 permissions (instagram_basic, instagram_content_publish, instagram_manage_insights, pages_read_engagement, pages_show_list), approve your Page + Instagram account, and paste the token here. If the Facebook tab already showed a token and an Instagram account ID, paste both below.</p>
<label>Access token <span class="hint">(stays hidden)</span></label>
<input type="password" id="token" autocomplete="off" placeholder="Paste your token">
<label>Instagram account ID <span class="hint">(optional — paste it if the Facebook tab showed one)</span></label>
<input type="text" id="igUserId" autocomplete="off" inputmode="numeric" placeholder="e.g. 17840000000000000">
<label>App ID <span class="hint">(optional — for a token that lasts about 60 days)</span></label>
<input type="text" id="appId" autocomplete="off">
<label>App Secret <span class="hint">(optional — used once, never saved)</span></label>
<input type="password" id="appSecret" autocomplete="off">
<div id="pickBox"></div>
<button class="ghost" id="setupBtn" onclick="doSetup()">Verify and connect</button>
<div class="msg" id="setupMsg"></div></details></div>
</section>

<section class="card"><h2>Connect your AI</h2>
<h3 style="margin:14px 0 4px">On this computer</h3>
<p class="sub">AI tools installed on this PC can post directly. Click Add — the bridge is added to that tool's settings (a backup is saved first, and you can remove it any time).</p>
<div id="aiClients"><p class="hint">Checking which AI tools are installed…</p></div>
<details id="aiNotFound" style="margin-top:10px"><summary class="hint" style="cursor:pointer">Not installed on this computer</summary>
<div id="aiClientsMissing"></div></details>
<div class="msg" id="aiMsg"></div>

<h3 style="margin:22px 0 4px">Web AI</h3>
<p class="sub">Use an AI in your browser — Claude.ai, ChatGPT or Gemini. Turn web access on, paste your personal Server URL into the web AI, then approve it here. After that one approval it stays connected: no need to reconnect Instagram, and your Instagram token never leaves this PC. Posting still asks for your approval in the chat first.</p>
<div class="row"><button id="relayToggle" onclick="toggleRelay()">Enable web access</button>
<span id="relayPill" class="pill off">Off</span><span class="hint" id="relayActivity"></span></div>
<div class="msg" id="relayMsg"></div>
<div id="relayOn" style="display:none">
<label>Your Server URL <span class="hint">(paste this into the web AI — it is personal to you, do not share it publicly)</span></label>
<div class="row"><input type="text" id="relayUrl" readonly value="" style="flex:1;margin:0">
<button class="ghost" onclick="copyRelayUrl()">Copy</button><span class="msg ok" id="relayCopyMsg"></span></div>
<p class="hint"><b>Please keep this computer on and the bridge running while a web AI posts.</b> If this PC is off or asleep, the web AI cannot reach Instagram. We recommend turning <b>Auto-start at login</b> ON (in Status above) so the bridge is ready whenever this PC is on.</p>
<div id="relayApprovals"></div>
<div class="step"><h3>Claude.ai <span class="pill">Most reliable</span></h3>
<p>Claude.ai → <b>Settings → Connectors → Add custom connector</b> → paste the Server URL → come back here and click <b>Approve</b>. The free plan includes 1 custom connector, and posting works on it.</p></div>
<div class="step"><h3>ChatGPT</h3>
<p>ChatGPT → <b>Plugins / Connectors → Add custom MCP server</b> → paste the Server URL as the <b>Server URL</b> → choose <b>OAuth</b> → come back here and click <b>Approve</b>. Honest note: posting may require a paid ChatGPT plan, so test a read first — ask it to “list my Instagram posts” — before relying on it to post.</p></div>
<div class="step"><h3>Gemini</h3>
<p>Custom MCP in Gemini on the web is officially limited (US only, 18+, personal accounts, English), so on a normal Gemini account — including in India — the option will most likely <b>not</b> appear. If your Gemini does show a custom MCP / connected-apps option, paste the Server URL there and approve here. If it does not, use Claude.ai free above, or the copy-paste prompt card below — both work today.</p></div>
<h3 style="margin:18px 0 4px">Connected web AIs</h3>
<div id="relayClients"><p class="hint">None yet. Add the Server URL to a web AI and approve it here.</p></div>
</div>

<h3 style="margin:22px 0 4px">Any other AI</h3>
<p class="sub">Using an AI that cannot connect directly (for example DeepSeek in the browser)? Copy this prompt to your AI, then paste its caption into the post form below — your AI prepares, the bridge publishes.</p>
<pre id="aiPrompt">Loading…</pre>
<button class="ghost" onclick="copyPrompt()">Copy prompt</button> <span class="msg ok" id="promptMsg"></span>
<p class="sub" style="margin-top:16px">Or add the bridge manually to any MCP tool's config:</p>
<pre id="mcpConfig">Loading…</pre>
<button class="ghost" onclick="copyConfig()">Copy config</button> <span class="msg ok" id="copyMsg"></span>
<p class="hint">Then ask your AI: “list my Instagram posts” — a safe first test. No AI at all? The post form below works on its own.</p></section>

<section class="card"><h2>Test your connection</h2>
<p class="sub">Start with a read-only check, then post a test reel if you like.</p>
<div class="row"><button class="ghost" onclick="testRead()">Show my recent posts</button></div>
<div id="posts"></div>
<hr style="border-color:#2c2c38;margin:20px 0">
<h3 style="margin:0 0 6px">Post a reel</h3>
<label>Account</label><select id="postAccount"></select>
<label>Video file <span class="hint">(MP4/MOV, under 90 seconds, under 100 MB)</span></label>
<input type="file" id="videoFile" accept="video/mp4,video/quicktime,.mp4,.mov">
<p class="hint" id="ffprobeHint"></p>
<label>Cover image <span class="hint">(optional — if not provided, a frame from the video is used)</span></label>
<input type="file" id="coverFile" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp">
<label>Caption</label><textarea id="caption" rows="3" placeholder="Write your caption…"></textarea>
<label>Hashtags <span class="hint">(separated by spaces)</span></label>
<input type="text" id="hashtags" placeholder="#science #facts">
<button onclick="askPost()">Post…</button>
<div class="msg" id="postMsg"></div></section>

<section class="card"><h2>Help — first launch, updates and safety</h2>
<p class="sub">The program file is not yet code-signed, so your computer may warn you the first time you open a new copy. That warning is expected — follow these steps exactly:</p>
<div class="step"><h3>Windows</h3><p>If SmartScreen says “Windows protected your PC”, first check that the file name matches the download and verify the SHA-256 checksum from the release page (PowerShell: <b>Get-FileHash</b>). Only if the checksum matches, click <b>More info → Run anyway</b>. <b>Never import a certificate</b> into your PC to silence this warning — we will never ask you to, and the checksum is the check that matters.</p></div>
<div class="step"><h3>Mac</h3><p>If Gatekeeper says the file “cannot be opened because the developer cannot be verified”, first verify the SHA-256 checksum from the release page (Terminal: <b>shasum -a 256</b>). Only if it matches, <b>right-click (or Control-click) the file → Open → Open</b>, or use <b>System Settings → Privacy &amp; Security → Open Anyway</b>. <b>Never import a certificate</b> or disable Gatekeeper — we will never ask you to.</p></div>
<p class="hint"><b>Updating:</b> download the new program file and put it anywhere — your Instagram connection, Web AI access and settings are kept in a per-user settings folder on this computer, not next to the program file, so you will not need to reconnect. If you move the program file, turn Auto-start off and on once (or re-add it in Connect your AI) so those entries point at the new location.</p>
<p class="hint"><b>Video length check:</b> <span id="ffprobeHelp">checking…</span></p></section>

<section class="card"><h2>Uninstall</h2>
<p class="sub">Remove the bridge? Nothing is deleted until you confirm in two steps.</p>
<button class="ghost" onclick="uninstall()">Start uninstall</button></section>
</main>
<dialog id="confirmDlg"><h3>Publish this post?</h3><p id="confirmText"></p>
<div class="row"><button class="ghost" onclick="document.getElementById('confirmDlg').close()">Cancel</button>
<button onclick="doPost()">Yes, publish</button></div></dialog>
<script>
const T=new URLSearchParams(location.search).get('t')||'';
let state=null, pickIndex=null, allowUpgradeFailure=false;
async function api(path,body){const r=await fetch(path,{method:body===undefined?'GET':'POST',
headers:{'Content-Type':'application/json','X-Gui-Token':T},body:body===undefined?undefined:JSON.stringify(body)});
const j=await r.json().catch(()=>({ok:false,error:'Bad response'}));return{status:r.status,j};}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function load(){const{ j}=await api('/api/status');state=j;
document.getElementById('mcpConfig').textContent=j.mcpConfig||'';
document.getElementById('aiPrompt').textContent=j.aiPrompt||'';
loadAiClients();
loadRelay();
if(j.oauthRedirectUri)document.getElementById('redirectUri').value=j.oauthRedirectUri;
const acc=j.accounts||[];
document.getElementById('statusSub').innerHTML='Version '+esc(j.version)+' · '+(j.dryRun?'<span class="pill warn">dry-run</span>':'<span class="pill">live</span>');
document.getElementById('accounts').innerHTML=acc.length?acc.map(a=>'<p><b>@'+esc(a.username)+'</b>'+(a.is_default?' <span class="pill">default</span>':'')+
(a.token_expires_in_days===null?'':a.token_expires_soon?' <span class="pill warn">'+(a.token_expires_in_days<0?'⚠️ Instagram connection expired — posting will fail until you reconnect':'⚠️ Instagram connection expires in '+a.token_expires_in_days+' day(s) — reconnect now so posting does not stop')+'</span> <button onclick="reconnectIg()">Reconnect Instagram</button>':' <span class="hint">token valid for ~'+a.token_expires_in_days+' more days</span>')+'</p>').join('')
:'<p>No Instagram account is connected yet. Click Connect Instagram below.</p>';
document.getElementById('postAccount').innerHTML=acc.map(a=>'<option value="'+esc(a.id)+'">@'+esc(a.username)+(a.is_default?' (default)':'')+'</option>').join('');
document.getElementById('startupBtn').textContent=j.startupMode==='auto_start'?'ON — turn off':'OFF — turn on';
if(j.autostart)document.getElementById('startupHint').textContent=j.autostart.summary;
if(j.settingsFolder)document.getElementById('settingsFolder').textContent='Settings folder (kept across updates): '+j.settingsFolder;
const ff=j.ffprobe?'ffprobe is installed, so video duration is checked locally before posting.':'ffprobe is not installed, so video duration cannot be checked locally. Posting still works — keep reels under 90 seconds, or install ffmpeg to enable the check.';
document.getElementById('ffprobeHint').textContent=j.ffprobe?'':('⚠️ '+ff);
document.getElementById('ffprobeHelp').textContent=ff;}
function doneStep(n){document.getElementById('step'+n).classList.add('done');}
let oneClickTimer=null;
function oneClickReset(){clearInterval(oneClickTimer);
document.getElementById('oneClickBtn').disabled=false;
document.getElementById('oneClickCancel').style.display='none';}
async function doOneClick(){const msg=document.getElementById('oneClickMsg');const btn=document.getElementById('oneClickBtn');
const tab=window.open('','_blank');
btn.disabled=true;msg.className='msg';msg.textContent='Starting… opening Facebook.';
const{j}=await api('/api/connect/start',{});
if(!j.ok){if(tab)tab.close();oneClickReset();msg.className='msg err';msg.textContent='❌ '+(j.error||'Could not start');return;}
if(tab)tab.location=j.authUrl;
document.getElementById('oneClickCancel').style.display='';
msg.innerHTML='Waiting for your approval on Facebook… approve your Page and Instagram account in the new tab. '+
'The first load can take up to a minute — please keep this dashboard open.'+
(tab?'':' <a href="'+esc(j.authUrl)+'" target="_blank" rel="noopener">Open the Facebook approval page</a>');
clearInterval(oneClickTimer);
oneClickTimer=setInterval(async()=>{const s=await api('/api/connect/status');
if(s.j.state==='waiting'||s.j.state==='starting')return;
oneClickReset();
if(s.j.state==='done'){msg.className='msg ok';
msg.textContent='✅ @'+s.j.result.username+' connected'+(s.j.result.reconnected?' (token updated)':'')+'! Now connect your AI, or run a test below.';load();}
else if(s.j.state==='cancelled'){msg.className='msg';msg.innerHTML=cancelledMsg();}
else{msg.className='msg err';msg.innerHTML='❌ '+esc(s.j.error||'Connection failed')+
' Already have a token from the Facebook tab? <button class="ghost" onclick="showTokenPaste()">Paste a token instead</button>';}},2000);}
function showTokenPaste(){const d=document.getElementById('tokenPasteDetails');if(d)d.open=true;
const el=document.getElementById('token');if(el){el.scrollIntoView({behavior:'smooth',block:'center'});el.focus();}}
function cancelledMsg(){return 'Cancelled — nothing was saved. You can close the Facebook tab. '+
'Already have a token from the Facebook tab? <button class="ghost" onclick="showTokenPaste()">Paste a token instead</button>';}
async function cancelOneClick(){await api('/api/connect/cancel',{});oneClickReset();
const msg=document.getElementById('oneClickMsg');msg.className='msg';msg.innerHTML=cancelledMsg();}
async function toggleStartup(){const mode=state.startupMode==='auto_start'?'on_demand':'auto_start';
if(!confirm(mode==='auto_start'?'Turn on auto-start? A small helper will run at login, and if Web AI access is on, the web relay will start at login too.':'Turn off auto-start? Nothing will run at login — no wake helper and no web relay.'))return;
const{j}=await api('/api/startup',{mode,confirm:true});if(!j.ok)alert(j.error||'Failed');load();}
async function doSetup(){const msg=document.getElementById('setupMsg');const btn=document.getElementById('setupBtn');
btn.disabled=true;msg.className='msg';msg.textContent='Checking with Meta (read-only)…';
const body={token:document.getElementById('token').value,igUserId:document.getElementById('igUserId').value,
appId:document.getElementById('appId').value,
appSecret:document.getElementById('appSecret').value,allowUpgradeFailure};
if(pickIndex!==null)body.pickIndex=pickIndex;
const{j}=await api('/api/setup',body);btn.disabled=false;
if(j.ok){msg.className='msg ok';msg.textContent='✅ @'+j.username+' connected'+(j.reconnected?' (token updated)':'')+'! Now connect your AI, or run a test below.';
document.getElementById('token').value='';document.getElementById('igUserId').value='';document.getElementById('appSecret').value='';pickIndex=null;allowUpgradeFailure=false;load();return;}
if(j.needsChoice){msg.className='msg';msg.textContent='More than one account was found — which one should be used?';
document.getElementById('pickBox').innerHTML=j.choices.map((c,i)=>'<label style="font-weight:400"><input type="radio" name="pick" value="'+i+'"> @'+esc(c.username)+' (Page: '+esc(c.pageName)+')</label>').join('');
document.querySelectorAll('input[name=pick]').forEach(r=>r.onchange=()=>{pickIndex=Number(r.value);doSetup();});return;}
if(j.upgradeFailed){msg.className='msg err';msg.textContent=j.error;
if(confirm('The token could not be upgraded. Use the original (short-lived) token instead?')){allowUpgradeFailure=true;doSetup();}return;}
msg.className='msg err';msg.textContent='❌ '+(j.error||'Setup failed')+' Nothing was saved.';}

function copyRedirect(){const el=document.getElementById('redirectUri');el.select();
navigator.clipboard.writeText(el.value).then(()=>{el.blur();});}
let oauthTimer=null;
async function doConnect(){const msg=document.getElementById('connectMsg');const btn=document.getElementById('connectBtn');
const appId=document.getElementById('oauthAppId').value.trim();
const appSecret=document.getElementById('oauthAppSecret').value.trim();
if(!appId||!appSecret){msg.className='msg err';msg.textContent='Please enter your App ID and App Secret first (App settings → Basic).';return;}
btn.disabled=true;msg.className='msg';msg.textContent='Opening Facebook… approve your Page and Instagram account in the new tab.';
const{j}=await api('/api/setup/oauth/start',{appId,appSecret});
if(!j.ok){btn.disabled=false;msg.className='msg err';msg.textContent='❌ '+(j.error||'Could not start');return;}
window.open(j.authUrl,'_blank');
msg.textContent='Waiting for your approval on Facebook… (If Facebook shows a redirect error, check that Valid OAuth Redirect URIs contains exactly: '+j.redirectUri+')';
clearInterval(oauthTimer);
oauthTimer=setInterval(async()=>{const s=await api('/api/setup/oauth/status');
if(s.j.state!=='done')return;clearInterval(oauthTimer);btn.disabled=false;
if(s.j.error){msg.className='msg err';msg.textContent='❌ '+s.j.error;return;}
const r=s.j.result;
if(r&&r.ok){msg.className='msg ok';msg.textContent='✅ @'+r.username+' connected'+(r.reconnected?' (token updated)':'')+'! Now connect your AI, or run a test below.';
document.getElementById('oauthAppSecret').value='';doneStep(3);load();return;}
if(r&&r.needsChoice){msg.className='msg';msg.textContent='More than one account was found — which one should be used?';
document.getElementById('oauthPickBox').innerHTML=r.choices.map((c,i)=>'<label style="font-weight:400"><input type="radio" name="oauthPick" value="'+i+'"> @'+esc(c.username)+' (Page: '+esc(c.pageName)+')</label>').join('');
document.querySelectorAll('input[name=oauthPick]').forEach(el=>el.onchange=async()=>{
const p=await api('/api/setup/oauth/pick',{pickIndex:Number(el.value)});
if(p.j.ok){msg.className='msg ok';msg.textContent='✅ @'+p.j.username+' connected! Now connect your AI, or run a test below.';
document.getElementById('oauthAppSecret').value='';doneStep(3);load();}
else{msg.className='msg err';msg.textContent='❌ '+(p.j.error||'Setup failed');}});return;}
msg.className='msg err';msg.textContent='❌ '+((r&&r.error)||'Setup failed')+' Nothing was saved.';},2000);}
function copyConfig(){navigator.clipboard.writeText(document.getElementById('mcpConfig').textContent)
.then(()=>document.getElementById('copyMsg').textContent='Copied ✓');}
function copyPrompt(){navigator.clipboard.writeText(document.getElementById('aiPrompt').textContent)
.then(()=>document.getElementById('promptMsg').textContent='Copied ✓');}
async function loadAiClients(){const{j}=await api('/api/ai-clients');
const row=c=>'<div class="post"><div class="row"><b style="flex:1">'+esc(c.name)+'</b>'+
(c.connected?'<span class="pill">Connected</span>':'<span class="pill off">Not connected</span>')+
(c.connected
?'<button class="ghost" onclick="aiAction(\\'remove\\',\\''+c.id+'\\')">Remove</button>'
:'<button onclick="aiAction(\\'add\\',\\''+c.id+'\\')"'+(c.configError?' disabled':'')+'>Add</button>')+
'</div><p class="hint" style="margin:6px 0 0">'+esc(c.configError||c.hint)+'</p></div>';
const found=(j.clients||[]).filter(c=>c.detected), missing=(j.clients||[]).filter(c=>!c.detected);
document.getElementById('aiClients').innerHTML=found.length?found.map(row).join('')
:'<p class="hint">No supported AI tool was found on this computer yet. Install one below, or use “Any other AI”.</p>';
document.getElementById('aiClientsMissing').innerHTML=missing.map(c=>'<div class="post"><div class="row"><b style="flex:1">'+esc(c.name)+'</b>'+
'<a href="'+esc(c.downloadUrl)+'" target="_blank" rel="noopener">Download</a></div></div>').join('');
document.getElementById('aiNotFound').style.display=missing.length?'':'none';}
async function aiAction(action,id){const msg=document.getElementById('aiMsg');
msg.className='msg';msg.textContent=action==='add'?'Connecting…':'Removing…';
const{j}=await api('/api/ai-clients/'+action,{id});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=(j.ok?'✅ ':'❌ ')+(j.message||j.error||'Something went wrong')+
(j.backups&&j.backups.length?' (Backup saved: '+j.backups.join(', ')+')':'');
loadAiClients();}
async function testRead(){const box=document.getElementById('posts');box.innerHTML='<p class="hint">Loading…</p>';
const{j}=await api('/api/test-read',{account:document.getElementById('postAccount').value||undefined});
if(!j.ok){box.innerHTML='<p class="err">❌ '+esc(j.error)+'</p>';return;}
const posts=j.data||j.posts||[];
box.innerHTML=posts.length?posts.map(p=>'<div class="post"><b>'+esc(p.media_type||'POST')+'</b> '+esc((p.caption||'').slice(0,90))+
(p.permalink?' <a href="'+esc(p.permalink)+'" target="_blank" rel="noopener">open</a>':'')+'</div>').join('')
:'<p class="ok">✅ Your connection works (no posts to show yet).</p>';}
function askPost(){const f=document.getElementById('videoFile').files[0];
if(!f){alert('Please choose a video file first.');return;}
const acc=document.getElementById('postAccount');
document.getElementById('confirmText').textContent='Video: '+f.name+' → @'+(acc.options[acc.selectedIndex]?.text||'')+
' Caption: '+(document.getElementById('caption').value||'(empty)');
document.getElementById('confirmDlg').showModal();}
async function upload(file){const r=await fetch('/api/upload?name='+encodeURIComponent(file.name),
{method:'POST',headers:{'X-Gui-Token':T},body:file});const j=await r.json();
if(!j.ok)throw new Error(j.error||'Upload failed');return j.uploadId;}
async function doPost(){document.getElementById('confirmDlg').close();
const msg=document.getElementById('postMsg');msg.className='msg';msg.textContent='Uploading and publishing… this may take a moment.';
try{const uploadId=await upload(document.getElementById('videoFile').files[0]);
const cover=document.getElementById('coverFile').files[0];
const coverUploadId=cover?await upload(cover):undefined;
const{j}=await api('/api/post-reel',{confirm:true,uploadId,coverUploadId,
caption:document.getElementById('caption').value,hashtags:document.getElementById('hashtags').value,
account:document.getElementById('postAccount').value||undefined});
msg.className='msg '+(j.ok?'ok':'err');
const warns=[j.cover_warning,...(j.warnings||[])].filter(Boolean);
msg.textContent=j.ok?('✅ Published! Check it in the Instagram app.'+(warns.length?' Note: '+warns.join(' '):'')):('❌ '+(j.error||'Publishing failed')+((j.details&&j.details.warnings&&j.details.warnings.length)?' '+j.details.warnings.join(' '):''));
}catch(e){msg.className='msg err';msg.textContent='❌ '+e.message;}}
async function uninstall(){const{j}=await api('/api/uninstall-request',{});
if(j.ok)location.href=j.url;else alert(j.error||'Failed');}
let relayState=null;
async function loadRelay(){try{const{j}=await api('/api/relay/status');if(!j.ok)return;relayState=j;renderRelay(j);}catch(e){}}
function renderRelay(j){const pill=document.getElementById('relayPill');
document.getElementById('relayToggle').textContent=j.enabled?'Disable web access':'Enable web access';
document.getElementById('relayOn').style.display=j.enabled?'':'none';
if(!j.enabled){pill.className='pill off';pill.textContent='Off';}
else if(j.connected){pill.className='pill';pill.textContent='Connected';}
else if(j.lastError){pill.className='pill warn';pill.textContent='Offline — retrying';}
else{pill.className='pill warn';pill.textContent='Waiting…';}
document.getElementById('relayActivity').textContent=j.enabled
?(j.lastPollAt?'Last activity: '+new Date(j.lastPollAt).toLocaleTimeString():'Connecting…')
+(j.lastError&&!j.connected?' ('+j.lastError+')':''):'';
if(j.mcpUrl)document.getElementById('relayUrl').value=j.mcpUrl;
const apps=j.pendingApprovals||[];
document.getElementById('relayApprovals').innerHTML=apps.map(a=>
'<div class="step" style="border-color:#ffb84d"><h3>Approval needed</h3>'+
'<p><b>'+esc(a.client_name)+'</b> wants to connect'+(a.scope?' ('+esc(a.scope)+')':'')+
'. Check that this code matches the one shown by the web AI: <b style="font-size:20px;letter-spacing:2px">'+esc(a.code)+'</b></p>'+
'<div class="row"><button data-approve="'+esc(a.id)+'">Approve</button>'+
'<button class="ghost" data-deny="'+esc(a.id)+'">Deny</button></div></div>').join('');
document.querySelectorAll('[data-approve]').forEach(b=>b.onclick=()=>decideRelay(b.getAttribute('data-approve'),'approve'));
document.querySelectorAll('[data-deny]').forEach(b=>b.onclick=()=>decideRelay(b.getAttribute('data-deny'),'deny'));
const clients=j.clients||[];
document.getElementById('relayClients').innerHTML=j.clientsError?'<p class="hint">'+esc(j.clientsError)+'</p>'
:clients.length?clients.map(c=>'<div class="post"><div class="row"><b style="flex:1">'+esc(c.client_name)+'</b>'+
'<span class="pill">Connected</span><button class="ghost" data-revoke="'+esc(c.id)+'">Revoke</button></div>'+
'<p class="hint" style="margin:6px 0 0">'+(c.scope?esc(c.scope)+' · ':'')+
(c.last_used_at?'Last used '+esc(new Date(c.last_used_at).toLocaleString()):'Not used yet')+'</p></div>').join('')
:'<p class="hint">None yet. Add the Server URL to a web AI and approve it here.</p>';
document.querySelectorAll('[data-revoke]').forEach(b=>b.onclick=()=>revokeRelay(b.getAttribute('data-revoke')));}
async function toggleRelay(){const msg=document.getElementById('relayMsg');const btn=document.getElementById('relayToggle');
const turningOn=!(relayState&&relayState.enabled);
if(!turningOn&&!confirm('Turn off web access? Connected web AIs will be disconnected and must be approved again if you turn it back on. Your Server URL stays the same.'))return;
btn.disabled=true;msg.className='msg';msg.textContent=turningOn?'Turning web access on…':'Turning web access off…';
const{j}=await api(turningOn?'/api/relay/enable':'/api/relay/disable',{});btn.disabled=false;
if(!j.ok){msg.className='msg err';msg.textContent='❌ '+(j.error||'Something went wrong');return;}
msg.className='msg '+(j.warning?'err':'ok');
msg.textContent=j.warning?('⚠️ '+j.warning):turningOn
?'✅ Web access is on. Copy your Server URL into Claude.ai, ChatGPT or Gemini, then approve it here.'+(j.autostartHint?' '+j.autostartHint:'')
:'Web access is off. Web AIs can no longer reach this PC.';
load();
loadRelay();}
async function decideRelay(id,decision){const msg=document.getElementById('relayMsg');
const{j}=await api('/api/relay/approval',{id,decision});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=j.ok?(decision==='approve'?'✅ Approved — the web AI is connected. Ask it to “list my Instagram posts” as a first test.':'Denied. Nothing was connected.')
:'❌ '+(j.error||'Could not send your decision — please try again.');
loadRelay();}
async function revokeRelay(id){if(!confirm('Revoke this web AI? It will no longer be able to post until you approve it again.'))return;
const msg=document.getElementById('relayMsg');
const{j}=await api('/api/relay/clients/revoke',{client_record_id:id});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=j.ok?'Revoked. That web AI can no longer reach this PC.':'❌ '+(j.error||'Could not revoke — please try again.');
loadRelay();}
function copyRelayUrl(){const el=document.getElementById('relayUrl');el.select();
navigator.clipboard.writeText(el.value).then(()=>{el.blur();
document.getElementById('relayCopyMsg').textContent='Copied ✓';});}
function reconnectIg(){document.getElementById('connectCard').scrollIntoView({behavior:'smooth',block:'start'});doOneClick();}
load();
setInterval(loadRelay,3000); // approval cards appear without refresh; also keeps dashboard awake while open
</script></body></html>`;
