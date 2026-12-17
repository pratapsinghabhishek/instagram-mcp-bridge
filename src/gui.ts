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
 *
 * Master power / transfer / default account: /api/power flips the
 * bridge_enabled switch (src/power.ts); /api/transfer/* is where the
 * user approves or denies an AI-requested transfer (src/transfer.ts —
 * the MCP tool itself can never execute one); /api/accounts/default
 * switches the default account. /api/post-reel, /api/post-story,
 * /api/post-feed and /api/test-read are refused while the master
 * switch is OFF.
 *
 * Local AI: /api/status carries `localAi` copy-paste configs (LM
 * Studio / generic stdio / local HTTP / mcpo / code examples, built
 * by src/local-ai.ts). The MCP_SECRET_TOKEN value is never sent to
 * the browser — only whether one is set, shown masked.
 *
 * Approval modes: GET/POST /api/approval-mode (ask/auto/draft;
 * auto needs { consent:true }). GUI posting itself passes
 * user_approved:true — the user's confirm click in the dashboard
 * is the approval, whatever the mode.
 *
 * Scheduled stories: POST /api/post-story with publish_at queues
 * locally (src/scheduled-stories.ts; the upload is copied into
 * <settings>/scheduled-media/ so it survives the GUI closing) and
 * this process's ticker publishes it when due. Reel/feed
 * publish_at goes through schedulePostCore (Meta published_at).
 * GET /api/scheduled-stories lists the queue honestly (pending /
 * overdue / published / failed); POST .../cancel cancels pending.
 *
 * Desktop mode (--desktop, for the Tauri shell): no idle
 * auto-shutdown, and closing the GUI does NOT stop the web relay —
 * the shell owns the process lifecycle. With --print-url the entry
 * point prints one JSON line {url, port} once listening (the token
 * is inside the URL) as the shell handshake.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { configDir, config, configJsonPath, isSingleExecutable } from "./config.js";
import { listAccountsPublic, getDefaultAccountId, requestDefaultAccountChange } from "./accounts.js";
import { getStartupMode, getAutostartStatus, requestStartupModeChange, syncAutostartEntries, type StartupMode } from "./startup.js";
import { ffprobeAvailable } from "./validate.js";
import {
  completeSetup, completeOAuthSetup, startOAuthListener, buildFacebookOAuthUrl,
  newOAuthState, OAUTH_REDIRECT_URI, SETUP_PERMISSIONS,
  type SetupOptions, type OAuthListener, type CompleteSetupResult,
} from "./setup.js";
import {
  postReelCore, postFeedImageCore, postStoryCore, schedulePostCore, listPostsCore,
  type PostReelArgs, type PostFeedImageArgs, type PostStoryArgs, type SchedulePostArgs,
} from "./tools.js";
import {
  approvalModeStatus, setApprovalMode, setApprovalPolicy, AUTO_CLIENT_OPTIONS,
  getApprovalAudit, listPendingApprovals, denyPendingApproval,
  recordApprovalAudit, sha256OfFile, buildDraftCard, consumePendingApproval,
  listPendingGuiActions, consumePendingGuiAction,
} from "./approval.js";
import {
  listScheduledStories, cancelScheduledStory, scheduledStorySummary,
  startScheduledStoryTicker,
} from "./scheduled-stories.js";
import { entryPath } from "./status.js";
import { createUninstallRequest, consumeUninstallToken, performCleanUninstall, type CleanUninstallOptions } from "./uninstall.js";
import {
  listAiClients, addAiClient, removeAiClient,
  type AiClientsOptions, type BridgeCommand,
} from "./ai-clients.js";
import { startConnect, type ConnectOptions } from "./connect.js";
import { getSharedRelay, RelayClient, type RelayOptions } from "./relay.js";
import { isBridgeEnabled, setBridgeEnabled, bridgePowerStatus, BRIDGE_OFF_ERROR } from "./power.js";
import { buildLocalAiInfo } from "./local-ai.js";
import { BRIDGE_VERSION } from "./version.js";
import { sanitizeForOutput } from "./sanitize.js";
import {
  getPendingTransfer, getTransferAudit, approveTransfer, denyTransfer,
  buildAiConnectPrompt, isTransferTarget, TRANSFER_TARGETS,
  type TransferDeps,
} from "./transfer.js";

export const GUI_VERSION = BRIDGE_VERSION;
const JSON_CAP = 1024 * 1024;
const UPLOAD_CAP = 100 * 1024 * 1024;
const UPLOAD_EXTS = new Set([".mp4", ".mov", ".jpg", ".jpeg", ".png", ".webp"]);

export interface GuiOptions {
  port?: number;
  openBrowser?: boolean;
  idleMs?: number;
  exitOnIdle?: boolean;
  /**
   * Desktop-shell mode (--desktop): no idle auto-shutdown, and
   * closing the GUI does not stop the web relay. The shell (Tauri)
   * owns the process and kills it when the app really quits.
   */
  desktop?: boolean;
  /** config.json for power/transfer state (tests; default: relay config path or the settings folder). */
  configPath?: string;
  log?: (msg: string) => void;
  /** Test seams (fake Meta API / temp paths / fake post). */
  setupOpts?: Omit<SetupOptions, "io">;
  postReelFn?: (args: PostReelArgs) => Promise<Record<string, unknown>>;
  postStoryFn?: (args: PostStoryArgs) => Promise<Record<string, unknown>>;
  postFeedFn?: (args: PostFeedImageArgs) => Promise<Record<string, unknown>>;
  schedulePostFn?: (args: SchedulePostArgs, opts?: { configPath?: string }) => Promise<Record<string, unknown>>;
  /** Scheduled-story ticker interval (default 30s; tests shorten it). */
  storyTickMs?: number;
  listPostsFn?: (args: { limit?: number; account?: string }) => Promise<Record<string, unknown>>;
  uploadDir?: string;
  /** OAuth callback port (tests; 0 = any free port). */
  oauthPort?: number;
  /** AI-client detection/merge seams (tests use a temp home). */
  aiClientsOpts?: Omit<AiClientsOptions, "bridgeCommand">;
  /** One-click connect seams (tests: fake backend / temp paths). */
  connectOpts?: Pick<ConnectOptions, "backend" | "port" | "envPath" | "configPath">;
  connectFn?: typeof startConnect;
  /** Opens a URL in the system browser (tests inject a recorder). */
  openExternalFn?: (url: string) => void;
  /** One-click connect wait limit (default 10 minutes). */
  connectTimeoutMs?: number;
  /** Clean-uninstall seams (tests: fake credential-store deletion). */
  uninstallOpts?: Pick<CleanUninstallOptions, "deleteTokenEntry" | "runCommand" | "includeLegacyCopies">;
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
    authUrl: string | null;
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
  // Scheduled-story executor for this process (desktop app / open
  // dashboard). Started once listening; stopped on close. The relay
  // loop, MCP process and wake helper cover the dashboard-closed
  // cases (see src/scheduled-stories.ts).
  let stopStoryTicker: (() => void) | null = null;
  const desktop = opts.desktop === true;
  // Power + transfer state live in the same config.json as everything
  // else (in production this is always <settings>/config.json).
  const stateConfigPath = opts.configPath ?? opts.relayOpts?.configPath ?? configJsonPath();

  const server = createServer((req, res) => {
    void handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
    });
  });

  function armIdle(): void {
    if (desktop) return; // desktop shell owns the lifecycle — never idle-shutdown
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
    if (stopStoryTicker) { stopStoryTicker(); stopStoryTicker = null; }
    if (oauthPending) { void oauthPending.listener.close(); oauthPending = null; }
    stopConnectListener(); connectPending = null;
    // Desktop mode: the relay outlives the GUI window (web AIs stay
    // connected while the app is in the tray); the shell stops the
    // whole process on quit. Normal GUI close stops polling.
    if (!desktop) relay.stop();
    for (const u of uploads.values()) { try { rmSync(u.path, { force: true }); } catch { /* best effort */ } }
    uploads.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  function sendJson(res: ServerResponse, status: number, obj: unknown): void {
    const body = JSON.stringify(sanitizeForOutput(obj));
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
        ...bridgePowerStatus(stateConfigPath),
        ...approvalModeStatus(stateConfigPath),
        scheduledStories: scheduledStorySummary({ configPath: stateConfigPath }),
        pendingTransfer: getPendingTransfer({ configPath: stateConfigPath }),
        accounts: listAccountsPublic(), startupMode: getStartupMode(),
        autostart: getAutostartStatus(), settingsFolder: configDir(),
        ffprobe: ffprobeAvailable(),
        mcpConfig: mcpConfigJson(), aiPrompt: AI_PROMPT,
        localAi: buildLocalAiInfo({
          bridgeCommand: bridgeCommand(),
          httpPort: config.httpPort,
          secretTokenSet: Boolean(config.secretToken),
          settingsFolder: configDir(),
        }),
        approvalAudit: getApprovalAudit(stateConfigPath, 10),
        autoClientOptions: AUTO_CLIENT_OPTIONS,
        pendingActions: listPendingGuiActions(stateConfigPath),
        pendingApprovals: listPendingApprovals(stateConfigPath).map((a) => ({
          approval_id: a.approval_id,
          client: a.client,
          expires_at: a.expires_at,
          media_sha256: a.media_sha256,
          draft_card: buildDraftCard(a.summary),
          kind: a.summary.kind,
          account_username: a.summary.account_username ?? null,
        })),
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

    // --- Master power -------------------------------------------------
    if (req.method === "GET" && url.pathname === "/api/update-check") {
      // Update notice only (never auto-update): compare with the
      // latest GitHub Release tag. Failure = no notice.
      try {
        const r = await fetch("https://api.github.com/repos/pratapsinghabhishek/instagram-mcp-bridge/releases/latest",
          { headers: { "User-Agent": "instagram-bridge" }, signal: AbortSignal.timeout(5000) });
        const j = (await r.json()) as { tag_name?: string; html_url?: string };
        const latest = String(j.tag_name ?? "").replace(/^v/, "");
        const cmp = (a: string, b: string) => { const x=a.split(".").map(Number),y=b.split(".").map(Number);
          for (let i=0;i<3;i++){ if ((x[i]||0)!==(y[i]||0)) return (x[i]||0)-(y[i]||0);} return 0; };
        const newer = latest && cmp(latest, GUI_VERSION) > 0;
        return sendJson(res, 200, { ok: true, current: GUI_VERSION, latest: latest || null,
          update_available: Boolean(newer),
          url: newer && typeof j.html_url === "string" && j.html_url.startsWith("https://github.com/") ? j.html_url : null });
      } catch { return sendJson(res, 200, { ok: true, current: GUI_VERSION, latest: null, update_available: false, url: null }); }
    }
    if (req.method === "GET" && url.pathname === "/api/power") {
      return sendJson(res, 200, { ok: true, ...bridgePowerStatus(stateConfigPath) });
    }
    if (req.method === "POST" && url.pathname === "/api/power") {
      const body = await readJson(req);
      const enabled = typeof body.enabled === "boolean" ? body.enabled
        : typeof body.bridge_enabled === "boolean" ? body.bridge_enabled : null;
      if (enabled === null) return sendJson(res, 400, { ok: false, error: "Send { enabled: true } or { enabled: false }." });
      try {
        setBridgeEnabled(enabled, stateConfigPath);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      // OFF stops web polling immediately; ON resumes it if web
      // access was left enabled. Other processes (stdio MCP, wake,
      // headless relay) fresh-read the flag on their next decision.
      if (enabled) relay.startIfEnabled();
      else relay.stop();
      return sendJson(res, 200, { ok: true, ...bridgePowerStatus(stateConfigPath), relay: relay.status() });
    }

    // --- Approval mode (ask / auto / draft) ---------------------------
    if (req.method === "GET" && url.pathname === "/api/approval-mode") {
      return sendJson(res, 200, { ok: true, ...approvalModeStatus(stateConfigPath) });
    }
    if (req.method === "POST" && url.pathname === "/api/approval-mode") {
      const body = await readJson(req);
      try {
        const r = setApprovalMode(body.mode ?? body.approval_mode, {
          consent: body.consent,
          configPath: stateConfigPath,
        });
        return sendJson(res, r.ok ? 200 : 400, r);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/approval-policy") {
      const body = await readJson(req);
      try {
        const r = setApprovalPolicy(
          { clients: body.clients, dailyCap: body.daily_cap ?? body.dailyCap },
          { consent: body.consent, configPath: stateConfigPath },
        );
        return sendJson(res, r.ok ? 200 : 400, r);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (req.method === "GET" && url.pathname === "/api/approval/pending") {
      return sendJson(res, 200, {
        ok: true,
        pending: listPendingApprovals(stateConfigPath).map((a) => ({
          approval_id: a.approval_id, client: a.client, expires_at: a.expires_at,
          media_sha256: a.media_sha256, draft_card: buildDraftCard(a.summary),
          kind: a.summary.kind, account_username: a.summary.account_username ?? null,
        })),
        audit: getApprovalAudit(stateConfigPath, 20),
        actions: listPendingGuiActions(stateConfigPath),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/action/decide") {
      // GUI-only execution of AI-requested confirm actions.
      const body = await readJson(req);
      const act = consumePendingGuiAction(String(body.action_id ?? ""), stateConfigPath);
      if (!act) return sendJson(res, 400, { ok: false, error: "That request is no longer pending (expired or already decided)." });
      if (body.approve !== true) return sendJson(res, 200, { ok: true, denied: true });
      if (act.type === "set_startup_mode") {
        const r = await requestStartupModeChange(act.value as StartupMode, true);
        return sendJson(res, r.ok ? 200 : 400, { ...r, approved: true });
      }
      const r = requestDefaultAccountChange(act.value, true);
      return sendJson(res, r.ok ? 200 : 400, { ...r, approved: true });
    }
    if (req.method === "POST" && url.pathname === "/api/approval/deny") {
      const body = await readJson(req);
      const denied = denyPendingApproval(String(body.approval_id ?? ""), { configPath: stateConfigPath });
      return sendJson(res, denied ? 200 : 400, denied
        ? { ok: true, denied: true }
        : { ok: false, error: "That draft is no longer pending (expired or already decided)." });
    }
    if (req.method === "POST" && url.pathname === "/api/approval/approve") {
      // GUI file-drop / web-AI draft fallback: the user approves the
      // exact snapshotted draft here; publishing goes through the
      // same cores with the approval_id binding intact.
      const body = await readJson(req);
      const approvalId = String(body.approval_id ?? "");
      const pending = listPendingApprovals(stateConfigPath).find((a) => a.approval_id === approvalId);
      if (!pending) {
        return sendJson(res, 400, { ok: false, error: "That draft is no longer pending (expired or already decided). Ask the AI for a fresh draft." });
      }
      if (!isBridgeEnabled(stateConfigPath)) {
        return sendJson(res, 403, { ok: false, bridge_enabled: false, error: BRIDGE_OFF_ERROR });
      }
      const sum = pending.summary;
      const common = {
        caption: sum.caption, hashtags: sum.hashtags,
        cross_post_facebook: Boolean(sum.cross_post_facebook),
        account: pending.request_account || undefined,
        user_approved: true, approval_id: approvalId,
        _client: "dashboard-approval",
      };
      // Consume the snapshot (hash-verified) and publish exact bytes.
      const consumed = await consumePendingApproval(approvalId, sum, {
        configPath: stateConfigPath,
        requestAccount: pending.request_account,
      });
      if (!consumed.ok) return sendJson(res, 400, { ok: false, error: consumed.error });
      let r: Record<string, unknown>;
      try {
        if (sum.kind === "reel") {
          r = await (opts.postReelFn ?? postReelCore)({
            ...common, file: consumed.file, cover: consumed.cover,
            comments_enabled: sum.comments_enabled ?? true,
            _media_sha256: consumed.record.media_sha256 ?? undefined,
          });
        } else if (sum.kind === "feed_image") {
          r = await (opts.postFeedFn ?? postFeedImageCore)({
            ...common, file: consumed.file,
            _media_sha256: consumed.record.media_sha256 ?? undefined,
          });
        } else if (sum.kind === "story") {
          r = await (opts.postStoryFn ?? postStoryCore)({
            ...common, file: consumed.file, media_kind: sum.media_kind ?? "image",
            _media_sha256: consumed.record.media_sha256 ?? undefined,
          });
        } else {
          const kind = sum.kind === "scheduled_story" ? "story" : sum.kind === "scheduled_image" ? "image" : "reel";
          r = await (opts.schedulePostFn ?? schedulePostCore)({
            ...common, file: consumed.file, cover: consumed.cover, kind,
            media_kind: sum.media_kind, publish_at: sum.publish_at ?? "",
            owned_file: kind === "story" && Boolean(consumed.record.snapshot_file),
            media_sha256: consumed.record.media_sha256 ?? undefined,
            _media_sha256: consumed.record.media_sha256 ?? undefined,
          }, { configPath: stateConfigPath });
        }
      } finally {
        if (!(sum.kind === "scheduled_story")) consumed.cleanup();
      }
      recordApprovalAudit({
        client: "dashboard-approval", kind: sum.kind,
        account_username: sum.account_username,
        decision: r.ok === true ? (r.scheduled === true ? "scheduled" : "published") : "publish_failed",
        media_sha256: consumed.record.media_sha256 ?? undefined,
        media_id: typeof r.media_id === "string" ? r.media_id : undefined,
      }, stateConfigPath);
      return sendJson(res, r.ok === true ? 200 : 400, r);
    }

    // --- Transfer access (GUI approval is the only execution path) ----
    const transferDeps = (): TransferDeps => ({
      addLocal: async (target) => {
        const r = await addAiClient(target, aiOpts());
        return { ok: r.ok, message: r.message };
      },
      removeLocal: async (target) => {
        const r = await removeAiClient(target, aiOpts());
        return { ok: r.ok, message: r.message };
      },
      listConnectedLocal: () => listAiClients(aiOpts()).filter((c) => c.connected).map((c) => c.id),
      ensureWeb: async () => {
        const st = await relay.enable();
        const sync = await syncAutostartEntries().catch(() => null);
        return {
          serverUrl: st.mcpUrl,
          ...(sync && !sync.ok
            ? { warning: `Web access is on, but the auto-start entry could not be updated: ${sync.error}` }
            : {}),
          ...(getStartupMode() !== "auto_start"
            ? { warning: "Auto-start is off, so web AIs can only reach this PC while the bridge is running. Turn Auto-start at login ON in Status to stay connected after a reboot." }
            : {}),
        };
      },
      listWebClients: () => relay.listClients(true),
      revokeWebClient: (id) => relay.revokeClient(id),
      bridgeCommand: bridgeCommand(),
    });
    if (req.method === "GET" && url.pathname === "/api/transfer/pending") {
      const pending = getPendingTransfer({ configPath: stateConfigPath });
      return sendJson(res, 200, {
        ok: true,
        pending,
        pending_transfers: pending ? [pending] : [],
        audit: getTransferAudit({ configPath: stateConfigPath }).slice(-10),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/transfer/approve") {
      const body = await readJson(req);
      if (!isBridgeEnabled(stateConfigPath)) {
        // Approving grants access; while the master switch is OFF
        // nothing new is granted. The request stays pending (until
        // its 10-minute expiry) so it can be approved after turning on.
        return sendJson(res, 403, { ok: false, bridge_enabled: false, error: BRIDGE_OFF_ERROR });
      }
      // The GUI tick is the ONLY revoke decision: omitted/false means
      // keep old access, whatever the requesting AI asked for.
      const r = await approveTransfer(
        body.id ? String(body.id) : undefined,
        { revokeOld: body.revoke_old === true },
        transferDeps(),
        { configPath: stateConfigPath },
      );
      return sendJson(res, r.ok ? 200 : 400, r);
    }
    if (req.method === "POST" && url.pathname === "/api/transfer/deny") {
      const body = await readJson(req);
      const r = denyTransfer(body.id ? String(body.id) : undefined, { configPath: stateConfigPath });
      return sendJson(res, r.ok ? 200 : 400, r);
    }
    if (req.method === "GET" && url.pathname === "/api/ai-prompt") {
      const target = url.searchParams.get("target") ?? "";
      if (!isTransferTarget(target)) {
        return sendJson(res, 400, { ok: false, error: `Unknown target. Use one of: ${TRANSFER_TARGETS.join(", ")}.` });
      }
      const serverUrl = relay.status().mcpUrl;
      return sendJson(res, 200, {
        ok: true,
        target,
        prompt: buildAiConnectPrompt(target, { bridgeCommand: bridgeCommand(), serverUrl }),
        ...(target.endsWith("-web") ? { server_url: serverUrl } : {}),
      });
    }

    // --- Default account ----------------------------------------------
    if (req.method === "POST" && url.pathname === "/api/accounts/default") {
      const body = await readJson(req);
      const account = String(body.account ?? "").trim();
      if (!account) return sendJson(res, 400, { ok: false, error: "Choose an account first." });
      // Same confirm gate as the MCP tool: no confirm, no switch —
      // the response carries the exact question to confirm.
      const r = requestDefaultAccountChange(account, body.confirm === true);
      return sendJson(res, r.ok ? 200 : 400, {
        ...r,
        accounts: listAccountsPublic(),
        default_account_id: getDefaultAccountId(),
      });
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
      // If power was turned back ON (here or in another app window),
      // resume polling; startIfEnabled is a no-op while OFF.
      relay.startIfEnabled();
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
      const connectBody = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const connectRoute = connectBody.route === "instagram" || connectBody.route === "facebook" ? connectBody.route : "unified";
      if (connectPending && (connectPending.state === "starting" || connectPending.state === "waiting")) {
        return sendJson(res, 400, { ok: false, error: "A connection is already in progress. Finish it in the browser tab, or cancel it first." });
      }
      if (connectRoute === "instagram" || connectRoute === "unified") {
        // Preflight: the backend needs its Meta configuration for this
        // route. If it says not configured, explain instead of opening
        // a dead tab.
        try {
          const backend = (opts.connectOpts?.backend || config.backendUrl).replace(/\/$/, "");
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), 8000);
          const h = await fetch(`${backend}/health`, { signal: ctl.signal }).finally(() => clearTimeout(t));
          const hj = (await h.json().catch(() => ({}))) as Record<string, unknown>;
          if (connectRoute === "unified" && hj.unified_login_configured === false) {
            return sendJson(res, 400, { ok: false, error:
              "Connect Instagram is not set up on the bridge server yet, so this button cannot work today. " +
              "It needs Meta Unified Login configured on the server (an Instagram-Login-Compatible configuration). " +
              "Use Connect with Facebook meanwhile — or ask the bridge owner to finish the Unified Login setup." });
          }
          if (connectRoute === "instagram" && hj.instagram_login_configured === false) {
            return sendJson(res, 400, { ok: false, error:
              "Instagram Login is not set up on the bridge server yet, so this button cannot work today. " +
              "Use Connect Instagram (the main button) instead." });
          }
        } catch { /* backend waking up — proceed; the start page will explain */ }
      }
      const pending: NonNullable<typeof connectPending> = { state: "starting", server: null, timer: null, result: null, error: null, authUrl: null };
      connectPending = pending;
      const ready = new Promise<string>((resolve, reject) => {
        const fn = opts.connectFn ?? startConnect;
        try {
          pending.server = fn({
            route: connectRoute,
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
      pending.authUrl = authUrl;
      // Open the approval page in the SYSTEM browser from here. The
      // Tauri webview silently drops target="_blank"/window.open in
      // some WebView2 builds (live failure 2026-12-17: the "Open the
      // approval page" link did nothing), so the dashboard must not
      // rely on webview new-window handling for this step.
      (opts.openExternalFn ?? tryOpenBrowser)(authUrl);
      pending.timer = setTimeout(() => {
        if (connectPending !== pending || pending.state !== "waiting") return;
        pending.state = "error";
        pending.error = "The connection timed out waiting for approval. Nothing was saved — click Connect to try again.";
        stopConnectListener();
      }, opts.connectTimeoutMs ?? 10 * 60_000);
      pending.timer.unref?.();
      return sendJson(res, 200, { ok: true, state: "waiting", authUrl });
    }
    if (req.method === "POST" && url.pathname === "/api/connect/open") {
      // Re-open the approval page (user closed the tab / browser did
      // not come forward). URL comes from server state, never client.
      if (!connectPending?.authUrl || connectPending.state !== "waiting") {
        return sendJson(res, 400, { ok: false, error: "No approval page is waiting. Click Connect Instagram to start again." });
      }
      (opts.openExternalFn ?? tryOpenBrowser)(connectPending.authUrl);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/open-external") {
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const target = String(body.url ?? "");
      if (!isAllowedExternalUrl(target)) {
        return sendJson(res, 400, { ok: false, error: "That link cannot be opened from the dashboard." });
      }
      (opts.openExternalFn ?? tryOpenBrowser)(target);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/connect/status") {
      if (!connectPending) return sendJson(res, 200, { ok: true, state: "idle" });
      return sendJson(res, 200, {
        ok: true, state: connectPending.state,
        result: connectPending.result, error: connectPending.error,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/connect/code") {
      const body = await readJson(req);
      const code = String(body.code ?? "").trim();
      if (!connectPending || connectPending.state !== "waiting" || !connectPending.server) {
        return sendJson(res, 400, { ok: false, error: "No connection is waiting. Click Connect Instagram first." });
      }
      if (!code) return sendJson(res, 400, { ok: false, error: "Type the code shown on the approval page." });
      const submit = (connectPending.server as Server & { submitPickupCode?: (c: string) => boolean }).submitPickupCode;
      if (!submit || !submit(code)) {
        return sendJson(res, 400, { ok: false, error: "That code could not be used. Check it and try again." });
      }
      return sendJson(res, 200, { ok: true });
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
      if (!isBridgeEnabled(stateConfigPath)) {
        return sendJson(res, 403, { ok: false, bridge_enabled: false, error: BRIDGE_OFF_ERROR });
      }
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
    // --- Posting (reel / story / feed; optional publish_at) -----------
    // The confirm click in this dashboard IS the user's approval, so
    // every core call passes user_approved:true — the approval mode
    // gates AI-initiated posts, never the user's own dashboard post.
    const postRoute = async (
      kind: "reel" | "story" | "feed",
      body: Record<string, unknown>,
    ): Promise<{ status: number; payload: Record<string, unknown> }> => {
      if (!isBridgeEnabled(stateConfigPath)) {
        return { status: 403, payload: { ok: false, bridge_enabled: false, error: BRIDGE_OFF_ERROR } };
      }
      if (body.confirm !== true) {
        return { status: 400, payload: { ok: false, needs_confirmation: true, error: "Please review and confirm before publishing." } };
      }
      const media = uploads.get(String(body.uploadId ?? ""));
      if (!media) return { status: 400, payload: { ok: false, error: "Media file not found — pick the file again." } };
      const cover = body.coverUploadId ? uploads.get(String(body.coverUploadId)) : undefined;
      const hashtags = Array.isArray(body.hashtags) ? body.hashtags.map(String) : String(body.hashtags ?? "").split(/\s+/).filter(Boolean);
      const caption = String(body.caption ?? "");
      const crossPostFacebook = body.cross_post_facebook === true;
      const account = body.account ? String(body.account) : undefined;
      const publishAt = typeof body.publish_at === "string" && body.publish_at.trim() ? body.publish_at.trim() : undefined;
      // Exact bytes: the upload is already a bridge-owned copy; hash
      // it for the audit log and scheduled-story verification.
      const mediaSha256 = await sha256OfFile(media.path).catch(() => undefined);
      const trusted = {
        _client: "dashboard", _trusted_approval: true, _media_sha256: mediaSha256,
      };
      const auditGuiOutcome = (r: Record<string, unknown>, scheduled = false) => {
        recordApprovalAudit({
          client: "dashboard",
          kind: scheduled ? `scheduled_${kind}` : kind,
          decision: r.ok === true ? (scheduled || r.scheduled === true ? "scheduled" : "published") : "publish_failed",
          media_sha256: mediaSha256,
          media_id: typeof r.media_id === "string" ? r.media_id : undefined,
          detail: r.ok === true ? undefined : String(r.error ?? "").slice(0, 200),
        }, stateConfigPath);
      };
      const cleanupUploads = () => {
        for (const u of [media, cover]) if (u) { try { rmSync(u.path, { force: true }); } catch { /* ignore */ } }
        uploads.delete(String(body.uploadId));
        if (body.coverUploadId) uploads.delete(String(body.coverUploadId));
      };

      if (publishAt) {
        // Scheduled story: copy the upload into the settings folder
        // first — GUI uploads are deleted when the dashboard closes,
        // and the queue entry must still find its file when due.
        let file = media.path;
        let ownedFile = false;
        if (kind === "story") {
          const dir = join(dirname(stateConfigPath), "scheduled-media");
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          file = join(dir, `${randomBytes(12).toString("hex")}${extname(media.path).toLowerCase()}`);
          copyFileSync(media.path, file);
          ownedFile = true;
        }
        const fn = opts.schedulePostFn ?? schedulePostCore;
        const r = await fn(
          {
            file,
            kind: kind === "feed" ? "image" : kind,
            ...(kind === "story"
              ? { media_kind: body.media_kind === "video" || body.media_kind === "image" ? body.media_kind : undefined }
              : {}),
            caption,
            hashtags,
            cross_post_facebook: crossPostFacebook,
            cover: cover?.path,
            publish_at: publishAt,
            account,
            user_approved: true,
            owned_file: ownedFile,
            media_sha256: mediaSha256,
            ...trusted,
          },
          { configPath: stateConfigPath },
        );
        auditGuiOutcome(r, true);
        if (r.ok) cleanupUploads();
        else if (ownedFile) { try { rmSync(file, { force: true }); } catch { /* ignore */ } }
        return { status: r.ok ? 200 : 400, payload: r };
      }

      let r: Record<string, unknown>;
      if (kind === "reel") {
        const fn = opts.postReelFn ?? postReelCore;
        r = await fn({ file: media.path, caption, hashtags, cover: cover?.path, account, cross_post_facebook: crossPostFacebook, user_approved: true, ...trusted });
      } else if (kind === "story") {
        const fn = opts.postStoryFn ?? postStoryCore;
        r = await fn({
          file: media.path,
          media_kind: body.media_kind === "video" || body.media_kind === "image"
            ? body.media_kind
            : [".mp4", ".mov"].includes(extname(media.path).toLowerCase()) ? "video" : "image",
          caption,
          account,
          cross_post_facebook: crossPostFacebook,
          user_approved: true,
          ...trusted,
        });
      } else {
        const fn = opts.postFeedFn ?? postFeedImageCore;
        r = await fn({ file: media.path, caption, hashtags, account, cross_post_facebook: crossPostFacebook, user_approved: true, ...trusted });
      }
      auditGuiOutcome(r);
      if (r.ok) cleanupUploads();
      return { status: r.ok ? 200 : 400, payload: r };
    };
    if (req.method === "POST" && url.pathname === "/api/post-reel") {
      const r = await postRoute("reel", await readJson(req));
      return sendJson(res, r.status, r.payload);
    }
    if (req.method === "POST" && url.pathname === "/api/post-story") {
      const r = await postRoute("story", await readJson(req));
      return sendJson(res, r.status, r.payload);
    }
    if (req.method === "POST" && url.pathname === "/api/post-feed") {
      const r = await postRoute("feed", await readJson(req));
      return sendJson(res, r.status, r.payload);
    }
    if (req.method === "GET" && url.pathname === "/api/scheduled-stories") {
      return sendJson(res, 200, {
        ok: true,
        stories: listScheduledStories({ configPath: stateConfigPath }),
        summary: scheduledStorySummary({ configPath: stateConfigPath }),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/scheduled-stories/cancel") {
      const body = await readJson(req);
      const entry = cancelScheduledStory(String(body.id ?? ""), { configPath: stateConfigPath });
      if (!entry) {
        return sendJson(res, 400, { ok: false, error: "That scheduled story is not pending any more, so it cannot be cancelled." });
      }
      if (entry.owned_file) { try { rmSync(entry.file, { force: true }); } catch { /* ignore */ } }
      return sendJson(res, 200, { ok: true, cancelled: entry.id, stories: listScheduledStories({ configPath: stateConfigPath }) });
    }
    if (req.method === "POST" && url.pathname === "/api/uninstall-request") {
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const created = createUninstallRequest();
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      // Keep-settings preference from the dashboard checkbox (unchecked
      // by default = delete everything); the final page shows the same
      // checkbox so the user can still change their mind there.
      const keep = body.keepSettings === true ? "&keep=1" : "";
      return sendJson(res, 200, { ok: true, url: `http://127.0.0.1:${port}/uninstall?token=${created.token}&t=${token}${keep}` });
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
      // Clean uninstall: AI entries + auto-start + settings folder,
      // unless the user ticked "Keep my settings" (unchecked by
      // default; deleteToken:false from older pages means the same).
      const r = await performCleanUninstall({
        keepSettings: body.keepSettings === true || body.deleteToken === false,
        feedbackText: body.feedback ? String(body.feedback).slice(0, 2000) : undefined,
        relayDisable,
        settingsDir: dirname(stateConfigPath),
        home: opts.aiClientsOpts?.homeDir,
        platform: opts.aiClientsOpts?.platform,
        aiClientsOpts: { ...(opts.aiClientsOpts ?? {}), bridgeCommand: bridgeCommand() },
        ...(opts.uninstallOpts ?? {}),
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
      stopStoryTicker = startScheduledStoryTicker(
        (a) => (opts.postStoryFn ?? postStoryCore)(a),
        { configPath: stateConfigPath, intervalMs: opts.storyTickMs, log },
      );
      log(`Instagram Posting MCP Bridge dashboard: ${url}`);
      log("Keep this window open while you use the dashboard. It closes itself after 15 minutes idle.");
      if (opts.openBrowser !== false) tryOpenBrowser(url);
      resolve({ server, url, token, port, close });
    });
  });
}

/** Hosts the dashboard may ask the OS to open (help/approval links). */
export function isAllowedExternalUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  return [
    "facebook.com", "www.facebook.com", "business.facebook.com",
    "developers.facebook.com", "instagram.com", "www.instagram.com",
    "github.com", "ig-bridge-backend.onrender.com",
  ].includes(host);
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
<style>*{box-sizing:border-box}html,body{max-width:100%;overflow-x:hidden}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#f7f7f8;color:#111827;display:grid;place-items:center;min-height:100vh;margin:0;overflow-wrap:anywhere;line-height:1.5}
.card{background:#ffffff;border:1px solid #e3e6ea;border-radius:16px;padding:32px;max-width:min(460px,92vw);width:92%;min-width:0;box-shadow:0 1px 2px rgba(16,24,40,.04)}
button{font-size:15px;padding:11px 18px;border-radius:10px;border:1px solid transparent;cursor:pointer;margin:6px 6px 0 0;font-weight:600}
.yes{background:#b42318;color:#ffffff}.no{background:#ffffff;color:#111827;border-color:#c9ced6}
label{display:block;margin:14px 0}textarea{width:100%;background:#ffffff;color:#111827;border:1px solid #c9ced6;border-radius:10px;padding:10px;font-family:inherit}
button:focus-visible,textarea:focus-visible,input:focus-visible{outline:3px solid #2563eb;outline-offset:2px}</style></head>
<body><div class="card" id="c"><h2>Uninstall the bridge?</h2>
<p>Nothing is deleted until you click the final Uninstall button.</p>
<div id="s1"><button type="button" class="no" onclick="document.getElementById('c').innerHTML='<h2>Cancelled</h2><p>Nothing was deleted. You can close this tab.</p>'">No, keep it</button>
<button type="button" class="yes" onclick="document.getElementById('s1').style.display='none';document.getElementById('s2').style.display='block'">Yes, uninstall</button></div>
<div id="s2" style="display:none"><p>This removes the bridge from your AI tools, removes auto-start, and deletes your Instagram token and settings from this PC.</p>
<label><input type="checkbox" id="keep"> Keep my settings <span style="color:#5b6472">(token and config stay, so reinstalling reconnects instantly)</span></label>
<p style="color:#5b6472">Unchecked (the default) deletes everything, including your Instagram token and settings.</p>
<label for="fb">Feedback (optional, stays on this PC)</label><textarea id="fb" rows="3"></textarea>
<button type="button" class="yes" onclick="go()">Uninstall</button><p id="msg"></p></div></div>
<script>
const q=new URLSearchParams(location.search);
if(q.get('keep')==='1')document.getElementById('keep').checked=true;
async function go(){const r=await fetch('/api/uninstall',{method:'POST',headers:{'Content-Type':'application/json','X-Gui-Token':q.get('t')||''},
body:JSON.stringify({token:q.get('token'),keepSettings:document.getElementById('keep').checked,feedback:document.getElementById('fb').value})});
const j=await r.json();
document.getElementById('c').innerHTML=(j.ok?'<h2>Thank you for using us</h2>':'<h2>Uninstall finished with problems</h2>')+
'<p>Removed:<br>'+(j.removed||[]).join('<br>')+'</p><p>Kept:<br>'+(j.kept||[]).join('<br>')+'</p>'+
((j.errors||[]).length?'<p>Problems:<br>'+j.errors.join('<br>')+'</p>':'')+'<p>You can close this tab.</p>';}
</script></body></html>`;

const DASHBOARD_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Instagram Posting MCP Bridge</title>
<style>
*{box-sizing:border-box}html,body{max-width:100%;overflow-x:hidden}
:root{--ink:#111827;--muted:#5b6472;--line:#e3e6ea;--bg:#f7f7f8;--card:#ffffff;--accent:#d62976;--ok:#137a3f;--okbg:#e7f6ec;--warn:#9a5b00;--warnbg:#fff4e0;--err:#b42318;--focus:#2563eb}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;margin:0;background:var(--bg);color:var(--ink);overflow-wrap:break-word;line-height:1.5}
.topbar{position:sticky;top:0;z-index:10;background:#ffffff;border-bottom:1px solid var(--line)}
.topbar-inner{width:100%;max-width:860px;margin:0 auto;padding:14px 16px;display:flex;align-items:center;gap:14px;flex-wrap:wrap;min-width:0}
.brand{display:flex;align-items:center;gap:12px;flex:1;min-width:0}
.logo{width:38px;height:38px;border-radius:11px;flex:0 0 auto;background:linear-gradient(45deg,#feda75,#fa7e1e 30%,#d62976 55%,#962fbf 80%,#4f5bd5)}
.brand h1{font-size:19px;margin:0;line-height:1.25}
.brand p{margin:2px 0 0;color:var(--muted);font-size:13px}
.powerbox{display:flex;align-items:center;gap:12px;flex:0 1 auto}
.powerlabel{font-weight:700;font-size:14px;text-align:right}
.powerlabel span{display:block;font-weight:400;color:var(--muted);font-size:12px}
.switch{position:relative;width:84px;height:44px;border-radius:999px;border:1px solid var(--line);background:#d7dbe0;cursor:pointer;padding:0;flex:0 0 auto;transition:background .15s}
.switch .knob{position:absolute;top:3px;left:3px;width:36px;height:36px;border-radius:50%;background:#ffffff;box-shadow:0 1px 4px rgba(0,0,0,.25);transition:left .15s}
.switch .sw-text{position:absolute;top:50%;transform:translateY(-50%);font-weight:800;font-size:13px;color:#ffffff;right:12px}
.switch[aria-checked="true"]{background:var(--ok)}
.switch[aria-checked="true"] .knob{left:43px}
.switch[aria-checked="true"] .sw-text{right:auto;left:14px}
.switch[aria-checked="false"] .sw-text{color:#4b5563}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,a:focus-visible,summary:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
main{width:100%;max-width:860px;margin:0 auto;padding:22px 16px 64px;display:grid;grid-template-columns:minmax(0,1fr);gap:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px;min-width:0;max-width:100%;box-shadow:0 1px 2px rgba(16,24,40,.04)}
p,div,span,b,label,summary,legend{min-width:0;overflow-wrap:anywhere}
img,video{max-width:100%;height:auto}
.card h2{margin:0 0 6px;font-size:20px}
.card h3{font-size:16px}
.sub{color:var(--muted);margin:0 0 14px}
button{font-size:15px;padding:11px 18px;border-radius:10px;border:1px solid transparent;cursor:pointer;background:var(--ink);color:#ffffff;font-weight:600;flex:0 1 auto;max-width:100%}
button.primary{background:linear-gradient(45deg,#fa7e1e,#d62976 60%,#962fbf)}
button.ghost{background:#ffffff;color:var(--ink);border-color:#c9ced6}
button.danger{background:#ffffff;color:var(--err);border-color:#e5b4b0}
button:disabled{opacity:.5;cursor:wait}
input[type=text],input[type=password],input[type=file],input[type=datetime-local],textarea,select{width:100%;max-width:100%;min-width:0;background:#ffffff;color:var(--ink);border:1px solid #c9ced6;border-radius:10px;padding:11px 12px;font-size:15px;margin:6px 0 12px;font-family:inherit}
label{font-weight:600;display:block;margin-top:10px}
.hint{color:var(--muted);font-size:14px;font-weight:400}
pre{background:#f7f7f8;border:1px solid var(--line);border-radius:10px;padding:14px;overflow:auto;font-size:13px;max-width:100%;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.pill{display:inline-block;background:var(--okbg);color:var(--ok);border-radius:999px;padding:3px 12px;font-size:13px;font-weight:700;white-space:nowrap}
.pill.warn{background:var(--warnbg);color:var(--warn)}
.pill.off{background:#eef0f2;color:#4b5563}
.step{border:1px solid var(--line);border-radius:12px;padding:16px;margin:12px 0;min-width:0;max-width:100%}
.step h3{margin:0 0 8px}
.step.done{border-color:#9fd3ae;background:#fbfefc}
.num{display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;background:var(--ink);color:#ffffff;font-weight:700;margin-right:8px;font-size:14px}
a{color:#b01e63;overflow-wrap:anywhere}
.msg{margin-top:12px;white-space:pre-wrap;overflow-wrap:anywhere}
.err{color:var(--err)}.ok{color:var(--ok)}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;min-width:0;max-width:100%}
.row>*{min-width:0}
dialog{background:#ffffff;color:var(--ink);border:1px solid var(--line);border-radius:16px;max-width:min(460px,92vw);width:92%}
dialog::backdrop{background:rgba(17,24,39,.45)}
.post{border-top:1px solid var(--line);padding:12px 0;min-width:0;max-width:100%}
fieldset{border:0;margin:0;padding:0;min-width:0}
legend{font-weight:700;padding:0;margin-bottom:8px}
.radio-card{display:flex;gap:12px;align-items:flex-start;border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:10px 0;cursor:pointer;font-weight:400;background:#ffffff}
.radio-card:hover{border-color:#c9ced6}
.radio-card input{margin-top:4px;width:18px;height:18px;flex:0 0 auto;accent-color:var(--accent)}
.radio-card b{display:block}
.radio-card .hint{display:block;margin-top:2px}
.account-row{display:flex;gap:12px;align-items:center;border:1px solid var(--line);border-radius:12px;padding:12px 16px;margin:10px 0;flex-wrap:wrap}
.account-row label{display:flex;gap:10px;align-items:center;margin:0;cursor:pointer;flex:1;min-width:0}
.account-row input{width:18px;height:18px;accent-color:var(--accent);flex:0 0 auto}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0 6px}
.dropzone{border:2px dashed #c9ced6;border-radius:12px;padding:16px;margin:14px 0;background:#fbfbfc}
.dropzone.dragover{border-color:var(--accent);background:#fdf2f7}
.tab{background:#ffffff;color:var(--ink);border:1px solid #c9ced6;border-radius:999px;padding:9px 18px}
.tab[aria-selected="true"]{background:var(--ink);color:#ffffff;border-color:var(--ink)}
details{margin-top:16px}
summary{cursor:pointer;font-weight:600}
hr.sep{border:0;border-top:1px solid var(--line);margin:20px 0}
@media (max-width:640px){main{padding:14px 10px 48px}.card{padding:18px 16px}.topbar-inner{padding:12px 14px}.brand p{display:none}button{padding:11px 14px}.powerlabel span{display:none}}
</style></head><body>
<header class="topbar"><div class="topbar-inner">
<div class="brand"><div class="logo" aria-hidden="true"></div>
<div><h1>Instagram Posting MCP Bridge</h1>
<p>Post to Instagram through your AI — everything stays on this computer.</p></div></div>
<span class="pill off" id="statusPill" role="status">Loading…</span>
<div class="powerbox">
<div class="powerlabel" id="powerLabel">Bridge power<span id="powerHint">Off = no AI can post or read</span></div>
<button type="button" class="switch" id="powerToggle" role="switch" aria-checked="false" aria-labelledby="powerLabel" onclick="togglePower()"><span class="sw-text" id="powerText">OFF</span><span class="knob" aria-hidden="true"></span></button>
</div></div></header>
<main>

<section class="card" id="connectCard" aria-labelledby="h-connect"><h2 id="h-connect">1. Connect Instagram</h2>
<p class="sub">Accounts this bridge can post to. Choose the default account — posts go there unless your AI names another account for one post.</p>
<fieldset><legend>Connected accounts (default account)</legend>
<div id="accounts"><p class="hint">Loading…</p></div></fieldset>
<div class="msg" id="defaultMsg" aria-live="polite"></div>
<hr class="sep">
<p class="sub"><b>Connect Instagram</b> is the main way: Meta lets you sign in with Instagram or Facebook, and no Facebook Page is needed — just a professional (Business/Creator) Instagram account. Meta may show a business-portfolio step during sign-in; pick or create the portfolio that owns your Instagram account. <b>Connect with Facebook</b> is optional — add it only if you also want Facebook Page cross-posting (that needs your Instagram linked to a Facebook Page you manage).</p>
<p class="hint">Honest note: the main Connect Instagram route cannot post to a Facebook Page — Page posting always needs the Facebook connection. So the Facebook cross-post toggle below stays disabled until a Facebook-connected account is selected.</p>
<p class="hint">Available now for the app team and invited testers. Public access opens after Meta App Review — if Meta says this app is not available to you, you are not invited yet; use “Use your own Meta App” below instead. Your Instagram account must be a professional (Business or Creator) account; the optional Facebook route also needs it linked to a Facebook Page you manage. Your token passes through our server only for the few seconds it takes to reach this PC, is never stored there, and is saved only on this PC — never paste it into any chat.</p>
<div class="row"><button type="button" class="primary" id="igLoginBtn" onclick="doOneClick('unified')">Connect Instagram</button>
<button type="button" id="oneClickBtn" onclick="doOneClick('facebook')">Connect with Facebook (optional, for Page cross-post)</button>
<button type="button" class="ghost" id="oneClickCancel" onclick="cancelOneClick()" style="display:none">Cancel</button></div>
<div class="msg" id="oneClickMsg" aria-live="polite"></div>
<div id="pickupBox" style="display:none;margin-top:10px">
<label for="pickupCode">Code from the approval page</label>
<p class="hint">After you approve, that page shows a code like <b>ABCD-EFGH</b>. Type it here. <b>Never share this code with anyone</b> — nobody from Instagram, Meta or this app will ever ask for it. (If the app already shows connected, you can skip this.)</p>
<div class="row"><input type="text" id="pickupCode" autocomplete="off" autocapitalize="characters" placeholder="ABCD-EFGH" style="flex:1;margin:0">
<button type="button" class="primary" onclick="submitPickup()">Finish connecting</button></div>
<div class="msg" id="pickupMsg" aria-live="polite"></div></div>

<details id="setupCard"><summary>Use your own Meta App <span class="hint">(alternative — about 10–15 minutes, first time only)</span></summary>
<p class="sub" style="margin-top:12px">Prefer your own app, or not invited to one-click yet? For your own account, Meta requires no review and no business documents. Your token is saved only on this PC — never paste it into any chat.</p>
<div class="step" id="step1"><h3><span class="num">1</span>Instagram account check</h3>
<p>Your account must be a <b>Business or Creator</b> account, linked to a <b>Facebook Page</b>.</p>
<p class="hint">Instagram app → Settings → Account type → Switch to professional. To link a Page: Edit profile → Page. No Page yet? <a href="https://facebook.com/pages/create" target="_blank" rel="noopener">Create one free</a>.</p>
<button type="button" class="ghost" onclick="doneStep(1)">Done ✓</button></div>
<div class="step" id="step2"><h3><span class="num">2</span>Create your Meta App</h3>
<p><a href="https://developers.facebook.com/apps" target="_blank" rel="noopener">developers.facebook.com/apps</a> → Create App → Use case <b>Other</b> → Type <b>Business</b>.</p>
<p class="hint">Do not use Instagram / Insta / Gram / Facebook / FB / Meta in the app name — Meta will reject it.</p>
<p>Then add two products in the dashboard: <b>Add product → Instagram → Set up</b>, and <b>Add product → Facebook Login → Set up</b>.</p>
<p>Open <b>Facebook Login → Settings</b>, paste this exact address into <b>Valid OAuth Redirect URIs</b>, and click <b>Save changes</b>:</p>
<p class="hint">Newer apps may only offer <b>Facebook Login for Business</b> instead. If so, add that, create a configuration under <b>Facebook Login for Business → Configurations</b> (General, user access token, Pages + Instagram accounts assets, the 6 permissions the bridge asks for), and paste the address below into <b>Facebook Login for Business → Settings</b>. Honest note: this newer path is not yet verified end-to-end on a fresh app — if Connect fails there, note what Facebook showed rather than retrying blindly.</p>
<div class="row"><label class="hint" for="redirectUri" style="margin:0">Redirect address</label>
<input type="text" id="redirectUri" readonly value="http://localhost:18787/oauth/callback" style="flex:1;margin:0">
<button type="button" class="ghost" onclick="copyRedirect()">Copy</button></div>
<p class="hint">This is a local address on your own PC — Facebook sends the approval back to the bridge there. It never changes, so you only paste it once.</p>
<button type="button" class="ghost" onclick="doneStep(2)">Done ✓</button></div>
<div class="step" id="step3"><h3><span class="num">3</span>Connect with your app</h3>
<p>Enter your App ID and App Secret (<b>App settings → Basic</b> in your app dashboard), then click Connect. Facebook will ask you to approve your Page and Instagram account — the permissions are requested automatically, nothing to tick and no token to copy.</p>
<label for="oauthAppId">App ID</label>
<input type="text" id="oauthAppId" autocomplete="off" placeholder="e.g. 1234567890123456">
<label for="oauthAppSecret">App Secret <span class="hint">(used once, never saved)</span></label>
<input type="password" id="oauthAppSecret" autocomplete="off">
<div id="oauthPickBox"></div>
<button type="button" id="connectBtn" onclick="doConnect()">Connect with my app</button>
<div class="msg" id="connectMsg" aria-live="polite"></div>
<details id="tokenPasteDetails"><summary class="hint">Advanced: paste a token instead</summary>
<p class="hint">Only if Connect does not work: generate a token in <a href="https://developers.facebook.com/tools/explorer" target="_blank" rel="noopener">Graph API Explorer</a>, tick all 6 permissions (instagram_basic, instagram_content_publish, instagram_manage_insights, pages_read_engagement, pages_show_list, pages_manage_posts), approve your Page + Instagram account, and paste the token here. If the Facebook tab already showed a token and an Instagram account ID, paste both below.</p>
<label for="token">Access token <span class="hint">(stays hidden)</span></label>
<input type="password" id="token" autocomplete="off" placeholder="Paste your token">
<label for="igUserId">Instagram account ID <span class="hint">(optional — paste it if the Facebook tab showed one)</span></label>
<input type="text" id="igUserId" autocomplete="off" inputmode="numeric" placeholder="e.g. 17840000000000000">
<label for="appId">App ID <span class="hint">(optional — for a token that lasts about 60 days)</span></label>
<input type="text" id="appId" autocomplete="off">
<label for="appSecret">App Secret <span class="hint">(optional — used once, never saved)</span></label>
<input type="password" id="appSecret" autocomplete="off">
<div id="pickBox"></div>
<button type="button" class="ghost" id="setupBtn" onclick="doSetup()">Verify and connect</button>
<div class="msg" id="setupMsg" aria-live="polite"></div></details></div>
</details>
</section>

<section class="card" id="aiCard" aria-labelledby="h-ai"><h2 id="h-ai">2. Connect your AI</h2>
<h3 style="margin:14px 0 4px">On this computer</h3>
<p class="sub">AI tools installed on this PC can post directly. Click Add — the bridge is added to that tool's settings (a backup is saved first, and you can remove it any time). “Copy prompt” copies a ready-made message to paste into that AI.</p>
<div id="aiClients"><p class="hint">Checking which AI tools are installed…</p></div>
<details id="aiNotFound"><summary class="hint">Not installed on this computer</summary>
<div id="aiClientsMissing"></div></details>
<div class="msg" id="aiMsg" aria-live="polite"></div>

<h3 style="margin:22px 0 4px">Web AI</h3>
<p class="sub">Use an AI in your browser — Claude.ai, ChatGPT or Gemini. Turn web access on, paste your personal Server URL into the web AI, then approve it here. After that one approval it stays connected: no need to reconnect Instagram. Posting follows your approval mode in section 3.</p>
<p class="hint"><b>Privacy, plainly:</b> your Instagram token is stored only on this PC (OS credential store where available) and is never sent to a web AI. At one-click Connect time it passes through our server for the few seconds it takes to reach this PC, is never stored there, and is saved only here. Web-AI requests do travel through our relay server, so the relay sees the MCP request content a web AI sends — captions, hashtags, account choice and any media URL or file reference in the request — and the bridge's reply. It does not receive your Instagram token. If that matters for a post, use a local AI or the post form below instead.</p>
<p class="hint"><b>Web AI draft / file fallback:</b> in Draft or Ask mode a web AI's draft appears under Approval mode below for you to approve or deny here, publishing the exact snapshotted media. If the web AI cannot supply the file itself, drop the file into the Post section below and paste its caption there — you publish, the AI only prepares.</p>
<div class="row"><button type="button" id="relayToggle" onclick="toggleRelay()">Enable web access</button>
<span id="relayPill" class="pill off">Off</span><span class="hint" id="relayActivity"></span></div>
<div class="msg" id="relayMsg" aria-live="polite"></div>
<div id="relayOn" style="display:none">
<label for="relayUrl">Your Server URL <span class="hint">(paste this into the web AI — it is personal to you, do not share it publicly)</span></label>
<div class="row"><input type="text" id="relayUrl" readonly value="" style="flex:1;margin:0">
<button type="button" class="ghost" onclick="copyRelayUrl()">Copy</button><span class="msg ok" id="relayCopyMsg"></span></div>
<p class="hint"><b>Please keep this computer on and the bridge running while a web AI posts.</b> If this PC is off or asleep, the web AI cannot reach Instagram. We recommend turning <b>Auto-start at login</b> ON (in Settings below) so the bridge is ready whenever this PC is on.</p>
<div id="relayApprovals"></div>
<div class="step"><h3>Claude.ai <span class="pill">Most reliable</span></h3>
<p>Claude.ai → <b>Settings → Connectors → Add custom connector</b> → paste the Server URL → come back here and click <b>Approve</b>. The free plan includes 1 custom connector, and posting works on it.</p>
<button type="button" class="ghost" onclick="copyAiPrompt('claude-web')">Copy prompt for Claude.ai</button></div>
<div class="step"><h3>ChatGPT</h3>
<p>ChatGPT → <b>Plugins / Connectors → Add custom MCP server</b> → paste the Server URL as the <b>Server URL</b> → choose <b>OAuth</b> → come back here and click <b>Approve</b>. Honest note: posting may require a paid ChatGPT plan, so test a read first — ask it to “list my Instagram posts” — before relying on it to post.</p>
<button type="button" class="ghost" onclick="copyAiPrompt('chatgpt-web')">Copy prompt for ChatGPT</button></div>
<div class="step"><h3>Gemini</h3>
<p>Custom MCP in Gemini on the web is officially limited (US only, 18+, personal accounts, English), so on a normal Gemini account — including in India — the option will most likely <b>not</b> appear. If your Gemini does show a custom MCP / connected-apps option, paste the Server URL there and approve here. If it does not, use Claude.ai free above, or the copy-paste prompt card below — both work today.</p>
<button type="button" class="ghost" onclick="copyAiPrompt('gemini-web')">Copy prompt for Gemini</button></div>
<h3 style="margin:18px 0 4px">Connected web AIs</h3>
<div id="relayClients"><p class="hint">None yet. Add the Server URL to a web AI and approve it here.</p></div>
</div>

<h3 style="margin:22px 0 4px">Local AI / your own agent</h3>
<p class="sub">Run a model on this computer — LM Studio, Open WebUI, Ollama, or an agent you wrote yourself — and give it the same 14 bridge tools. The master power switch and your approval mode in section 3 apply exactly as they do to any other AI. Your local model must support <b>tool calling</b>; very small models may struggle with multi-step posting, so test with a read first: ask it to “list my Instagram posts”.</p>
<div class="step"><h3>LM Studio</h3>
<p>LM Studio <b>0.3.17 or newer</b> speaks MCP natively. Copy this config into <b>~/.lmstudio/mcp.json</b> — if that file already lists other servers, merge the <b>instagram-bridge</b> entry into it instead of replacing the file. Then restart LM Studio (or toggle the server on in its MCP settings) and load a tool-calling model. No port and no secret token are needed: LM Studio launches the bridge itself.</p>
<pre id="lmStudioConfig">Loading…</pre>
<button type="button" class="ghost" onclick="copyTextFrom('lmStudioConfig','lmStudioCopyMsg')">Copy LM Studio config</button> <span class="msg ok" id="lmStudioCopyMsg"></span></div>
<div class="step"><h3>Open WebUI</h3>
<p>Open WebUI <b>0.6.31 or newer</b> connects to MCP servers natively over Streamable HTTP. Three steps:</p>
<p><b>1. Set a secret token.</b> Add the lines below to <b id="localAiEnvPath">the .env file in your settings folder</b> (create the file if it does not exist), replacing the placeholder with your own long random token. Current state: <b id="localAiTokenState">checking…</b> The value is never shown in this dashboard — you paste the same value into Open WebUI yourself. Restart the bridge after editing .env.</p>
<p><b>2. Start the bridge in HTTP mode</b> with the start command below, and keep it running while Open WebUI posts. (It exits after the idle time in .env — the lines below set that to 24 hours.)</p>
<p><b>3. Connect Open WebUI:</b> Settings → Integrations → External Tool Servers → add an MCP (Streamable HTTP) server with the URL below and Bearer authentication using your token. If Open WebUI runs in Docker, use the Docker URL instead — 127.0.0.1 inside a container is the container, not this computer.</p>
<pre id="httpInfo">Loading…</pre>
<button type="button" class="ghost" onclick="copyTextFrom('httpInfo','httpCopyMsg')">Copy HTTP connection info</button> <span class="msg ok" id="httpCopyMsg"></span>
<p class="hint"><b>Keep HTTP mode private.</b> It listens on all network interfaces so Docker and Tailscale can reach it, and the secret token is the gate — live mode refuses to start without one. Never port-forward it or expose it to the public internet; same computer, your LAN firewall, or Tailscale only.</p>
<p>Older Open WebUI, or prefer stdio? The <b>mcpo</b> proxy turns the bridge into an OpenAPI tool server Open WebUI can add (its API key is separate from the token above; stdio itself needs no token):</p>
<pre id="mcpoCommand">Loading…</pre>
<button type="button" class="ghost" onclick="copyTextFrom('mcpoCommand','mcpoCopyMsg')">Copy mcpo command</button> <span class="msg ok" id="mcpoCopyMsg"></span>
<p class="hint">Then add <b>http://127.0.0.1:8000</b> as an OpenAPI tool server in Open WebUI with that API key.</p></div>
<div class="step"><h3>Ollama</h3>
<p>Honest note: <b>Ollama itself is not an MCP host</b> — it runs models, but it cannot connect to MCP servers on its own. Use it through a host that can: <b>Open WebUI</b> with Ollama as its model backend (above), <b>goose</b>, or your own agent code (below). Pick a tool-calling model either way.</p></div>
<div class="step"><h3>Any other MCP client, or your own agent</h3>
<p>Copy this generic stdio config into any MCP client that takes an <b>mcpServers</b> block. The command points at this install of the bridge, so it works as-is on this computer.</p>
<pre id="genericConfig">Loading…</pre>
<button type="button" class="ghost" onclick="copyTextFrom('genericConfig','genericCopyMsg')">Copy generic config</button> <span class="msg ok" id="genericCopyMsg"></span>
<details><summary class="hint">Minimal Python agent (LangChain + Ollama)</summary>
<pre id="pythonExample">Loading…</pre>
<button type="button" class="ghost" onclick="copyTextFrom('pythonExample','pythonCopyMsg')">Copy Python example</button> <span class="msg ok" id="pythonCopyMsg"></span></details>
<details><summary class="hint">Minimal JavaScript MCP client (official SDK)</summary>
<pre id="jsExample">Loading…</pre>
<button type="button" class="ghost" onclick="copyTextFrom('jsExample','jsCopyMsg')">Copy JavaScript example</button> <span class="msg ok" id="jsCopyMsg"></span></details>
<p class="hint">Posting tools take a real file path on this computer (or a public https URL), so tell your agent where the video or image actually is. In ask/draft approval mode it must show you the exact post and wait for your approval, like every other AI.</p></div>

<h3 style="margin:22px 0 4px">Any other AI</h3>
<p class="sub">Using an AI that cannot connect directly (for example DeepSeek in the browser)? Copy this prompt to your AI, then paste its caption into the post form below — your AI prepares, the bridge publishes.</p>
<pre id="aiPrompt">Loading…</pre>
<button type="button" class="ghost" onclick="copyPrompt()">Copy prompt</button> <span class="msg ok" id="promptMsg"></span>
<p class="sub" style="margin-top:16px">Or add the bridge manually to any MCP tool's config:</p>
<pre id="mcpConfig">Loading…</pre>
<button type="button" class="ghost" onclick="copyConfig()">Copy config</button> <span class="msg ok" id="copyMsg"></span>
<p class="hint">Then ask your AI: “list my Instagram posts” — a safe first test. No AI at all? The post form below works on its own.</p>
</section>

<div class="msg" id="updateNotice" style="display:none"></div>
<section class="card" id="approvalCard" aria-labelledby="h-approval"><h2 id="h-approval">3. Approval mode</h2>
<p class="sub">How much your AI must check with you before publishing. You can change this any time — it takes effect on the very next post.</p>
<fieldset><legend>Approval mode</legend>
<label class="radio-card"><input type="radio" name="approvalMode" value="ask" onchange="setApprovalMode('ask')">
<span><b>Ask every time</b><span class="hint">Your AI shows you the exact media, caption, hashtags and account, and publishes only after you approve. Recommended.</span></span></label>
<label class="radio-card"><input type="radio" name="approvalMode" value="auto" onchange="setApprovalMode('auto')">
<span><b>Auto-approve</b><span class="hint">Your AI can publish without asking you first. You will be asked to confirm that you understand and consent. <span id="autoConsentInfo"></span></span></span></label>
<label class="radio-card"><input type="radio" name="approvalMode" value="draft" onchange="setApprovalMode('draft')">
<span><b>Draft first</b><span class="hint">Your AI shows you a clean draft card — media, caption, hashtags, account and time — and publishes only after you approve that exact draft.</span></span></label>
</fieldset>
<p class="hint">This setting controls only the bridge's own approval step. Your AI app (for example Muse) may still show its own allow/permission card before a tool runs — that card belongs to the host app and is not controlled by the bridge, so auto-approve here cannot switch it off. Posting from this dashboard always asks you to confirm, whatever the mode.</p>
<div id="pendingActions"></div><div id="pendingApprovals"></div>
<details id="autoPolicy"><summary>Auto-approve limits — which AIs, daily cap, audit log</summary>
<p class="hint" style="margin-top:10px">Auto-approve applies <b>only to the AIs you tick</b> and only up to the daily cap. Any other AI, or a post after the cap is reached, falls back to asking you first. Every posting decision is written to an audit log on this PC (time, AI, account, decision, media hash — no captions or file paths).</p>
<p class="hint" id="autoPolicyState">Loading…</p>
<div id="autoClients"></div>
<label for="autoDailyCap">Daily auto-approve cap (posts per day)</label>
<input type="number" id="autoDailyCap" min="1" max="100" step="1" value="10" style="max-width:140px">
<div class="row" style="margin-top:10px"><button type="button" class="ghost" onclick="saveApprovalPolicy()">Save auto-approve limits</button>
<span class="msg" id="autoPolicyMsg" aria-live="polite"></span></div>
<h3 style="margin:16px 0 4px">Recent posting audit</h3>
<div id="approvalAudit"><p class="hint">No posting decisions yet.</p></div>
</details>
<div class="msg" id="approvalMsg" aria-live="polite"></div>
</section>

<section class="card" id="postCard" aria-labelledby="h-post"><h2 id="h-post">4. Post</h2>
<p class="sub">Publish or schedule directly from here — no AI needed. You will be asked to confirm before anything is published.</p>
<div class="tabs" role="tablist" aria-label="Post type">
<button type="button" class="tab" role="tab" id="tab-reel" aria-selected="true" aria-controls="panel-reel" onclick="setPostTab('reel')">Reel</button>
<button type="button" class="tab" role="tab" id="tab-story" aria-selected="false" aria-controls="panel-story" onclick="setPostTab('story')">Story</button>
<button type="button" class="tab" role="tab" id="tab-feed" aria-selected="false" aria-controls="panel-feed" onclick="setPostTab('feed')">Feed photo</button>
</div>
<label for="postAccount">Account</label><select id="postAccount" onchange="renderCrossToggle()"></select>
<div id="dropZone" class="dropzone" tabindex="0" role="button" aria-label="Drop a video or image file here">
<b>Drop a video or image here</b><span class="hint"> — or use the file picker below. Handy when a web AI prepared the caption but the file is on this computer.</span>
<div class="msg ok" id="dropMsg" aria-live="polite"></div></div>

<div id="panel-reel" role="tabpanel" aria-labelledby="tab-reel">
<h3 style="margin:10px 0 0">Post a reel</h3>
<label for="videoFile">Video file <span class="hint">(MP4/MOV, under 90 seconds, under 100 MB)</span></label>
<input type="file" id="videoFile" accept="video/mp4,video/quicktime,.mp4,.mov">
<p class="hint" id="ffprobeHint"></p>
<label for="coverFile">Cover image <span class="hint">(optional — if not provided, a frame from the video is used)</span></label>
<input type="file" id="coverFile" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp">
</div>

<div id="panel-story" role="tabpanel" aria-labelledby="tab-story" style="display:none">
<h3 style="margin:10px 0 0">Post a story</h3>
<label for="storyFile">Image or video file <span class="hint">(JPG/PNG/WebP image, or MP4/MOV video, under 100 MB; stories expire after 24 hours)</span></label>
<input type="file" id="storyFile" accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,.jpg,.jpeg,.png,.webp,.mp4,.mov">
<p class="hint">Stories have no caption field on Instagram — put any text on the image or video itself. Note: Meta restricts Story publishing through the API for some Creator accounts (reels/feed may still work); if a story fails for that reason, switch the account to Business in the Instagram app and reconnect, or post the story in the app.</p>
</div>

<div id="panel-feed" role="tabpanel" aria-labelledby="tab-feed" style="display:none">
<h3 style="margin:10px 0 0">Post a feed photo</h3>
<label for="feedFile">Image file <span class="hint">(JPG/PNG/WebP, under 100 MB)</span></label>
<input type="file" id="feedFile" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp">
</div>

<div id="captionBox">
<label for="caption">Caption</label><textarea id="caption" rows="3" placeholder="Write your caption…"></textarea>
<label for="hashtags">Hashtags <span class="hint">(separated by spaces)</span></label>
<input type="text" id="hashtags" placeholder="#science #facts">
</div>

<label style="font-weight:400"><input type="checkbox" id="crossPostFb" disabled> Also post to my Facebook Page</label>
<p class="hint" id="crossPostHint">Optional, off by default.</p>
<label for="publishAt">Schedule for later <span class="hint">(optional — leave empty to publish now)</span></label>
<div class="row"><input type="datetime-local" id="publishAt" style="flex:1;margin:0" onchange="renderPostButton()">
<button type="button" class="ghost" onclick="document.getElementById('publishAt').value='';renderPostButton()">Clear</button></div>
<p class="hint" id="scheduleHint">Reels and feed photos are scheduled with Meta using <b>published_at</b> — Meta publishes them at that time even if this computer is off, and turning the bridge OFF does not cancel them. Stories have no Meta scheduling here: they wait in this bridge's local queue, so this computer must be <b>awake and the bridge running</b> (app open or auto-start on) at the scheduled time — if it is off or asleep, the story publishes late when the bridge next runs.</p>

<div class="row" style="margin-top:14px"><button type="button" class="primary" id="postBtn" onclick="askPost()">Publish reel…</button>
<button type="button" class="ghost" onclick="testRead()">Show my recent posts</button></div>
<div class="msg" id="postMsg" aria-live="polite"></div>
<div id="posts"></div>
<h3 style="margin:20px 0 4px">Scheduled stories</h3>
<div id="scheduledStories"><p class="hint">Loading…</p></div>
</section>

<section class="card" id="transferCard" aria-labelledby="h-transfer"><h2 id="h-transfer">5. Transfer requests</h2>
<p class="sub">If an AI asks to give another AI access to this bridge, the request appears here. Nothing is transferred until you approve it in this app.</p>
<p class="hint" id="transferNone">No transfer request is waiting.</p>
<div id="transferPending" style="display:none">
<p id="transferText"></p>
<label style="font-weight:400"><input type="checkbox" id="transferRevoke"> Also remove bridge access from my other AIs</label>
<p class="hint" id="transferRevokeHint"></p>
<div class="row"><button type="button" onclick="decideTransfer(true)">Approve transfer</button>
<button type="button" class="ghost" onclick="decideTransfer(false)">Deny</button></div>
</div>
<div class="msg" id="transferMsg" aria-live="polite"></div>
<div id="transferResult" style="display:none"><label for="transferPrompt">Paste this into the new AI:</label>
<pre id="transferPrompt"></pre>
<button type="button" class="ghost" onclick="copyTransferPrompt()">Copy prompt</button> <span class="msg ok" id="transferCopyMsg"></span></div>
</section>

<section class="card" id="settingsCard" aria-labelledby="h-settings"><h2 id="h-settings">6. Settings</h2>
<h3 style="margin:10px 0 4px">When the bridge runs</h3>
<p class="sub"><b>Always-on (auto-start):</b> a small helper starts when you log in, so your AI can post at any time and scheduled stories go out on time. The full bridge still turns itself off after a few minutes idle.</p>
<p class="sub"><b>Desktop-icon manual mode (auto-start off):</b> nothing runs at login. Open the bridge from its desktop icon when you want to post, and close it when you are done. Web AIs and scheduled stories can only work while it is open.</p>
<div class="row"><span><b>Auto-start at login:</b></span>
<button type="button" class="ghost" id="startupBtn" onclick="toggleStartup()">…</button>
<span class="hint" id="startupHint">On = a small helper starts at login, so your AI can post at any time.</span></div>
<p class="hint" id="settingsFolder"></p>
<p class="hint" id="versionInfo"></p>
<p class="hint"><b>Download only from official sources</b> — our GitHub Release or TubeMarket listing, never a file-sharing link, DM, ad, or re-upload site. Before running a new copy, verify its SHA-256 checksum against <b>SHA256SUMS</b> and its GPG signature (<b>&lt;file&gt;.asc</b>, key fingerprint ECF44331323480946DE8CA701DD0739257C2E032). You can also paste the SHA-256 hash into VirusTotal search to see the scan report for exactly that file. A modified copy cannot be fully prevented for an unsigned app; the checksum + signature are your proof the file is genuine.</p>

<details><summary>Help — first launch, updates and safety</summary>
<p class="sub" style="margin-top:12px">The program file is not yet code-signed, so your computer may warn you the first time you open a new copy. That warning is expected — follow these steps exactly:</p>
<div class="step"><h3>Windows</h3><p>If SmartScreen says “Windows protected your PC”, first check that the file name matches the download and verify the SHA-256 checksum from the release page (PowerShell: <b>Get-FileHash</b>). Only if the checksum matches, click <b>More info → Run anyway</b>. <b>Never import a certificate</b> into your PC to silence this warning — we will never ask you to, and the checksum is the check that matters.</p></div>
<div class="step"><h3>Mac</h3><p>If Gatekeeper says the file “cannot be opened because the developer cannot be verified”, first verify the SHA-256 checksum from the release page (Terminal: <b>shasum -a 256</b>). Only if it matches, <b>right-click (or Control-click) the file → Open → Open</b>, or use <b>System Settings → Privacy &amp; Security → Open Anyway</b>. <b>Never import a certificate</b> or disable Gatekeeper — we will never ask you to.</p></div>
<p class="hint"><b>Updating:</b> download the new program file and put it anywhere — your Instagram connection, Web AI access and settings are kept in a per-user settings folder on this computer, not next to the program file, so you will not need to reconnect. If you move the program file, turn Auto-start off and on once (or re-add it in Connect your AI) so those entries point at the new location.</p>
<p class="hint"><b>Video length check:</b> <span id="ffprobeHelp">checking…</span></p></details>

<hr class="sep">
<h3 style="margin:0 0 4px">Uninstall</h3>
<p class="sub">Remove the bridge cleanly — from your AI tools, auto-start, and this PC's settings. Nothing is deleted until you confirm in two steps.</p>
<label style="font-weight:400"><input type="checkbox" id="keepSettings"> Keep my settings <span class="hint">(token and config stay, so reinstalling reconnects instantly)</span></label>
<p class="hint">Unchecked (the default) deletes everything, including your Instagram token and settings.</p>
<button type="button" class="danger" onclick="uninstall()">Start uninstall</button>
</section>
</main>
<dialog id="confirmDlg" aria-labelledby="confirmTitle"><h3 id="confirmTitle">Publish this post?</h3><p id="confirmText"></p>
<div class="row"><button type="button" class="ghost" onclick="document.getElementById('confirmDlg').close()">Cancel</button>
<button type="button" class="primary" id="confirmYes" onclick="doPost()">Yes, publish</button></div></dialog>
<script>
const T=new URLSearchParams(location.search).get('t')||'';
let state=null, pickIndex=null, allowUpgradeFailure=false, postTab='reel';
// External links: ask the sidecar to open them in the system browser.
// The Tauri webview drops some target="_blank" clicks silently, so
// never rely on webview new-window handling. In a plain browser tab
// this still works (the sidecar opens the OS default browser).
document.addEventListener('click',function(e){const a=e.target.closest&&e.target.closest('a[target="_blank"]');if(!a||!a.href)return;e.preventDefault();api('/api/open-external',{url:a.href}).catch(function(){});});
async function api(path,body){const ctl=new AbortController();const timer=setTimeout(()=>ctl.abort(),20000);
let r;try{r=await fetch(path,{method:body===undefined?'GET':'POST',signal:ctl.signal,
headers:{'Content-Type':'application/json','X-Gui-Token':T},body:body===undefined?undefined:JSON.stringify(body)});}finally{clearTimeout(timer);}
const j=await r.json().catch(()=>({ok:false,error:'Bad response'}));return{status:r.status,j};}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function load(){let j;try{({j}=await api('/api/status'));}catch(e){
document.getElementById('statusPill').textContent='Could not load — retrying…';
document.getElementById('accounts').innerHTML='<p class="hint err">The bridge did not answer. Retrying automatically — if this stays, quit the app from the tray and reopen it.</p>';
setTimeout(load,3000);return;}
if(!j||!j.ok){document.getElementById('statusPill').textContent='Could not load — retrying…';
document.getElementById('accounts').innerHTML='<p class="hint err">'+esc((j&&j.error)||'The bridge did not answer.')+' Retrying automatically.</p>';
setTimeout(load,3000);return;}
state=j;
document.getElementById('mcpConfig').textContent=j.mcpConfig||'';
const la=j.localAi||{};const lh=la.http||{};
document.getElementById('lmStudioConfig').textContent=la.lmStudioConfig||'';
document.getElementById('genericConfig').textContent=la.genericConfig||'';
document.getElementById('mcpoCommand').textContent=la.mcpoCommand||'';
document.getElementById('pythonExample').textContent=la.pythonExample||'';
document.getElementById('jsExample').textContent=la.jsExample||'';
document.getElementById('localAiEnvPath').textContent=lh.envPath||'the .env file in your settings folder';
document.getElementById('localAiTokenState').textContent=lh.secretTokenMasked||'unknown';
document.getElementById('httpInfo').textContent=
'URL (Open WebUI on this computer): '+(lh.url||'')+'\\n'+
'URL (Open WebUI in Docker): '+(lh.dockerUrl||'')+'\\n'+
'Authentication: '+(lh.authHeader||'')+'\\n'+
'Secret token: '+(lh.secretTokenMasked||'')+'\\n\\n'+
'Start HTTP mode:\\n'+(lh.startCommand||'')+'\\n\\n'+
'Add to '+(lh.envPath||'.env')+':\\n'+(lh.envLines||'');
document.getElementById('aiPrompt').textContent=j.aiPrompt||'';
loadAiClients();
loadRelay();
if(j.oauthRedirectUri)document.getElementById('redirectUri').value=j.oauthRedirectUri;
const acc=j.accounts||[];
document.getElementById('accounts').innerHTML=acc.length?acc.map(a=>
'<div class="account-row"><label><input type="radio" name="defaultAccount" value="'+esc(a.id)+'"'+(a.is_default?' checked':'')+
' onchange="setDefaultAccount(this.value)"> <span><b>@'+esc(a.username)+'</b>'+(a.is_default?' <span class="pill">default</span>':'')+' <span class="hint">via '+(a.connection_route==='unified'?'Connect Instagram':a.connection_route==='instagram'?'Instagram Login':'Facebook'+(a.facebook_page?' · Page: '+esc(a.facebook_page):''))+'</span>'+
(a.token_expires_in_days===null?'':a.token_expires_soon?' <span class="pill warn">'+(a.token_expires_in_days<0?'Instagram connection expired — posting will fail until you reconnect':'Instagram connection expires in '+a.token_expires_in_days+' day(s) — reconnect now so posting does not stop')+'</span>':' <span class="hint">token valid for ~'+a.token_expires_in_days+' more days</span>')+
'</span></label>'+(a.token_expires_soon?'<button type="button" onclick="reconnectIg()">Reconnect Instagram</button>':'')+'</div>').join('')
:'<p class="hint">No Instagram account is connected yet. Click Connect Instagram below.</p>';
document.getElementById('postAccount').innerHTML=acc.map(a=>'<option value="'+esc(a.id)+'">@'+esc(a.username)+' ('+(a.connection_route==='facebook'?'Facebook':'Instagram')+')'+(a.is_default?' (default)':'')+'</option>').join('');
const defAcc=acc.find(a=>a.is_default)||acc[0];if(defAcc)document.getElementById('postAccount').value=defAcc.id;renderCrossToggle();
renderPower(j);
renderApproval(j);
loadTransfer();
loadScheduledStories();
document.getElementById('startupBtn').textContent=j.startupMode==='auto_start'?'ON — turn off':'OFF — turn on';
if(j.autostart)document.getElementById('startupHint').textContent=j.autostart.summary;
if(j.settingsFolder)document.getElementById('settingsFolder').textContent='Settings folder (kept across updates): '+j.settingsFolder;
document.getElementById('versionInfo').textContent='Version '+j.version+(j.dryRun?' · dry-run mode (nothing will really post)':' · live mode');
const ff=j.ffprobe?'ffprobe is installed, so video duration is checked locally before posting.':'ffprobe is not installed, so video duration cannot be checked locally. Posting still works — keep reels under 90 seconds, or install ffmpeg to enable the check.';
document.getElementById('ffprobeHint').textContent=j.ffprobe?'':ff;
document.getElementById('ffprobeHelp').textContent=ff;}
function doneStep(n){document.getElementById('step'+n).classList.add('done');}
let oneClickTimer=null;
function oneClickReset(){clearInterval(oneClickTimer);document.getElementById('pickupBox').style.display='none';
document.getElementById('oneClickBtn').disabled=false;const igB=document.getElementById('igLoginBtn');if(igB)igB.disabled=false;
document.getElementById('oneClickCancel').style.display='none';}
async function doOneClick(route){const msg=document.getElementById('oneClickMsg');const btn=document.getElementById('oneClickBtn');
const igBtn=document.getElementById('igLoginBtn');const where=route==='facebook'?'Facebook':route==='instagram'?'Instagram':'Meta (sign in with Instagram or Facebook)';
btn.disabled=true;if(igBtn)igBtn.disabled=true;msg.className='msg';msg.textContent='Starting… opening '+where+' in your browser.';
const{j}=await api('/api/connect/start',{route:route||'unified'});
if(!j.ok){oneClickReset();msg.className='msg err';msg.textContent='Could not start: '+(j.error||'unknown error');return;}
document.getElementById('oneClickCancel').style.display='';document.getElementById('pickupBox').style.display='';
msg.innerHTML='Waiting for your approval on '+where+'… approve in your browser. '+
'The first load can take up to a minute — please keep this dashboard open. '+
'No browser tab? <button type="button" class="ghost" onclick="openApproval()">Open the approval page</button> '+
'<button type="button" class="ghost" onclick="copyApproval()">Copy approval link</button>';
window.__approvalUrl=j.authUrl;
clearInterval(oneClickTimer);
oneClickTimer=setInterval(async()=>{const s=await api('/api/connect/status');
if(s.j.state==='waiting'||s.j.state==='starting')return;
oneClickReset();
if(s.j.state==='done'){msg.className='msg ok';
msg.textContent='@'+s.j.result.username+' connected'+(s.j.result.reconnected?' (token updated)':'')+'! Now connect your AI, or post below.';load();}
else if(s.j.state==='cancelled'){msg.className='msg';msg.innerHTML=cancelledMsg();}
else{msg.className='msg err';msg.innerHTML=esc(s.j.error||'Connection failed')+
' Already have a token from the Facebook tab? <button type="button" class="ghost" onclick="showTokenPaste()">Paste a token instead</button>';}},2000);}
function showTokenPaste(){const d=document.getElementById('setupCard');if(d)d.open=true;
const t=document.getElementById('tokenPasteDetails');if(t)t.open=true;
const el=document.getElementById('token');if(el){el.scrollIntoView({behavior:'smooth',block:'center'});el.focus();}}
function cancelledMsg(){return 'Cancelled — nothing was saved. You can close the Facebook tab. '+
'Already have a token from the Facebook tab? <button type="button" class="ghost" onclick="showTokenPaste()">Paste a token instead</button>';}
async function openApproval(){const{j}=await api('/api/connect/open',{});if(!j.ok)alert(j.error||'Could not open the approval page.');}
function copyApproval(){if(window.__approvalUrl)navigator.clipboard.writeText(window.__approvalUrl);}
async function submitPickup(){const code=document.getElementById('pickupCode').value.trim();
const m=document.getElementById('pickupMsg');if(!code){m.className='msg err';m.textContent='Type the code shown on the approval page.';return;}
const{j}=await api('/api/connect/code',{code});
if(j.ok){m.className='msg';m.textContent='Code sent — finishing the connection…';}
else{m.className='msg err';m.textContent=j.error||'That code could not be used.';}}
async function cancelOneClick(){await api('/api/connect/cancel',{});oneClickReset();
const msg=document.getElementById('oneClickMsg');msg.className='msg';msg.innerHTML=cancelledMsg();}
async function toggleStartup(){const mode=state.startupMode==='auto_start'?'on_demand':'auto_start';
if(!confirm(mode==='auto_start'?'Turn on auto-start (always-on)? A small helper will run at login, and if Web AI access is on, the web relay will start at login too. Scheduled stories will publish on time while this PC is on.':'Turn off auto-start (desktop-icon manual mode)? Nothing will run at login — no wake helper and no web relay. You open the bridge yourself when you want to post, and scheduled stories only publish while it is open.'))return;
const{j}=await api('/api/startup',{mode,confirm:true});if(!j.ok)alert(j.error||'Failed');load();}
async function doSetup(){const msg=document.getElementById('setupMsg');const btn=document.getElementById('setupBtn');
btn.disabled=true;msg.className='msg';msg.textContent='Checking with Meta (read-only)…';
const body={token:document.getElementById('token').value,igUserId:document.getElementById('igUserId').value,
appId:document.getElementById('appId').value,
appSecret:document.getElementById('appSecret').value,allowUpgradeFailure};
if(pickIndex!==null)body.pickIndex=pickIndex;
const{j}=await api('/api/setup',body);btn.disabled=false;
if(j.ok){msg.className='msg ok';msg.textContent='@'+j.username+' connected'+(j.reconnected?' (token updated)':'')+'! Now connect your AI, or post below.';
document.getElementById('token').value='';document.getElementById('igUserId').value='';document.getElementById('appSecret').value='';pickIndex=null;allowUpgradeFailure=false;load();return;}
if(j.needsChoice){msg.className='msg';msg.textContent='More than one account was found — which one should be used?';
document.getElementById('pickBox').innerHTML=j.choices.map((c,i)=>'<label style="font-weight:400"><input type="radio" name="pick" value="'+i+'"> @'+esc(c.username)+' (Page: '+esc(c.pageName)+')</label>').join('');
document.querySelectorAll('input[name=pick]').forEach(r=>r.onchange=()=>{pickIndex=Number(r.value);doSetup();});return;}
if(j.upgradeFailed){msg.className='msg err';msg.textContent=j.error;
if(confirm('The token could not be upgraded. Use the original (short-lived) token instead?')){allowUpgradeFailure=true;doSetup();}return;}
msg.className='msg err';msg.textContent=(j.error||'Setup failed')+' Nothing was saved.';}
function copyRedirect(){const el=document.getElementById('redirectUri');el.select();
navigator.clipboard.writeText(el.value).then(()=>{el.blur();});}
let oauthTimer=null;
async function doConnect(){const msg=document.getElementById('connectMsg');const btn=document.getElementById('connectBtn');
const appId=document.getElementById('oauthAppId').value.trim();
const appSecret=document.getElementById('oauthAppSecret').value.trim();
if(!appId||!appSecret){msg.className='msg err';msg.textContent='Please enter your App ID and App Secret first (App settings → Basic).';return;}
btn.disabled=true;msg.className='msg';msg.textContent='Opening Facebook… approve your Page and Instagram account in the new tab.';
const{j}=await api('/api/setup/oauth/start',{appId,appSecret});
if(!j.ok){btn.disabled=false;msg.className='msg err';msg.textContent=j.error||'Could not start';return;}
window.open(j.authUrl,'_blank');
msg.textContent='Waiting for your approval on Facebook… (If Facebook shows a redirect error, check that Valid OAuth Redirect URIs contains exactly: '+j.redirectUri+')';
clearInterval(oauthTimer);
oauthTimer=setInterval(async()=>{const s=await api('/api/setup/oauth/status');
if(s.j.state!=='done')return;clearInterval(oauthTimer);btn.disabled=false;
if(s.j.error){msg.className='msg err';msg.textContent=s.j.error;return;}
const r=s.j.result;
if(r&&r.ok){msg.className='msg ok';msg.textContent='@'+r.username+' connected'+(r.reconnected?' (token updated)':'')+'! Now connect your AI, or post below.';
document.getElementById('oauthAppSecret').value='';doneStep(3);load();return;}
if(r&&r.needsChoice){msg.className='msg';msg.textContent='More than one account was found — which one should be used?';
document.getElementById('oauthPickBox').innerHTML=r.choices.map((c,i)=>'<label style="font-weight:400"><input type="radio" name="oauthPick" value="'+i+'"> @'+esc(c.username)+' (Page: '+esc(c.pageName)+')</label>').join('');
document.querySelectorAll('input[name=oauthPick]').forEach(el=>el.onchange=async()=>{
const p=await api('/api/setup/oauth/pick',{pickIndex:Number(el.value)});
if(p.j.ok){msg.className='msg ok';msg.textContent='@'+p.j.username+' connected! Now connect your AI, or post below.';
document.getElementById('oauthAppSecret').value='';doneStep(3);load();}
else{msg.className='msg err';msg.textContent=p.j.error||'Setup failed';}});return;}
msg.className='msg err';msg.textContent=((r&&r.error)||'Setup failed')+' Nothing was saved.';},2000);}
function copyConfig(){navigator.clipboard.writeText(document.getElementById('mcpConfig').textContent)
.then(()=>document.getElementById('copyMsg').textContent='Copied ✓');}
function copyTextFrom(id,msgId){navigator.clipboard.writeText(document.getElementById(id).textContent)
.then(()=>document.getElementById(msgId).textContent='Copied ✓');}
function copyPrompt(){navigator.clipboard.writeText(document.getElementById('aiPrompt').textContent)
.then(()=>document.getElementById('promptMsg').textContent='Copied ✓');}
async function copyAiPrompt(target){const msg=document.getElementById('aiMsg');
const{j}=await api('/api/ai-prompt?target='+encodeURIComponent(target));
if(!j.ok){msg.className='msg err';msg.textContent=j.error||'Could not build the prompt.';return;}
await navigator.clipboard.writeText(j.prompt||'');
msg.className='msg ok';msg.textContent='Prompt copied — paste it into that AI.';}
async function loadAiClients(){const{j}=await api('/api/ai-clients');
const row=c=>'<div class="post"><div class="row"><b style="flex:1">'+esc(c.name)+'</b>'+
(c.connected?'<span class="pill">Connected</span>':'<span class="pill off">Not connected</span>')+
'<button type="button" class="ghost" onclick="copyAiPrompt(\\''+c.id+'\\')">Copy prompt</button>'+
(c.connected
?'<button type="button" class="ghost" onclick="aiAction(\\'remove\\',\\''+c.id+'\\')">Remove</button>'
:'<button type="button" onclick="aiAction(\\'add\\',\\''+c.id+'\\')"'+(c.configError?' disabled':'')+'>Add</button>')+
'</div><p class="hint" style="margin:6px 0 0">'+esc(c.configError||c.hint)+'</p></div>';
const found=(j.clients||[]).filter(c=>c.detected), missing=(j.clients||[]).filter(c=>!c.detected);
document.getElementById('aiClients').innerHTML=found.length?found.map(row).join('')
:'<p class="hint">No supported AI tool was found on this computer yet. Install one below, or use “Any other AI”.</p>';
document.getElementById('aiClientsMissing').innerHTML=missing.map(c=>'<div class="post"><div class="row"><b style="flex:1">'+esc(c.name)+'</b>'+
'<button type="button" class="ghost" onclick="copyAiPrompt(\\''+c.id+'\\')">Copy prompt</button>'+
'<a href="'+esc(c.downloadUrl)+'" target="_blank" rel="noopener">Download</a></div></div>').join('');
document.getElementById('aiNotFound').style.display=missing.length?'':'none';}
async function aiAction(action,id){const msg=document.getElementById('aiMsg');
msg.className='msg';msg.textContent=action==='add'?'Connecting…':'Removing…';
const{j}=await api('/api/ai-clients/'+action,{id});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=(j.message||j.error||'Something went wrong')+
(j.backups&&j.backups.length?' (Backup saved: '+j.backups.join(', ')+')':'');
loadAiClients();}
function setPostTab(tab){postTab=tab;
['reel','story','feed'].forEach(t=>{
document.getElementById('tab-'+t).setAttribute('aria-selected',t===tab?'true':'false');
document.getElementById('panel-'+t).style.display=t===tab?'':'none';});
document.getElementById('captionBox').style.display=tab==='story'?'none':'';
renderPostButton();}
function postFileInput(){return document.getElementById(postTab==='reel'?'videoFile':postTab==='story'?'storyFile':'feedFile');}
function renderPostButton(){const when=document.getElementById('publishAt').value;
const label=postTab==='reel'?'reel':postTab==='story'?'story':'feed photo';
document.getElementById('postBtn').textContent=(when?'Schedule ':'Publish ')+label+'…';}
async function testRead(){const box=document.getElementById('posts');box.innerHTML='<p class="hint">Loading…</p>';
const{j}=await api('/api/test-read',{account:document.getElementById('postAccount').value||undefined});
if(!j.ok){box.innerHTML='<p class="err">'+esc(j.error)+'</p>';return;}
const posts=j.data||j.posts||[];
box.innerHTML=posts.length?posts.map(p=>'<div class="post"><b>'+esc(p.media_type||'POST')+'</b> '+esc((p.caption||'').slice(0,90))+
(p.permalink?' <a href="'+esc(p.permalink)+'" target="_blank" rel="noopener">open</a>':'')+'</div>').join('')
:'<p class="ok">Your connection works (no posts to show yet).</p>';}
function renderCrossToggle(){const cb=document.getElementById('crossPostFb');const hint=document.getElementById('crossPostHint');if(!cb||!hint)return;
const acc=((state&&state.accounts)||[]).find(a=>a.id===document.getElementById('postAccount').value);
if(acc&&acc.connection_route==='facebook'){cb.disabled=false;
hint.textContent='Optional, off by default. This account is Facebook-connected'+(acc.facebook_page?' (Page: '+acc.facebook_page+')':'')+', so cross-posting can work. Needs the pages_manage_posts permission — if Facebook refuses, the Instagram post still goes out and the result explains why.';}
else{cb.disabled=true;cb.checked=false;
hint.textContent='Disabled: the selected account did not connect with Facebook, so it cannot post to a Facebook Page. To cross-post, also use “Connect with Facebook (optional)” above and select that Facebook-connected account here.';}}
function askPost(){const f=postFileInput().files[0];
if(!f){alert('Please choose a file first.');return;}
const acc=document.getElementById('postAccount');
const when=document.getElementById('publishAt').value;
const label=postTab==='reel'?'Reel':postTab==='story'?'Story':'Feed photo';
document.getElementById('confirmTitle').textContent=when?('Schedule this '+label.toLowerCase()+'?'):('Publish this '+label.toLowerCase()+'?');
document.getElementById('confirmYes').textContent=when?'Yes, schedule':'Yes, publish';
document.getElementById('confirmText').textContent=label+': '+f.name+' → @'+(acc.options[acc.selectedIndex]?.text||'')+
(when?' · Scheduled for '+new Date(when).toLocaleString():'')+
(postTab==='story'?'':' · Caption: '+(document.getElementById('caption').value||'(empty)'))+
(document.getElementById('crossPostFb').checked?' · Also post to Facebook Page: YES':' · Also post to Facebook Page: no');
document.getElementById('confirmDlg').showModal();}
async function upload(file){const r=await fetch('/api/upload?name='+encodeURIComponent(file.name),
{method:'POST',headers:{'X-Gui-Token':T},body:file});const j=await r.json();
if(!j.ok)throw new Error(j.error||'Upload failed');return j.uploadId;}
async function doPost(){document.getElementById('confirmDlg').close();
const msg=document.getElementById('postMsg');const when=document.getElementById('publishAt').value;
msg.className='msg';msg.textContent=when?'Uploading and scheduling…':'Uploading and publishing… this may take a moment.';
try{const file=postFileInput().files[0];
const uploadId=await upload(file);
const cover=postTab==='reel'?document.getElementById('coverFile').files[0]:null;
const coverUploadId=cover?await upload(cover):undefined;
const endpoint=postTab==='reel'?'/api/post-reel':postTab==='story'?'/api/post-story':'/api/post-feed';
const{j}=await api(endpoint,{confirm:true,uploadId,coverUploadId,
caption:document.getElementById('caption').value,hashtags:document.getElementById('hashtags').value,
account:document.getElementById('postAccount').value||undefined,
cross_post_facebook:document.getElementById('crossPostFb').checked,
publish_at:when?new Date(when).toISOString():undefined,
media_kind:postTab==='story'?(/\.(mp4|mov)$/i.test(file.name)?'video':'image'):undefined});
msg.className='msg '+(j.ok?'ok':'err');
const warns=[j.cover_warning,j.caption_ignored_warning,j.facebook_cross_post_warning,...(j.warnings||[])].filter(Boolean);
const fbNote=j.facebook_cross_post?(j.facebook_cross_post.ok?' Also posted to Facebook Page'+(j.facebook_cross_post.facebook_page?' ('+j.facebook_cross_post.facebook_page+')':'')+'.':' Facebook cross-post did not go out.') :'';
if(j.ok&&j.mechanism==='local_queue')msg.textContent='Story scheduled for '+new Date(j.publish_at).toLocaleString()+'. '+j.note+(warns.length?' Note: '+warns.join(' '):'');
else if(j.ok&&j.scheduled)msg.textContent='Scheduled for '+new Date(j.publish_at).toLocaleString()+'. '+j.note+(warns.length?' Note: '+warns.join(' '):'');
else if(j.ok)msg.textContent='Published! Check it in the Instagram app.'+fbNote+(warns.length?' Note: '+warns.join(' '):'');
else msg.textContent=(j.error||'Publishing failed')+((j.details&&j.details.errors&&j.details.errors.length)?' '+j.details.errors.join(' '):'');
loadScheduledStories();
}catch(e){msg.className='msg err';msg.textContent=e.message;}}
async function loadScheduledStories(){try{const{j}=await api('/api/scheduled-stories');if(!j.ok)return;
const box=document.getElementById('scheduledStories');
const list=j.stories||[];
if(!list.length){box.innerHTML='<p class="hint">No scheduled stories. Schedule one above and it will appear here.</p>';return;}
const now=Date.now();
box.innerHTML=list.map(s=>{
const due=new Date(s.publish_at);
let pill='';
if(s.status==='pending')pill=due.getTime()<=now?'<span class="pill warn">Pending — overdue, will publish when the bridge is on</span>':'<span class="pill warn">Pending</span>';
else if(s.status==='publishing')pill='<span class="pill warn">Publishing…</span>';
else if(s.status==='published')pill='<span class="pill">Published'+(s.dry_run?' (dry-run)':'')+'</span>';
else if(s.status==='failed')pill='<span class="pill warn">Failed</span>';
else pill='<span class="pill off">Cancelled</span>';
return '<div class="post"><div class="row"><span style="flex:1"><b>Story</b> ('+esc(s.media_kind)+')'+
(s.account_username?' → @'+esc(s.account_username):'')+' · '+esc(due.toLocaleString())+'</span>'+pill+
(s.status==='pending'?'<button type="button" class="ghost" onclick="cancelScheduledStory(\\''+s.id+'\\')">Cancel</button>':'')+
'</div>'+(s.status==='failed'&&s.last_error?'<p class="hint err" style="margin:6px 0 0">'+esc(s.last_error)+'</p>':'')+'</div>';}).join('')+
'<p class="hint">'+esc(j.summary.note)+'</p>';}catch(e){}}
async function cancelScheduledStory(id){if(!confirm('Cancel this scheduled story? It will not be published.'))return;
const{j}=await api('/api/scheduled-stories/cancel',{id});
if(!j.ok)alert(j.error||'Could not cancel');
loadScheduledStories();}
async function uninstall(){const keep=document.getElementById('keepSettings').checked;
const{j}=await api('/api/uninstall-request',{keepSettings:keep});
if(j.ok)location.href=j.url;else alert(j.error||'Failed');}
let powerState=null;
function renderPower(j){powerState=j;
const btn=document.getElementById('powerToggle');if(!btn)return;
btn.setAttribute('aria-checked',j.bridge_enabled?'true':'false');
document.getElementById('powerText').textContent=j.bridge_enabled?'ON':'OFF';
const pill=document.getElementById('statusPill');
pill.className='pill '+(j.bridge_enabled?'':'off');
pill.textContent=j.bridge_enabled?'Bridge ON':'Bridge OFF';
document.getElementById('powerHint').textContent=j.bridge_enabled?'Your AI can post and read':'No AI can post or read';}
async function loadPower(){try{const{j}=await api('/api/power');if(j.ok)renderPower(j);}catch(e){}}
async function togglePower(){const turningOn=!(powerState&&powerState.bridge_enabled);
if(!turningOn&&!confirm('Turn the bridge OFF? No AI will be able to post or read through it until you turn it back on. Posts already scheduled with Meta are NOT cancelled; scheduled stories pause and publish late after you turn it back on.'))return;
const{j}=await api('/api/power',{enabled:turningOn});
if(!j.ok){alert(j.error||'Failed');return;}
renderPower(j);load();loadRelay();}
async function setDefaultAccount(id){const msg=document.getElementById('defaultMsg');
const acc=(state.accounts||[]).find(a=>a.id===id);
if(!acc)return;
if(acc.is_default)return;
if(!confirm('Make @'+acc.username+' the default account? Every post without an account choice will go there.')){load();return;}
const{j}=await api('/api/accounts/default',{account:id,confirm:true});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=j.ok?('Default account is now @'+(j.requested_username||acc.username)+'.'):('Could not switch: '+(j.error||'unknown error'));
load();}
let approvalState=null;
function renderApproval(j){approvalState=j;
const mode=j.approval_mode||j.mode||'ask';
document.querySelectorAll('input[name=approvalMode]').forEach(r=>{r.checked=r.value===mode;});
const info=document.getElementById('autoConsentInfo');
if(info)info.textContent=(mode==='auto'&&j.approval_auto_consent_at)
?'You consented on '+new Date(j.approval_auto_consent_at).toLocaleString()+'.':'';}
function renderAutoPolicy(j){
const state=document.getElementById('autoPolicyState');if(!state)return;
const clients=j.auto_approve_clients;
state.textContent=(clients===null||clients===undefined)
?'Currently: every AI may auto-approve (limits were never saved). Tick the AIs you trust and save to make this explicit. Used today: '+(j.auto_used_today||0)+'/'+(j.auto_daily_cap||10)+'.'
:'Currently: '+(clients.length?clients.join(', '):'no AI')+' may auto-approve. Used today: '+(j.auto_used_today||0)+'/'+(j.auto_daily_cap||10)+'.';
const cap=document.getElementById('autoDailyCap');if(cap&&j.auto_daily_cap)cap.value=j.auto_daily_cap;
const box=document.getElementById('autoClients');
const options=(state&&state.autoClientOptions)||[];
if(box&&options.length&&!box.dataset.built){box.dataset.built='1';
box.innerHTML=options.map(c=>'<label style="font-weight:400;display:inline-block;margin:4px 14px 4px 0"><input type="checkbox" class="autoClient" value="'+esc(c)+'"> '+esc(c)+'</label>').join('');}
if(box&&Array.isArray(clients)){box.querySelectorAll('.autoClient').forEach(cb=>{cb.checked=clients.includes(cb.value);});}}
async function saveApprovalPolicy(){
const msg=document.getElementById('autoPolicyMsg');
const clients=[...document.querySelectorAll('.autoClient:checked')].map(cb=>cb.value);
const cap=Number(document.getElementById('autoDailyCap').value);
let consent=false;
if(approvalState&&(approvalState.approval_mode==='auto')){
consent=confirm('Auto-approve is ON. The ticked AIs will be able to publish without asking, up to '+cap+' posts per day. Other AIs will ask first. Do you understand and consent?');
if(!consent)return;}
const{j}=await api('/api/approval-policy',{clients:clients,daily_cap:cap,consent:consent});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=j.ok?'Auto-approve limits saved. They apply from the very next post.':(j.error||'Could not save the limits.');
if(j.ok)renderApproval(j);}
function renderPendingActions(list){
const box=document.getElementById('pendingActions');if(!box)return;
if(!list||!list.length){box.innerHTML='';return;}
box.innerHTML='<h3 style="margin:16px 0 4px">Requests waiting for your approval</h3>'+
list.map(a=>'<div class="post"><p><b>'+esc(a.label)+'</b></p>'+
'<p class="hint">Requested by '+esc(a.client)+' · expires '+esc(new Date(a.expires_at).toLocaleTimeString())+'</p>'+
'<div class="row"><button type="button" onclick="decidePendingAction(\\''+esc(a.action_id)+'\\',true)">Approve</button>'+
'<button type="button" class="ghost" onclick="decidePendingAction(\\''+esc(a.action_id)+'\\',false)">Deny</button></div></div>').join('');}
async function decidePendingAction(id,approve){
const msg=document.getElementById('approvalMsg');
const{j}=await api('/api/action/decide',{action_id:id,approve:approve});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=j.ok?(approve?'Approved and done.':'Request denied. Nothing changed.'):(j.error||'Something went wrong.');
loadApproval();load();}
function renderPendingApprovals(list){
const box=document.getElementById('pendingApprovals');if(!box)return;
if(!list||!list.length){box.innerHTML='';return;}
box.innerHTML='<h3 style="margin:16px 0 4px">Drafts waiting for your approval</h3>'+
list.map(a=>'<div class="post"><pre>'+esc(a.draft_card)+'</pre>'+
'<p class="hint">From '+esc(a.client)+' · expires '+esc(new Date(a.expires_at).toLocaleTimeString())+
(a.media_sha256?' · media SHA-256 '+esc(a.media_sha256.slice(0,16))+'… (exact bytes snapshotted)':'')+'</p>'+
'<div class="row"><button type="button" onclick="decidePendingApproval(\\''+esc(a.approval_id)+'\\',true)">Approve &amp; publish</button>'+
'<button type="button" class="ghost" onclick="decidePendingApproval(\\''+esc(a.approval_id)+'\\',false)">Deny</button></div></div>').join('');}
async function decidePendingApproval(id,approve){
if(approve&&!confirm('Publish this exact draft now?'))return;
const msg=document.getElementById('approvalMsg');
const{j}=await api(approve?'/api/approval/approve':'/api/approval/deny',{approval_id:id});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=j.ok?(approve?'Published. Check the post in the Instagram app.':'Draft denied. Nothing was published.'):(j.error||'Something went wrong.');
loadApproval();load();}
function renderApprovalAudit(list){
const box=document.getElementById('approvalAudit');if(!box)return;
if(!list||!list.length){box.innerHTML='<p class="hint">No posting decisions yet.</p>';return;}
box.innerHTML=list.slice(0,10).map(e=>'<p class="hint" style="margin:4px 0">'+
esc(new Date(e.time).toLocaleString())+' · '+esc(e.client)+' · '+esc(e.kind)+
(e.account_username?' · @'+esc(e.account_username):'')+' · <b>'+esc(e.decision)+'</b></p>').join('');}
async function checkUpdate(){try{const{j}=await api('/api/update-check');const el=document.getElementById('updateNotice');
if(el&&j.update_available&&j.url){el.style.display='';el.className='msg ok';
el.innerHTML='A newer version (v'+esc(j.latest)+') is available. <a href="'+esc(j.url)+'" target="_blank" rel="noopener">Download it from the official GitHub Release</a> and install it over this version — your accounts and settings stay. Verify the SHA-256 checksum first.';}}catch(e){}}
async function loadApproval(){try{const{j}=await api('/api/approval-mode');if(j.ok){renderApproval(j);renderAutoPolicy(j);}
const p=await api('/api/approval/pending');if(p.j.ok){renderPendingActions(p.j.actions);renderPendingApprovals(p.j.pending);renderApprovalAudit(p.j.audit);}}catch(e){}}
async function setApprovalMode(mode){const msg=document.getElementById('approvalMsg');
let consent=false;
if(mode==='auto'){
consent=confirm('Turn on Auto-approve?\\n\\nYour AI will be able to publish to Instagram WITHOUT asking you first, until you switch back to Ask every time or Draft first.\\n\\nThis controls only the bridge approval step. Your AI app (for example Muse) may still show its own allow card — that card is separate and is not controlled by the bridge.\\n\\nDo you understand and consent?');
if(!consent){renderApproval(approvalState||{approval_mode:'ask'});return;}}
const{j}=await api('/api/approval-mode',{mode,consent});
if(!j.ok){msg.className='msg err';msg.textContent=j.error||'Could not change the approval mode.';
renderApproval(approvalState||{approval_mode:'ask'});return;}
renderApproval(j);
msg.className='msg ok';
msg.textContent='Approval mode is now: '+(mode==='ask'?'Ask every time':mode==='auto'?'Auto-approve':'Draft first')+'. It takes effect on the very next post.';}
let transferState=null;
async function loadTransfer(){try{const{j}=await api('/api/transfer/pending');if(!j.ok)return;
transferState=j.pending;
const pendingBox=document.getElementById('transferPending');
const none=document.getElementById('transferNone');
if(!j.pending){pendingBox.style.display='none';
if(document.getElementById('transferResult').style.display==='none')none.style.display='';return;}
none.style.display='none';
pendingBox.style.display='';
document.getElementById('transferText').textContent='An AI asked to give Instagram Bridge access to '+j.pending.target_name+
'. Nothing has been transferred yet. Approve only if you asked for this. The request expires at '+new Date(j.pending.expires_at).toLocaleTimeString()+'.';
document.getElementById('transferRevokeHint').textContent=j.pending.revoke_old_requested
?'The requesting AI asked to remove access from your other AIs — it happens only if you tick the box above.'
:'Old access is kept unless you tick the box above.';}catch(e){}}
async function decideTransfer(approve){const msg=document.getElementById('transferMsg');
if(!transferState){msg.className='msg err';msg.textContent='No transfer request is waiting any more.';loadTransfer();return;}
const body={id:transferState.id};
if(approve)body.revoke_old=document.getElementById('transferRevoke').checked;
const{j}=await api(approve?'/api/transfer/approve':'/api/transfer/deny',body);
if(!j.ok){msg.className='msg err';msg.textContent=j.error||'Something went wrong';loadTransfer();return;}
transferState=null;
if(!approve){msg.className='msg ok';msg.textContent='Denied. Nothing was transferred.';
document.getElementById('transferResult').style.display='none';loadTransfer();return;}
msg.className='msg ok';
msg.textContent='Access transferred to '+j.target_name+'.'+((j.notes||[]).length?' '+j.notes.join(' '):'')+
((j.revoked||[]).length?' Removed access from: '+j.revoked.join(', ')+'.':'');
document.getElementById('transferPrompt').textContent=j.prompt||'';
document.getElementById('transferResult').style.display=j.prompt?'':'none';
loadAiClients();loadRelay();}
function copyTransferPrompt(){navigator.clipboard.writeText(document.getElementById('transferPrompt').textContent)
.then(()=>document.getElementById('transferCopyMsg').textContent='Copied ✓');}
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
'<div class="step"><h3>Approval needed</h3>'+
'<p><b>'+esc(a.client_name)+'</b> wants to connect'+(a.scope?' ('+esc(a.scope)+')':'')+
'. Check that this code matches the one shown by the web AI: <b style="font-size:20px;letter-spacing:2px">'+esc(a.code)+'</b></p>'+
'<div class="row"><button type="button" data-approve="'+esc(a.id)+'">Approve</button>'+
'<button type="button" class="ghost" data-deny="'+esc(a.id)+'">Deny</button></div></div>').join('');
document.querySelectorAll('[data-approve]').forEach(b=>b.onclick=()=>decideRelay(b.getAttribute('data-approve'),'approve'));
document.querySelectorAll('[data-deny]').forEach(b=>b.onclick=()=>decideRelay(b.getAttribute('data-deny'),'deny'));
const clients=j.clients||[];
document.getElementById('relayClients').innerHTML=j.clientsError?'<p class="hint">'+esc(j.clientsError)+'</p>'
:clients.length?clients.map(c=>'<div class="post"><div class="row"><b style="flex:1">'+esc(c.client_name)+'</b>'+
'<span class="pill">Connected</span><button type="button" class="ghost" data-revoke="'+esc(c.id)+'">Revoke</button></div>'+
'<p class="hint" style="margin:6px 0 0">'+(c.scope?esc(c.scope)+' · ':'')+
(c.last_used_at?'Last used '+esc(new Date(c.last_used_at).toLocaleString()):'Not used yet')+'</p></div>').join('')
:'<p class="hint">None yet. Add the Server URL to a web AI and approve it here.</p>';
document.querySelectorAll('[data-revoke]').forEach(b=>b.onclick=()=>revokeRelay(b.getAttribute('data-revoke')));}
async function toggleRelay(){const msg=document.getElementById('relayMsg');const btn=document.getElementById('relayToggle');
const turningOn=!(relayState&&relayState.enabled);
if(!turningOn&&!confirm('Turn off web access? Connected web AIs will be disconnected and must be approved again if you turn it back on. Your Server URL stays the same.'))return;
btn.disabled=true;msg.className='msg';msg.textContent=turningOn?'Turning web access on…':'Turning web access off…';
const{j}=await api(turningOn?'/api/relay/enable':'/api/relay/disable',{});btn.disabled=false;
if(!j.ok){msg.className='msg err';msg.textContent=j.error||'Something went wrong';return;}
msg.className='msg '+(j.warning?'err':'ok');
msg.textContent=j.warning?j.warning:turningOn
?'Web access is on. Copy your Server URL into Claude.ai, ChatGPT or Gemini, then approve it here.'+(j.autostartHint?' '+j.autostartHint:'')
:'Web access is off. Web AIs can no longer reach this PC.';
load();
loadRelay();}
async function decideRelay(id,decision){const msg=document.getElementById('relayMsg');
const{j}=await api('/api/relay/approval',{id,decision});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=j.ok?(decision==='approve'?'Approved — the web AI is connected. Ask it to “list my Instagram posts” as a first test.':'Denied. Nothing was connected.')
:(j.error||'Could not send your decision — please try again.');
loadRelay();}
async function revokeRelay(id){if(!confirm('Revoke this web AI? It will no longer be able to post until you approve it again.'))return;
const msg=document.getElementById('relayMsg');
const{j}=await api('/api/relay/clients/revoke',{client_record_id:id});
msg.className='msg '+(j.ok?'ok':'err');
msg.textContent=j.ok?'Revoked. That web AI can no longer reach this PC.':(j.error||'Could not revoke — please try again.');
loadRelay();}
function copyRelayUrl(){const el=document.getElementById('relayUrl');el.select();
navigator.clipboard.writeText(el.value).then(()=>{el.blur();
document.getElementById('relayCopyMsg').textContent='Copied ✓';});}
function reconnectIg(){document.getElementById('connectCard').scrollIntoView({behavior:'smooth',block:'start'});doOneClick();}
function setupDropZone(){
const zone=document.getElementById('dropZone');if(!zone)return;
['dragenter','dragover'].forEach(ev=>zone.addEventListener(ev,e=>{e.preventDefault();zone.classList.add('dragover');}));
['dragleave','drop'].forEach(ev=>zone.addEventListener(ev,e=>{e.preventDefault();zone.classList.remove('dragover');}));
zone.addEventListener('drop',e=>{
const file=e.dataTransfer&&e.dataTransfer.files&&e.dataTransfer.files[0];
const msg=document.getElementById('dropMsg');
if(!file){msg.textContent='No file was dropped.';return;}
const name=(file.name||'').toLowerCase();
const isVideo=file.type.startsWith('video/')||name.endsWith('.mp4')||name.endsWith('.mov');
const isImage=file.type.startsWith('image/')||/\.(jpg|jpeg|png|webp)$/.test(name);
if(!isVideo&&!isImage){msg.textContent='Only MP4/MOV video or JPG/PNG/WebP image files.';return;}
const tab=isVideo?'reel':'feed';
setPostTab(tab);
const input=document.getElementById(isVideo?'videoFile':'feedFile');
try{const dt=new DataTransfer();dt.items.add(file);input.files=dt.files;
msg.textContent='Added '+file.name+' as a '+(isVideo?'reel':'feed photo')+'. Add the caption, then publish — or switch to Story above if it should be a story.';
}catch(err){msg.textContent='Could not attach the dropped file — use the file picker below instead.';}});}
setupDropZone();
loadPower();
load();
checkUpdate();setInterval(()=>{loadRelay();loadTransfer();loadPower();loadApproval();loadScheduledStories();},3000);
</script></body></html>`;
