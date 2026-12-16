/**
 * relay.ts — bridge-side client for the web-AI relay.
 *
 * Web AIs (Claude.ai, ChatGPT, Gemini in the browser) run on their
 * providers' servers, so they cannot launch this bridge over stdio.
 * Instead the user pastes a personal Server URL
 * (<backend>/u/<relay_id>/mcp) into the web AI; the backend speaks
 * MCP + OAuth to the web AI and forwards each MCP request to this
 * PC over an outbound long-poll that this module maintains. No
 * inbound port is opened on the user's PC, and the Instagram token
 * never leaves it — only MCP request/response JSON crosses the relay.
 *
 * Contract with the backend (exact; backend built in parallel):
 *   POST /relay/enroll            {relay_id, relay_secret} -> {ok, mcp_url}
 *   Bridge-authenticated calls send `Authorization: Bearer <relay_secret>`
 *   and the relay_id in the JSON body:
 *   POST /relay/poll              (long-poll ~25s) -> {items: [...]}
 *        item = {kind:"mcp", id, body(string), headers}
 *             | {kind:"approval", id, client_name, scope, code, expires_at}
 *   POST /relay/respond           {relay_id, id, status, headers, body}
 *   POST /relay/approval          {relay_id, id, decision:"approve"|"deny"}
 *   POST /relay/clients           {relay_id} -> {clients:[{id, client_name,
 *                                  scope, created_at, last_used_at}]}
 *   POST /relay/clients/revoke    {relay_id, client_record_id}
 *   POST /relay/disable           {relay_id}
 *
 * Identity: relay_id (16 random bytes, base64url) + relay_secret
 * (32 random bytes, base64url) + enabled flag, persisted in
 * config.json under `relay`. The secret goes through the OS
 * credential store (src/token-store.ts — Windows DPAPI / macOS
 * Keychain / Linux Secret Service) whenever that works, exactly
 * like Instagram tokens; config.json then holds only ciphertext /
 * a reference. If the OS store is unavailable, the secret is kept
 * in config.json itself, which is written 0600 (owner-only) — the
 * same fallback Instagram tokens already use. The secret is NEVER
 * returned to the GUI browser, never logged, and never put in an
 * error message.
 *
 * Disable vs identity: disabling revokes access server-side
 * (/relay/disable) and clears the enabled flag, but KEEPS the
 * identity, so re-enabling re-enrolls the same relay_id and the
 * Server URL the user already pasted into their web AIs keeps
 * working. Connected web clients are revoked server-side by
 * disable; after re-enable they must be approved again.
 *
 * Approvals: pending approval items are held in memory (expiry
 * aware) for the GUI to show as Approve/Deny cards. NOTE for the
 * backend: if both the GUI and a headless `--relay` process are
 * polling, an approval item may be delivered to the headless
 * process, which has no screen. The backend should therefore
 * re-surface undecided approvals on later polls until they are
 * decided or expire; this client de-duplicates by id, so
 * re-delivery is harmless.
 *
 * MCP execution: each kind:"mcp" item runs against a FRESH
 * McpServer + stateless StreamableHTTPServerTransport
 * (sessionIdGenerator: undefined, enableJsonResponse: true) with a
 * mock req/res capturing status/headers/body. POST JSON only —
 * no SSE stream is ever offered (some web clients, e.g. Gemini,
 * reject SSE). Stateless means initialize/tools-list/tools-call
 * each work as independent requests, which is how web MCP clients
 * behave through a relay anyway.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { configDir, config, ensureParentDir } from "./config.js";
import { renameSyncWithFallback } from "./fs-utils.js";
import { storeToken, retrieveToken, type StoredToken } from "./token-store.js";
import { registerTools, postStoryCore, TOOL_NAMES } from "./tools.js";
import { approvalInstructions } from "./approval.js";
import { runDueScheduledStories } from "./scheduled-stories.js";
import { isBridgeEnabled, BRIDGE_OFF_ERROR } from "./power.js";
import { BRIDGE_VERSION } from "./version.js";

/**
 * Sent to every MCP client in the initialize result. Built fresh
 * per request so the approval-mode wording matches the mode the
 * user has selected right now (enforcement fresh-reads anyway).
 */
export function relayMcpInstructions(configPath?: string): string {
  return (
    "Instagram Posting MCP Bridge. " +
    approvalInstructions(configPath) +
    " Before any settings change, show the user the exact change and only proceed after they approve. " +
    "Read tools (list_posts, insights, list_accounts, bridge_status) are safe to call without approval. " +
    "Post to exactly one account — the default, or the one the user named. " +
    "Before every post, ask the user whether they also want it on their linked Facebook Page; " +
    "only set cross_post_facebook=true after they say yes, and never assume either way."
  );
}
/** Back-compat snapshot (ask-mode wording); prefer relayMcpInstructions(). */
export const RELAY_MCP_INSTRUCTIONS = relayMcpInstructions();

export interface RelayStatus {
  enabled: boolean;
  /** Master power switch (config.json bridge_enabled), fresh-read. When false the relay does not poll. */
  bridgeEnabled: boolean;
  connected: boolean;
  /** ISO time of the last successful poll, or null. */
  lastPollAt: string | null;
  lastError: string | null;
  /** Personal Server URL to paste into a web AI, or null before first enable. */
  mcpUrl: string | null;
  pendingApprovals: PendingApproval[];
}

export interface PendingApproval {
  id: string;
  client_name: string;
  scope: string;
  code: string;
  expires_at: string | null;
}

export interface RelayWebClient {
  id: string;
  client_name: string;
  scope: string;
  created_at: string | null;
  last_used_at: string | null;
}

export interface RelayOptions {
  /** Backend base URL. Default: config.backendUrl (BRIDGE_BACKEND_URL or the production backend). */
  backendUrl?: string;
  /** config.json path. Default: <configDir>/config.json (per-user app-data folder — survives replacing/moving the program file). */
  configPath?: string;
  fetchFn?: typeof fetch;
  log?: (msg: string) => void;
  /** Test seams. */
  sleepFn?: (ms: number) => Promise<void>;
  /** How often a paused (bridge OFF) loop re-checks the master switch. Default 2000ms. */
  powerPollMs?: number;
  randomFn?: () => number;
  nowFn?: () => number;
}

interface RelayIdentity {
  relayId: string;
  relaySecret: string;
  enabled: boolean;
}

type RelayItem =
  | { kind: "mcp"; id: string; body: string; headers?: Record<string, string>; client_name?: string; client_record_id?: string }
  | { kind: "approval"; id: string; client_name?: string; scope?: string; code?: string; expires_at?: string | number };

class RelayHttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * Exponential backoff with equal jitter: 1s, 2s, 4s, … capped so the
 * returned delay never exceeds 60s. `attempt` is the consecutive
 * failure count starting at 0.
 */
export function relayBackoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(60_000, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(base / 2 + random() * (base / 2));
}

function parseExpiryMs(v: string | number | undefined | null): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v; // epoch s or ms
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const RELAY_ID_RE = /^[A-Za-z0-9_-]{12,128}$/;
/** Backend replies are capped: a compromised/misbehaving backend must
 *  not be able to OOM the bridge with one giant poll response. The poll
 *  cap still fits the backend's worst case (20 queued MCP bodies). */
const MAX_POLL_RESPONSE_BYTES = 48 * 1024 * 1024;
const MAX_BACKEND_RESPONSE_BYTES = 1024 * 1024;
const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024; // matches the backend cap
const MAX_RESPOND_BODY_BYTES = 7.5 * 1024 * 1024; // under the backend's 8MB
const MAX_POLL_ITEMS = 64;
const MAX_IN_FLIGHT_MCP = 20;
const MAX_PENDING_APPROVALS = 50;

/** Strip control characters and cap length for backend-supplied display
 *  strings (client_name etc. are attacker-influenced via DCR/CIMD). */
function cleanDisplay(raw: unknown, max = 200): string {
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

/**
 * The relay secret is sent to the backend (enroll body + bearer), so
 * the backend URL must be https — plain http is only allowed to a
 * loopback dev backend. Anything else is refused at construction
 * instead of leaking the secret to a config typo / hostile env value.
 */
export function assertSafeBackendUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`Invalid backend URL: ${raw}`); }
  const host = u.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error("Refusing to send the web-relay secret to a non-https backend URL. Set BRIDGE_BACKEND_URL to an https URL (http is allowed only for a localhost dev backend).");
  }
  if (u.username || u.password) throw new Error("Backend URL must not contain credentials.");
  return raw.replace(/\/$/, "");
}

/**
 * Headers a web client may influence on the local MCP transport:
 * allowlist only. Authorization/cookie/host and anything else the
 * backend forwards are dropped here even though the backend already
 * allowlists — the OAuth bearer token must never reach local tools,
 * and no header value may carry CR/LF into the mock request.
 */
export function sanitizeRelayHeaders(headers: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const key = k.toLowerCase();
    if (!["accept", "content-type", "mcp-protocol-version", "mcp-session-id"].includes(key)) continue;
    if (typeof v !== "string" || v.length > 1024 || /[\r\n\u0000]/.test(v)) continue;
    clean[key] = v;
  }
  return clean;
}

export class RelayClient {
  private readonly backend: string;
  private readonly configPath: string;
  private readonly fetchFn: typeof fetch;
  private readonly log: (msg: string) => void;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;
  private readonly powerPollMs: number;

  private identity: RelayIdentity | null = null;
  private identityLoaded = false;
  private migrationAttempted = false;
  private mcpUrl: string | null = null;
  private enrolled = false;
  private running = false;
  private generation = 0;
  private connected = false;
  private lastPollAt: number | null = null;
  private lastError: string | null = null;
  private readonly approvals = new Map<string, PendingApproval & { expiresMs: number | null }>();
  private clientsCache: { at: number; clients: RelayWebClient[] } | null = null;
  private abortCurrent: AbortController | null = null;
  private wakeSleeper: (() => void) | null = null;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(opts: RelayOptions = {}) {
    this.backend = assertSafeBackendUrl(opts.backendUrl ?? config.backendUrl);
    this.configPath = opts.configPath ?? join(configDir(), "config.json");
    this.fetchFn = opts.fetchFn ?? fetch;
    this.log = opts.log ?? ((m) => console.error(m));
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.randomFn = opts.randomFn ?? Math.random;
    this.nowFn = opts.nowFn ?? Date.now;
    this.powerPollMs = opts.powerPollMs ?? 2000;
  }

  // --- config.json persistence -------------------------------------------

  private readConfig(): Record<string, unknown> {
    if (!existsSync(this.configPath)) return {};
    const text = readFileSync(this.configPath, "utf-8");
    try {
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      // Never overwrite a config we cannot parse — it may hold the
      // user's Instagram accounts. Fail loudly instead.
      throw new Error(`config.json could not be read (invalid JSON). Web access was not changed — please check the settings file at ${this.configPath}.`);
    }
  }

  private writeConfig(cfg: Record<string, unknown>): void {
    ensureParentDir(this.configPath);
    // Random temp name + O_EXCL ("wx"): a pre-planted symlink at a
    // predictable temp path must not redirect this write (which can
    // contain the relay secret) onto another file.
    const tmp = `${this.configPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSyncWithFallback(tmp, this.configPath);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* never created */ }
      throw e;
    }
    try { chmodSync(this.configPath, 0o600); } catch { /* Windows: best-effort */ }
  }

  /** Persist the relay block, preserving every other config key. */
  private persistIdentity(id: RelayIdentity): void {
    const cfg = this.readConfig();
    // Try the OS credential store first (verified read-back inside
    // storeToken). Only on failure keep the secret in config.json
    // (0600) — same fallback as Instagram tokens.
    const block: Record<string, unknown> = { relay_id: id.relayId, enabled: id.enabled };
    if (!id.relaySecret) {
      // Secret unreadable from the OS store: preserve whatever secret
      // fields are already on disk instead of clobbering them.
      const prev = cfg.relay;
      if (prev && typeof prev === "object") {
        for (const k of ["relay_secret", "relay_secret_dpapi", "relay_secret_ref"]) {
          const v = (prev as Record<string, unknown>)[k];
          if (typeof v === "string" && v) block[k] = v;
        }
      }
    } else {
      const stored = storeToken(`relay:${id.relayId}`, id.relaySecret);
      if (stored?.kind === "dpapi") block.relay_secret_dpapi = stored.storedValue;
      else if (stored) block.relay_secret_ref = stored.storedValue;
      else block.relay_secret = id.relaySecret; // OS store unavailable; file is 0600
    }
    cfg.relay = block;
    this.writeConfig(cfg);
    this.identity = id;
    this.identityLoaded = true;
    this.mcpUrl = `${this.backend}/u/${id.relayId}/mcp`;
  }

  private loadIdentity(): RelayIdentity | null {
    if (this.identityLoaded) return this.identity;
    const cfg = this.readConfig();
    const raw = cfg.relay;
    this.identityLoaded = true;
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const relayId = typeof r.relay_id === "string" ? r.relay_id.trim() : "";
    if (!relayId) return null;
    if (!RELAY_ID_RE.test(relayId)) {
      // A hand-edited/corrupt id must not flow into the Server URL or
      // backend calls; enable() will mint a fresh identity.
      this.lastError = "The saved web-access id in config.json is not valid. Turn web access off and on again to create a new Server URL.";
      return null;
    }
    let secret = typeof r.relay_secret === "string" ? r.relay_secret : "";
    if (!secret) {
      const stored: StoredToken | null =
        typeof r.relay_secret_dpapi === "string" && r.relay_secret_dpapi
          ? { kind: "dpapi", storedValue: r.relay_secret_dpapi }
          : typeof r.relay_secret_ref === "string" && r.relay_secret_ref.startsWith("keychain:")
            ? { kind: "keychain", storedValue: r.relay_secret_ref }
            : typeof r.relay_secret_ref === "string" && r.relay_secret_ref.startsWith("secret-service:")
              ? { kind: "secret-service", storedValue: r.relay_secret_ref }
              : null;
      if (stored) secret = retrieveToken(stored) ?? "";
    }
    if (!secret) {
      // Identity exists but its secret is unreadable (locked keychain,
      // different OS user, store entry deleted). Keep the id/enabled
      // visible in status; enable() will mint a fresh identity.
      this.identity = { relayId, relaySecret: "", enabled: r.enabled === true };
      this.mcpUrl = `${this.backend}/u/${relayId}/mcp`;
      this.lastError = "The saved web-access secret could not be read from the OS credential store. Turn web access off and on again to create a new Server URL.";
      return this.identity;
    }
    this.identity = { relayId, relaySecret: secret, enabled: r.enabled === true };
    this.mcpUrl = `${this.backend}/u/${relayId}/mcp`;
    // Opportunistically move a plain-text secret into the OS store
    // (once per process; failure keeps plain text untouched).
    if (typeof r.relay_secret === "string" && r.relay_secret && !this.migrationAttempted) {
      this.migrationAttempted = true;
      try { this.persistIdentity(this.identity); } catch { /* keep plain text */ }
    }
    return this.identity;
  }

  private ensureIdentity(): RelayIdentity {
    const existing = this.loadIdentity();
    if (existing && existing.relaySecret) return existing;
    const fresh: RelayIdentity = {
      relayId: randomBytes(16).toString("base64url"),
      relaySecret: randomBytes(32).toString("base64url"),
      enabled: existing?.enabled ?? false,
    };
    this.persistIdentity(fresh);
    this.enrolled = false;
    return fresh;
  }

  // --- backend calls ------------------------------------------------------

  private async backendPost(
    path: string,
    body: Record<string, unknown>,
    opts: { auth?: boolean; timeoutMs?: number; maxResponseBytes?: number } = {},
  ): Promise<Record<string, unknown>> {
    const id = this.identity;
    const controller = new AbortController();
    this.abortCurrent = controller;
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
    timer.unref?.();
    try {
      const res = await this.fetchFn(`${this.backend}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(opts.auth && id ? { Authorization: `Bearer ${id.relaySecret}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await readCappedText(res, opts.maxResponseBytes ?? MAX_BACKEND_RESPONSE_BYTES);
      let json: Record<string, unknown> = {};
      try { json = text ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { /* non-JSON */ }
      if (!res.ok) {
        const detail = typeof json.error === "string" ? cleanDisplay(json.error, 120) : `HTTP ${res.status}`;
        throw new RelayHttpError(res.status, `Relay backend ${path} failed: ${detail}`);
      }
      return json;
    } finally {
      clearTimeout(timer);
      if (this.abortCurrent === controller) this.abortCurrent = null;
    }
  }

  private async enroll(): Promise<void> {
    const id = this.identity;
    if (!id?.relaySecret) throw new Error("No relay identity to enroll.");
    const r = await this.backendPost("/relay/enroll", { relay_id: id.relayId, relay_secret: id.relaySecret });
    // Only trust an mcp_url on our own backend origin.
    if (typeof r.mcp_url === "string" && r.mcp_url.startsWith(`${this.backend}/u/`)) this.mcpUrl = r.mcp_url;
    this.enrolled = true;
  }

  // --- public control -----------------------------------------------------

  status(): RelayStatus {
    let id: RelayIdentity | null = null;
    try { id = this.loadIdentity(); } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
    }
    this.pruneApprovals();
    return {
      enabled: id?.enabled ?? false,
      bridgeEnabled: isBridgeEnabled(this.configPath),
      connected: this.connected,
      lastPollAt: this.lastPollAt ? new Date(this.lastPollAt).toISOString() : null,
      lastError: this.lastError,
      mcpUrl: this.mcpUrl,
      pendingApprovals: [...this.approvals.values()].map(({ expiresMs: _e, ...a }) => a),
    };
  }

  /**
   * Turn web access on: create/reuse identity, persist enabled,
   * enroll, and start the poll loop. If the backend is unreachable
   * right now the flag stays on and the loop keeps retrying with
   * backoff — status shows Offline until it connects. If the master
   * power switch is OFF the flag is still saved, but nothing polls
   * until the bridge is turned back on (start() gates on power).
   */
  async enable(): Promise<RelayStatus> {
    const id = this.ensureIdentity();
    if (!id.enabled) this.persistIdentity({ ...id, enabled: true });
    this.lastError = null;
    this.start();
    return this.status();
  }

  /**
   * Turn web access off: revoke server-side, clear the enabled flag,
   * stop polling. Identity is kept so the Server URL survives a
   * later re-enable. Local disable always succeeds even if the
   * backend cannot be reached (reported as lastError/warning).
   */
  async disable(): Promise<RelayStatus & { warning?: string }> {
    this.stop();
    const id = this.loadIdentity();
    let warning: string | undefined;
    if (id?.relaySecret) {
      try {
        await this.backendPost("/relay/disable", { relay_id: id.relayId }, { auth: true, timeoutMs: 15_000 });
      } catch {
        warning = "Web access is off on this PC, but the server could not be reached to revoke it there. It will stay unreachable while this PC is not polling; turn web access on and off again when you are back online to complete the revocation.";
      }
    }
    if (id) this.persistIdentity({ ...id, enabled: false });
    this.enrolled = false;
    this.connected = false;
    this.approvals.clear();
    this.clientsCache = null;
    this.lastError = warning ?? null;
    return { ...this.status(), ...(warning ? { warning } : {}) };
  }

  /**
   * Start polling if web access is enabled in config AND the master
   * power switch is ON. Safe to call repeatedly (the GUI calls it
   * again when power is turned back on, which is how polling
   * resumes). Returns whether the loop is running.
   */
  startIfEnabled(): boolean {
    try {
      if (!isBridgeEnabled(this.configPath)) return false;
      const id = this.loadIdentity();
      if (!id?.enabled) return false;
      if (!id.relaySecret) {
        this.log(`[instagram-mcp-bridge] Web access is on but its secret cannot be read. ${this.lastError ?? ""}`);
        return false;
      }
      this.start();
      return true;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.log(`[instagram-mcp-bridge] Web relay not started: ${this.lastError}`);
      return false;
    }
  }

  /** Start the poll loop (single instance per client). No-op while the master switch is OFF. */
  start(): void {
    if (this.running) return;
    if (!isBridgeEnabled(this.configPath)) return;
    const id = this.loadIdentity();
    if (!id?.relaySecret) return;
    this.running = true;
    const gen = ++this.generation;
    void this.loop(gen);
  }

  stop(): void {
    this.running = false;
    this.generation++;
    this.connected = false;
    this.abortCurrent?.abort();
    this.wakeSleeper?.();
    this.wakeSleeper = null;
  }

  get isRunning(): boolean {
    return this.running;
  }

  async decideApproval(id: string, decision: "approve" | "deny"): Promise<void> {
    this.pruneApprovals();
    if (!this.approvals.has(id)) {
      throw new Error("That approval request is no longer waiting (it may have expired). Ask the web AI to connect again.");
    }
    const identity = this.identity;
    if (!identity?.relaySecret) throw new Error("Web access is not set up on this PC.");
    try {
      await this.backendPost(
        "/relay/approval",
        { relay_id: identity.relayId, id, decision },
        { auth: true, timeoutMs: 15_000 },
      );
    } catch (e) {
      if (e instanceof RelayHttpError && (e.status === 404 || e.status === 410)) {
        this.approvals.delete(id);
        throw new Error("That approval request has expired. Ask the web AI to connect again.");
      }
      throw e; // keep the card so the user can retry
    }
    this.approvals.delete(id);
    this.clientsCache = null; // a newly approved client should show up
  }

  async listClients(force = false): Promise<RelayWebClient[]> {
    const id = this.loadIdentity();
    if (!id?.enabled || !id.relaySecret) return [];
    if (!force && this.clientsCache && this.nowFn() - this.clientsCache.at < 15_000) {
      return this.clientsCache.clients;
    }
    const r = await this.backendPost("/relay/clients", { relay_id: id.relayId }, { auth: true, timeoutMs: 15_000 });
    const raw = Array.isArray(r.clients) ? r.clients : [];
    const clients: RelayWebClient[] = raw
      .slice(0, 200)
      .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object")
      .map((c) => ({
        id: String(c.id ?? "").slice(0, 128),
        client_name: cleanDisplay(c.client_name) || "Web AI",
        scope: cleanDisplay(c.scope, 100),
        created_at: typeof c.created_at === "string" ? c.created_at.slice(0, 64) : null,
        last_used_at: typeof c.last_used_at === "string" ? c.last_used_at.slice(0, 64) : null,
      }))
      .filter((c) => c.id);
    this.clientsCache = { at: this.nowFn(), clients };
    return clients;
  }

  async revokeClient(clientRecordId: string): Promise<void> {
    const id = this.loadIdentity();
    if (!id?.relaySecret) throw new Error("Web access is not set up on this PC.");
    await this.backendPost(
      "/relay/clients/revoke",
      { relay_id: id.relayId, client_record_id: clientRecordId },
      { auth: true, timeoutMs: 15_000 },
    );
    this.clientsCache = null;
  }

  // --- poll loop ------------------------------------------------------------

  private pruneApprovals(): void {
    const now = this.nowFn();
    for (const [id, a] of this.approvals) {
      if (a.expiresMs !== null && a.expiresMs <= now) this.approvals.delete(id);
    }
  }

  private async loop(gen: number): Promise<void> {
    let failures = 0;
    while (this.running && gen === this.generation) {
      // Master power, fresh-read every iteration: OFF stops polling
      // (the loop parks and re-checks, so turning it back ON in the
      // app — another process — resumes polling with no restart).
      if (!isBridgeEnabled(this.configPath)) {
        this.connected = false;
        await this.sleepAbortable(this.powerPollMs);
        continue;
      }
      // Locally queued scheduled stories publish from here too, so
      // they go out on time even with the dashboard closed (the PC
      // and this relay must be running — stated in the queue note).
      void runDueScheduledStories(
        (a) => postStoryCore(a),
        { configPath: this.configPath },
      ).catch(() => { /* next poll cycle retries */ });
      try {
        if (!this.enrolled) await this.enroll();
        const items = await this.pollOnce();
        failures = 0;
        this.connected = true;
        this.lastError = null;
        this.lastPollAt = this.nowFn();
        for (const item of items) this.dispatch(item);
      } catch (e) {
        if (!this.running || gen !== this.generation) break;
        this.connected = false;
        // Backend forgot us (revoked elsewhere / data reset): re-enroll
        // the same identity on the next attempt instead of polling a
        // dead relay forever. Still back off, so a persistent 401
        // cannot hot-loop enroll+poll.
        if (e instanceof RelayHttpError && (e.status === 401 || e.status === 404)) this.enrolled = false;
        this.lastError = e instanceof Error ? e.message : String(e);
        const delay = relayBackoffMs(failures++, this.randomFn);
        await this.sleepAbortable(delay);
      }
    }
    if (gen === this.generation) this.connected = false;
  }

  private sleepAbortable(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.wakeSleeper = resolve;
      void this.sleepFn(ms).then(() => {
        if (this.wakeSleeper === resolve) this.wakeSleeper = null;
        resolve();
      });
    });
  }

  /** One long-poll. Returns items; dispatch is the caller's job. */
  async pollOnce(): Promise<RelayItem[]> {
    if (!isBridgeEnabled(this.configPath)) throw new Error(BRIDGE_OFF_ERROR);
    const id = this.identity ?? this.loadIdentity();
    if (!id?.relaySecret) throw new Error("No relay identity.");
    // Backend long-polls ~25s; allow margin for slow networks.
    const r = await this.backendPost("/relay/poll", { relay_id: id.relayId }, { auth: true, timeoutMs: 45_000, maxResponseBytes: MAX_POLL_RESPONSE_BYTES });
    const items = Array.isArray(r.items) ? (r.items as RelayItem[]) : [];
    return items
      .filter((i) => i && typeof i === "object" && typeof i.id === "string" && i.id.length <= 128)
      .slice(0, MAX_POLL_ITEMS);
  }

  private dispatch(item: RelayItem): void {
    // Power may have been turned OFF while this batch was in flight:
    // never execute, never surface an approval card. MCP items get a
    // clear bridge-OFF error back so the web AI can tell the user.
    if (!isBridgeEnabled(this.configPath)) {
      if (item.kind === "mcp") {
        void this.respondError(item.id, 503, BRIDGE_OFF_ERROR).catch(() => { /* backend unreachable; item is dropped */ });
      }
      return;
    }
    if (item.kind === "approval") {
      const expiresMs = parseExpiryMs(item.expires_at);
      if (expiresMs !== null && expiresMs <= this.nowFn()) return;
      if (!this.approvals.has(item.id)) {
        this.pruneApprovals();
        if (this.approvals.size >= MAX_PENDING_APPROVALS) return; // spam guard
        const clientName = cleanDisplay(item.client_name) || "Web AI";
        const code = cleanDisplay(item.code, 32);
        this.approvals.set(item.id, {
          id: item.id,
          client_name: clientName,
          scope: cleanDisplay(item.scope, 100),
          code,
          expires_at: expiresMs ? new Date(expiresMs).toISOString() : null,
          expiresMs,
        });
        this.log(`[instagram-mcp-bridge] Web AI approval waiting: ${clientName} (code ${code}). Open the dashboard to approve or deny.`);
      }
      return;
    }
    if (item.kind === "mcp") {
      // Execute without blocking the poll loop: a post upload can take
      // minutes, and approval requests must still arrive meanwhile.
      // Concurrency and body size are capped so a flood of queued
      // items cannot spawn unbounded local tool executions.
      const p = (async () => {
        if (typeof item.body !== "string" || Buffer.byteLength(item.body) > MAX_MCP_BODY_BYTES) {
          await this.respondError(item.id, 413, "Request body is too large.");
          return;
        }
        if (this.inFlight.size >= MAX_IN_FLIGHT_MCP) {
          await this.respondError(item.id, 503, "The bridge is busy with other requests. Try again in a moment.");
          return;
        }
        await this.executeAndRespond(item);
      })().catch((e: unknown) => {
        this.log(`[instagram-mcp-bridge] Relay MCP request failed: ${e instanceof Error ? e.message : String(e)}`);
      });
      this.inFlight.add(p);
      void p.finally(() => this.inFlight.delete(p));
    }
  }

  private async respondError(itemId: string, status: number, message: string): Promise<void> {
    const id = this.identity;
    if (!id?.relaySecret) return;
    await this.backendPost(
      "/relay/respond",
      {
        relay_id: id.relayId, id: itemId, status,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }),
      },
      { auth: true, timeoutMs: 30_000 },
    );
  }

  private async executeAndRespond(item: Extract<RelayItem, { kind: "mcp" }>): Promise<void> {
    const id = this.identity;
    if (!id?.relaySecret) return;
    let result = await executeMcpRequest(item.body, item.headers ?? {}, {
      client: cleanDisplay(item.client_name) || "Web AI",
    });
    if (Buffer.byteLength(result.body) > MAX_RESPOND_BODY_BYTES) {
      // The backend caps respond bodies at 8MB; answer with a clear
      // error instead of an upload that is rejected after the wait.
      result = {
        status: 500,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "The bridge result was too large to send back. Ask for a smaller result (for example fewer posts)." } }),
      };
    }
    await this.backendPost(
      "/relay/respond",
      { relay_id: id.relayId, id: item.id, status: result.status, headers: result.headers, body: result.body },
      { auth: true, timeoutMs: 30_000 },
    );
    this.lastPollAt = this.nowFn();
  }
}

/** Read a backend response body with a hard byte cap (streaming when
 *  the fetch implementation exposes a reader; test stubs may only
 *  implement text(), which is length-checked after the fact). */
async function readCappedText(res: Response, maxBytes: number): Promise<string> {
  const body = (res as { body?: unknown }).body as
    | { getReader?: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel: () => Promise<void> } }
    | null
    | undefined;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value?.byteLength ?? 0;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Relay backend response was too large.");
      }
      if (value) chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf-8");
  }
  const text = await res.text().catch(() => "");
  if (Buffer.byteLength(text) > maxBytes) throw new Error("Relay backend response was too large.");
  return text;
}

/**
 * Execute one MCP JSON-RPC request body against a fresh stateless
 * MCP server and capture the HTTP response. Exported for tests.
 */
export async function executeMcpRequest(
  body: string,
  headers: Record<string, string> = {},
  opts: { client?: string } = {},
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  if (typeof body !== "string" || Buffer.byteLength(body) > MAX_MCP_BODY_BYTES) {
    return {
      status: 413,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "Request body is too large." }, id: null }),
    };
  }
  let parsed: unknown;
  try {
    parsed = body ? JSON.parse(body) : undefined;
  } catch {
    return {
      status: 400,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error: request body is not valid JSON." }, id: null }),
    };
  }

  // Command allowlist: relay may only carry these MCP methods, and
  // tools/call only for the fixed bridge tool names. Anything else
  // (arbitrary methods/tools) is refused before execution.
  const ALLOWED_METHODS = new Set(["initialize","notifications/initialized","ping","tools/list","tools/call"]);
  const reqObj = (parsed ?? {}) as { method?: unknown; params?: { name?: unknown }; id?: unknown };
  if (typeof reqObj.method !== "string" || !ALLOWED_METHODS.has(reqObj.method) ||
      (reqObj.method === "tools/call" && !(TOOL_NAMES as readonly string[]).includes(String(reqObj.params?.name ?? "")))) {
    return { status: 403, headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", error: { code: -32601, message: "Method or tool not allowed through the relay." }, id: reqObj.id ?? null }) };
  }
  const server = new McpServer(
    { name: "instagram-posting-bridge", version: BRIDGE_VERSION },
    { instructions: relayMcpInstructions() },
  );
  // No idle-off poke: the relay loop itself is the keepalive.
  registerTools(server, { poke: () => {}, client: opts.client ?? "web-ai" });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    // Allowlist forwarded headers: the web client's OAuth bearer token,
    // cookies, host and anything else must not reach the local transport.
    const clean = sanitizeRelayHeaders(headers);
    clean["content-type"] = "application/json";
    clean["accept"] = "application/json, text/event-stream";
    clean["host"] = "127.0.0.1";
    clean["content-length"] = String(Buffer.byteLength(body));

    const req = new IncomingMessage(new Socket());
    req.method = "POST";
    req.url = "/mcp";
    req.httpVersion = "1.1";
    req.headers = clean;
    // The SDK's Node transport (via @hono/node-server) reads rawHeaders.
    req.rawHeaders = Object.entries(clean).flatMap(([k, v]) => [k, v]);

    const chunks: Buffer[] = [];
    const outHeaders: Record<string, string> = {};
    let status = 200;
    let sent = false;
    const res = new ServerResponse(req);
    Object.defineProperty(res, "headersSent", { get: () => sent });
    const finished = new Promise<void>((resolve) => {
      res.writeHead = ((code: number, hdrs?: Record<string, string | string[]>) => {
        status = code;
        sent = true;
        if (hdrs) for (const [k, v] of Object.entries(hdrs)) outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
        return res;
      }) as typeof res.writeHead;
      res.setHeader = ((k: string, v: string | number | string[]) => {
        outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
        return res;
      }) as typeof res.setHeader;
      res.getHeader = ((k: string) => outHeaders[k.toLowerCase()]) as typeof res.getHeader;
      const toBuffer = (chunk: string | Buffer | Uint8Array): Buffer =>
        Buffer.isBuffer(chunk) ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk));
      res.write = ((chunk: string | Buffer | Uint8Array) => {
        chunks.push(toBuffer(chunk));
        return true;
      }) as typeof res.write;
      res.end = ((chunk?: string | Buffer | Uint8Array) => {
        if (chunk) chunks.push(toBuffer(chunk));
        sent = true;
        resolve();
        return res;
      }) as typeof res.end;
    });

    const handling = transport.handleRequest(req, res, parsed);
    req.push(body);
    req.push(null);
    // A posting tool can legitimately take minutes (upload + publish);
    // cap at 10 minutes so a wedged request still answers the relay.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 10 * 60_000);
      timer.unref?.();
    });
    await Promise.race([Promise.all([handling, finished]), timeout]);
    clearTimeout(timer);
    if (!sent && chunks.length === 0) {
      return {
        status: 504,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "The bridge did not answer in time. Check that this PC is on and the bridge is running, then try again." }, id: null }),
      };
    }
    delete outHeaders["content-length"]; // backend re-frames the body
    return { status, headers: outHeaders, body: Buffer.concat(chunks).toString("utf-8") };
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

// --- process-wide singleton (GUI + headless --relay share one loop) -------

let shared: RelayClient | null = null;

export function getSharedRelay(opts?: RelayOptions): RelayClient {
  if (!shared) shared = new RelayClient(opts);
  return shared;
}

/** Start the shared relay loop if web access is enabled. Returns whether it is running. */
export function ensureSharedRelayRunning(): boolean {
  const relay = getSharedRelay();
  return relay.startIfEnabled() || relay.isRunning;
}
