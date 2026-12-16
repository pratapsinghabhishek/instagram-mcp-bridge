/**
 * approval.ts — bridge approval modes: ask / auto / draft.
 *
 * `approval_mode` in config.json, fresh-read on EVERY posting
 * decision (the GUI, a stdio MCP process, the relay and the wake
 * helper are separate processes — flipping the mode in the app must
 * take effect on the very next tool call, no restart), exactly like
 * the master power switch in src/power.ts.
 *
 *  - "ask"   (default): a posting tool called without
 *    user_approved:true publishes NOTHING. It returns
 *    { needs_approval:true, draft summary, instruction } so the AI
 *    shows the exact post to the user and only re-calls with
 *    user_approved:true after the user approves.
 *  - "draft": same gate, but the summary is a clean draft card the
 *    AI shows verbatim for an Approve / Edit / Cancel decision.
 *  - "auto": posting tools publish directly, but only for clients
 *    the user allowed (`auto_approve_clients`; unset = legacy
 *    all-clients, saving the GUI policy makes it explicit) and only
 *    up to `auto_daily_cap` auto-approved posts per local day
 *    (default 10). A client not allowed, or a cap already reached,
 *    falls back to a needs-approval draft — never a silent publish.
 *    Turning auto ON requires explicit consent ({ consent:true } on
 *    the GUI route / setApprovalMode) and records
 *    approval_auto_consent_at. Switching back to ask/draft is
 *    allowed any time, no consent needed; turning auto on again
 *    needs fresh consent.
 *
 * AUDIT: every posting decision and outcome is appended to
 * `approval_audit` in config.json (capped, newest last): time,
 * client, kind, account username, decision, media SHA-256 and
 * media id where known. Captions and file paths are NOT stored.
 *
 * EXACT-BYTES APPROVAL: a needs-approval draft snapshots local media
 * (copy + SHA-256) into <settings>/approved-media/<approval_id>/ and
 * records it in `approval_pending` (30-minute expiry). The approved
 * re-call must present that approval_id with identical arguments;
 * the bridge then publishes the snapshot copy, so the bytes approved
 * are the bytes published even if the original file changes in
 * between. Public-URL media cannot be snapshotted (the bridge never
 * fetches user media URLs — SSRF rule); the URL itself is bound into
 * the approval record instead. Auto-approved local media is likewise
 * copied first and published from the copy.
 *
 * Scope honesty: this controls only the BRIDGE's own approval step.
 * The host AI app (for example Muse) may still show its own
 * allow/permission card before a tool runs — that card belongs to
 * the host app and is not controlled by the bridge.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync, createReadStream, existsSync, mkdirSync, rmSync, statSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { configJsonPath } from "./config.js";
import { readBridgeConfig, writeBridgeConfigAtomic } from "./power.js";

export const APPROVAL_MODES = ["ask", "auto", "draft"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export function isApprovalMode(v: unknown): v is ApprovalMode {
  return v === "ask" || v === "auto" || v === "draft";
}

export const HOST_APP_ALLOW_CARD_NOTE =
  "This approval mode controls only the bridge's own approval step. " +
  "Your AI app (for example Muse) may still show its own allow/permission card before a tool runs — " +
  "that card belongs to the host app and is not controlled by the bridge, so auto-approve here cannot switch it off.";

export const APPROVAL_MODE_DESCRIPTIONS: Record<ApprovalMode, string> = {
  ask: "Ask every time — the AI must show you the exact post and get your approval before anything is published.",
  auto: "Auto-approve — your AI can publish without asking you first. You can switch back any time.",
  draft: "Draft first — the AI shows you a clean draft card (media, caption, hashtags, account, time) and publishes only after you approve it.",
};

/** Current mode, fresh-read. Missing/invalid value = "ask" (safe default). */
export function getApprovalMode(configPath: string = configJsonPath()): ApprovalMode {
  const v = readBridgeConfig(configPath).approval_mode;
  return isApprovalMode(v) ? v : "ask";
}

export interface ApprovalModeStatus {
  approval_mode: ApprovalMode;
  /** Alias for clients that just want `mode`. */
  mode: ApprovalMode;
  description: string;
  /** When the user last consented to auto-approve (ISO), or null. */
  approval_auto_consent_at: string | null;
  approval_mode_updated_at: string | null;
  host_app_note: string;
  /** Clients allowed to auto-approve; null = legacy all-clients (policy never saved). */
  auto_approve_clients: string[] | null;
  /** Max auto-approved posts per local day. */
  auto_daily_cap: number;
  /** Auto-approved posts already used today (local date). */
  auto_used_today: number;
}

export function approvalModeStatus(configPath: string = configJsonPath()): ApprovalModeStatus {
  const cfg = readBridgeConfig(configPath);
  const mode = isApprovalMode(cfg.approval_mode) ? cfg.approval_mode : "ask";
  return {
    approval_mode: mode,
    mode,
    description: APPROVAL_MODE_DESCRIPTIONS[mode],
    approval_auto_consent_at:
      typeof cfg.approval_auto_consent_at === "string" ? cfg.approval_auto_consent_at : null,
    approval_mode_updated_at:
      typeof cfg.approval_mode_updated_at === "string" ? cfg.approval_mode_updated_at : null,
    host_app_note: HOST_APP_ALLOW_CARD_NOTE,
    auto_approve_clients: autoApproveClients(cfg),
    auto_daily_cap: autoDailyCap(cfg),
    auto_used_today: autoUsedToday(cfg),
  };
}

export type SetApprovalModeResult =
  | ({ ok: true } & ApprovalModeStatus)
  | { ok: false; error: string; needs_consent?: boolean; approval_mode: ApprovalMode };

/**
 * Persist a mode switch, preserving every other config key.
 * "auto" requires consent === true and records the consent
 * timestamp; ask/draft never need consent (switching back is
 * always allowed). A corrupt config is never overwritten.
 */
export function setApprovalMode(
  mode: unknown,
  opts: { consent?: unknown; configPath?: string; nowFn?: () => number } = {},
): SetApprovalModeResult {
  const configPath = opts.configPath ?? configJsonPath();
  if (!isApprovalMode(mode)) {
    return {
      ok: false,
      approval_mode: getApprovalMode(configPath),
      error: `Unknown approval mode "${String(mode)}". Use one of: ${APPROVAL_MODES.join(", ")}. Nothing was changed.`,
    };
  }
  if (mode === "auto" && opts.consent !== true) {
    return {
      ok: false,
      needs_consent: true,
      approval_mode: getApprovalMode(configPath),
      error:
        "Auto-approve needs your explicit consent: with it on, your AI can publish to Instagram without asking you first. " +
        "Confirm that you understand and agree, then try again. Nothing was changed.",
    };
  }
  const cfg = readBridgeConfig(configPath, { strict: true });
  const nowIso = new Date((opts.nowFn ?? Date.now)()).toISOString();
  cfg.approval_mode = mode;
  cfg.approval_mode_updated_at = nowIso;
  if (mode === "auto") cfg.approval_auto_consent_at = nowIso;
  writeBridgeConfigAtomic(configPath, cfg);
  return { ok: true, ...approvalModeStatus(configPath) };
}

/** What a posting call would publish — shown to the user for approval. */
export interface DraftSummary {
  kind: "reel" | "feed_image" | "story" | "scheduled_reel" | "scheduled_image" | "scheduled_story";
  account_id?: string;
  account_username?: string;
  file: string;
  media_kind?: "image" | "video";
  caption: string;
  hashtags: string[];
  cover?: string;
  comments_enabled?: boolean;
  publish_at?: string;
  /** Also publish to the linked Facebook Page. Bound into the approval. */
  cross_post_facebook?: boolean;
}

const KIND_LABELS: Record<DraftSummary["kind"], string> = {
  reel: "Reel",
  feed_image: "Feed photo",
  story: "Story",
  scheduled_reel: "Scheduled reel",
  scheduled_image: "Scheduled feed photo",
  scheduled_story: "Scheduled story",
};

/** Clean draft-card text the AI can show the user verbatim. */
export function buildDraftCard(summary: DraftSummary): string {
  const lines: string[] = [`📝 Draft — ${KIND_LABELS[summary.kind]} (not published yet)`];
  if (summary.account_username) lines.push(`Account: @${summary.account_username}`);
  lines.push(`Media: ${summary.file}${summary.media_kind ? ` (${summary.media_kind})` : ""}`);
  if (summary.cover) lines.push(`Cover: ${summary.cover}`);
  if (summary.kind === "story" || summary.kind === "scheduled_story") {
    lines.push("Caption: (stories have no caption field on Instagram — any text must be on the image/video itself)");
  } else {
    lines.push(`Caption: ${summary.caption.trim() || "(empty)"}`);
    const tags = summary.hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`));
    lines.push(`Hashtags: ${tags.length ? tags.join(" ") : "(none)"}`);
  }
  if (summary.publish_at) lines.push(`Publish at: ${summary.publish_at}`);
  lines.push(`Also post to Facebook Page: ${summary.cross_post_facebook ? "YES" : "no"}`);
  if (summary.comments_enabled !== undefined) {
    lines.push(`Comments: ${summary.comments_enabled ? "on" : "off"}`);
  }
  lines.push("", "Reply Approve to publish exactly this, Edit to change something, or Cancel to drop it.");
  return lines.join("\n");
}

export interface NeedsApprovalPayload {
  ok: false;
  posted: false;
  needs_approval: true;
  approval_mode: ApprovalMode;
  /** Why approval is needed (ask/draft, client not auto-allowed, cap reached). */
  approval_reason?: string;
  client?: string;
  draft: DraftSummary;
  /** Clean draft-card text (same as draft_card). */
  summary: string;
  draft_card: string;
  instruction: string;
  instruction_for_ai: string;
  host_app_note: string;
}

/**
 * The gate every posting tool passes through. Returns null when the
 * call may publish (auto mode, or the user already approved), else
 * the needs-approval payload — and the caller must publish nothing.
 * Fresh-reads the mode on every call.
 */
export function approvalGate(args: {
  summary: DraftSummary;
  userApproved?: unknown;
  configPath?: string;
  /** Calling client identity (MCP clientInfo / relay client / dashboard). */
  client?: string;
  /** Internal trusted callers only (dashboard confirm click, scheduled-story executor). */
  trusted?: boolean;
  mediaSha256?: string;
}): NeedsApprovalPayload | null {
  const configPath = args.configPath ?? configJsonPath();
  const mode = getApprovalMode(configPath);
  const client = normalizeClientKey(args.client);
  const auditBase = {
    client, kind: args.summary.kind,
    account_username: args.summary.account_username,
    mode, media_sha256: args.mediaSha256,
  };
  if (args.trusted) {
    recordApprovalAudit({ ...auditBase, decision: "trusted_approved" }, configPath);
    return null;
  }
  if (args.userApproved === true) {
    // Explicit approval of this exact post (approval_id-bound at the
    // MCP layer) always wins over auto client/cap policy.
    recordApprovalAudit({ ...auditBase, decision: "user_approved" }, configPath);
    return null;
  }
  if (mode === "auto") {
    const cfg = readBridgeConfig(configPath);
    const allowed = autoApproveClients(cfg);
    if (allowed !== null && !allowed.includes(client)) {
      recordApprovalAudit({ ...auditBase, decision: "needs_approval_client_not_auto_allowed" }, configPath);
      return needsApprovalPayload(args.summary, mode, client,
        `Auto-approve is on, but "${client}" is not in your auto-approve client list, so this post needs your approval first.`);
    }
    const cap = autoDailyCap(cfg);
    const used = autoUsedToday(cfg);
    if (used >= cap) {
      recordApprovalAudit({ ...auditBase, decision: "needs_approval_daily_cap_reached" }, configPath);
      return needsApprovalPayload(args.summary, mode, client,
        `Auto-approve daily cap reached (${used}/${cap} today), so this post needs your approval first.`);
    }
    recordApprovalAudit({ ...auditBase, decision: "auto_approved" }, configPath);
    return null;
  }
  recordApprovalAudit({ ...auditBase, decision: "needs_approval" }, configPath);
  return needsApprovalPayload(args.summary, mode, client);
}

function needsApprovalPayload(
  summary: DraftSummary,
  mode: ApprovalMode,
  client: string,
  reason?: string,
): NeedsApprovalPayload {
  const card = buildDraftCard(summary);
  const instruction =
    (reason ? reason + " " : "") +
    (mode === "draft" || reason
      ? "Nothing was published. The user chose Draft mode: show them the draft_card text verbatim, exactly as written " +
        "(do not rewrite the caption or hashtags), and ask them to reply Approve, Edit or Cancel. " +
        "Only if they approve this exact draft, tell them to open the bridge app and click Approve & publish on it (section 3). " +
        "Approval can ONLY happen in the app — re-calling this tool with user_approved:true or approval_id cannot approve or publish it. " +
        "If they ask for edits, make the edits and show the new draft."
      : "Nothing was published. The user chose Ask-every-time mode: show them this exact post (media, caption, " +
        "hashtags, account and publish time from the draft summary) and ask for their approval. " +
        "Only after they approve, tell them to open the bridge app and click Approve & publish on this exact draft (section 3). Approval can ONLY happen in the app — re-calling this tool with user_approved:true or approval_id cannot approve or publish it.");
  return {
    ok: false,
    posted: false,
    needs_approval: true,
    approval_mode: mode,
    ...(reason ? { approval_reason: reason } : {}),
    client,
    draft: summary,
    summary: card,
    draft_card: card,
    instruction,
    instruction_for_ai: instruction,
    host_app_note: HOST_APP_ALLOW_CARD_NOTE,
  };
}

/**
 * Approval-mode wording for MCP server instructions / tool
 * descriptions. Reads the mode at call time, so relay requests
 * (fresh server per request) and newly launched local servers
 * describe the current mode; enforcement itself fresh-reads on
 * every posting call regardless.
 */
export function approvalInstructions(configPath: string = configJsonPath()): string {
  const mode = getApprovalMode(configPath);
  const base =
    `Bridge approval mode is currently "${mode}" (the user can change it any time in the bridge app; ` +
    "bridge_status reports the current mode). ";
  const perMode =
    mode === "auto"
      ? "The user consented to auto-approve for allowed clients up to a daily cap, so posting tools may publish directly. " +
        "If a call returns needs_approval (client not allowed or daily cap reached), show that draft and get approval like ask mode. " +
        "Still show the user what you posted afterwards. "
      : mode === "draft"
        ? "Before publishing, call the posting tool WITHOUT user_approved first: it returns a clean draft card " +
          "and publishes nothing. Show that card to the user verbatim, and only after they approve it, " +
          "tell the user to click Approve & publish on that draft in the bridge app (section 3) — approval only happens in the app, never by re-calling a tool. "
        : "Before publishing, show the user the exact media, caption, hashtags, account and time, and only " +
          "tell the user to click Approve & publish on that draft in the bridge app (section 3) — approval only happens in the app, never by re-calling a tool. " +
          "Calling it without user_approved:true publishes nothing and returns a needs_approval draft summary (with approval_id) to show them. ";
  return base + perMode + HOST_APP_ALLOW_CARD_NOTE;
}

// ---------------------------------------------------------------------------
// Per-client auto-approve policy, daily cap, audit log
// ---------------------------------------------------------------------------

/** Clients the GUI offers as auto-approve checkboxes. */
export const AUTO_CLIENT_OPTIONS = [
  "claude-code", "codex", "vscode", "cursor", "claude-desktop",
  "gemini-cli", "windsurf", "lm-studio", "open-webui", "goose",
  "claude-web", "chatgpt-web", "gemini-web",
] as const;

const CLIENT_ALIASES: Record<string, string> = {
  "claude-ai": "claude-web",
  "claude": "claude-web",
  "chatgpt": "chatgpt-web",
  "openai-chatgpt": "chatgpt-web",
  "gemini": "gemini-web",
  "google-gemini": "gemini-web",
  "visual-studio-code": "vscode",
  "code": "vscode",
  "copilot": "vscode",
  "github-copilot": "vscode",
  "lmstudio": "lm-studio",
  "openwebui": "open-webui",
  "codex-mcp-client": "codex",
  "claude-code-cli": "claude-code",
};

/**
 * Normalise a calling client's identity to a stable key. Identity
 * comes from MCP clientInfo (local/HTTP), the relay client record
 * name (web AIs), or "dashboard". It is a policy label, not a
 * credential: a local program could claim another name, which is why
 * auto-approve still needs consent + a daily cap + audit.
 */
export function normalizeClientKey(raw: unknown): string {
  const key = String(raw ?? "")
    .trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!key) return "unknown-mcp-client";
  return CLIENT_ALIASES[key] ?? key;
}

function autoApproveClients(cfg: Record<string, unknown>): string[] | null {
  if (!Array.isArray(cfg.auto_approve_clients)) return null; // legacy: all
  return [...new Set(cfg.auto_approve_clients.map(normalizeClientKey))];
}

export const DEFAULT_AUTO_DAILY_CAP = 10;

function autoDailyCap(cfg: Record<string, unknown>): number {
  const n = Number(cfg.auto_daily_cap);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : DEFAULT_AUTO_DAILY_CAP;
}

export interface ApprovalAuditEntry {
  time: string;
  client: string;
  kind: string;
  account_username?: string;
  mode?: string;
  decision: string;
  media_sha256?: string;
  media_id?: string;
  detail?: string;
}

const AUDIT_CAP = 200;

function auditEntries(cfg: Record<string, unknown>): ApprovalAuditEntry[] {
  return Array.isArray(cfg.approval_audit)
    ? (cfg.approval_audit as ApprovalAuditEntry[]).filter((e) => e && typeof e === "object")
    : [];
}

function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function autoUsedToday(cfg: Record<string, unknown>, now = new Date()): number {
  const today = localDateKey(now);
  return auditEntries(cfg).filter(
    (e) => e.decision === "auto_approved" &&
      typeof e.time === "string" && localDateKey(new Date(e.time)) === today,
  ).length;
}

/** Append one audit entry (best effort: audit must never block a post decision path it is recording — failures are swallowed). */
export function recordApprovalAudit(
  entry: Omit<ApprovalAuditEntry, "time"> & { time?: string },
  configPath: string = configJsonPath(),
): void {
  try {
    const cfg = readBridgeConfig(configPath, { strict: true });
    const entries = auditEntries(cfg);
    entries.push({
      time: entry.time ?? new Date().toISOString(),
      client: normalizeClientKey(entry.client),
      kind: String(entry.kind ?? "").slice(0, 40),
      ...(entry.account_username ? { account_username: String(entry.account_username).slice(0, 64) } : {}),
      ...(entry.mode ? { mode: entry.mode } : {}),
      decision: String(entry.decision).slice(0, 64),
      ...(entry.media_sha256 ? { media_sha256: entry.media_sha256 } : {}),
      ...(entry.media_id ? { media_id: String(entry.media_id).slice(0, 64) } : {}),
      ...(entry.detail ? { detail: String(entry.detail).slice(0, 200) } : {}),
    });
    cfg.approval_audit = entries.slice(-AUDIT_CAP);
    writeBridgeConfigAtomic(configPath, cfg);
  } catch { /* config unreadable: the gate's own strict paths surface that */ }
}

export function getApprovalAudit(
  configPath: string = configJsonPath(),
  limit = 20,
): ApprovalAuditEntry[] {
  return auditEntries(readBridgeConfig(configPath)).slice(-limit).reverse();
}

export type SetApprovalPolicyResult =
  | ({ ok: true } & ApprovalModeStatus)
  | { ok: false; error: string };

/**
 * Save the per-client auto-approve policy. Saving makes the client
 * list explicit (empty list = no client auto-approves). If auto mode
 * is currently on, fresh consent is required, same as turning it on.
 */
export function setApprovalPolicy(
  policy: { clients?: unknown; dailyCap?: unknown },
  opts: { consent?: unknown; configPath?: string } = {},
): SetApprovalPolicyResult {
  const configPath = opts.configPath ?? configJsonPath();
  if (!Array.isArray(policy.clients)) {
    return { ok: false, error: "Choose which clients may auto-approve (a list, possibly empty). Nothing was changed." };
  }
  const clients = [...new Set(policy.clients.map(normalizeClientKey))]
    .filter((c) => c !== "unknown-mcp-client");
  const cap = Number(policy.dailyCap);
  if (!Number.isInteger(cap) || cap < 1 || cap > 100) {
    return { ok: false, error: "Daily auto-approve cap must be a whole number from 1 to 100. Nothing was changed." };
  }
  if (getApprovalMode(configPath) === "auto" && opts.consent !== true) {
    return {
      ok: false,
      error: "Auto-approve is on: confirm you understand the selected clients can publish without asking (up to the daily cap), then save again. Nothing was changed.",
    };
  }
  const cfg = readBridgeConfig(configPath, { strict: true });
  cfg.auto_approve_clients = clients;
  cfg.auto_daily_cap = cap;
  writeBridgeConfigAtomic(configPath, cfg);
  return { ok: true, ...approvalModeStatus(configPath) };
}

// ---------------------------------------------------------------------------
// Exact-bytes approval snapshots
// ---------------------------------------------------------------------------

export const APPROVAL_TTL_MS = 30 * 60_000;

export interface PendingApproval {
  approval_id: string;
  created_at: string;
  expires_at: string;
  client: string;
  /** Exact `account` argument of the draft call ("" = default account). */
  request_account: string;
  summary: DraftSummary;
  /** Snapshot copy of local media (exact bytes), or null for URL media. */
  snapshot_file: string | null;
  snapshot_cover: string | null;
  media_sha256: string | null;
  cover_sha256: string | null;
  /** For URL media: hash of the URL string (bytes are fetched by Meta, not us). */
  media_url_hash: string | null;
}

export function sha256OfString(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function isUrlLike(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function snapshotDir(configPath: string, id: string): string {
  return join(dirname(configPath), "approved-media", id);
}

function pendingApprovals(cfg: Record<string, unknown>): PendingApproval[] {
  return Array.isArray(cfg.approval_pending)
    ? (cfg.approval_pending as PendingApproval[]).filter(
        (e) => e && typeof e === "object" && typeof e.approval_id === "string",
      )
    : [];
}

function prunePending(cfg: Record<string, unknown>, configPath: string, now: number): PendingApproval[] {
  const kept: PendingApproval[] = [];
  for (const e of pendingApprovals(cfg)) {
    if (Date.parse(e.expires_at) > now) kept.push(e);
    else {
      try { rmSync(snapshotDir(configPath, e.approval_id), { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
  return kept.slice(-20);
}

async function snapshotOne(
  source: string | undefined,
  dir: string,
  base: string,
): Promise<{ path: string | null; sha256: string | null; urlHash: string | null }> {
  if (!source) return { path: null, sha256: null, urlHash: null };
  if (isUrlLike(source)) return { path: null, sha256: null, urlHash: sha256OfString(source) };
  if (!existsSync(source) || !statSync(source).isFile()) {
    return { path: null, sha256: null, urlHash: null };
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = join(dir, `${base}${extname(source).toLowerCase()}`);
  copyFileSync(source, dest);
  return { path: dest, sha256: await sha256OfFile(dest), urlHash: null };
}

/**
 * Snapshot a draft's local media and record the pending approval.
 * Returns the record to hand back as approval_id + hashes.
 */
export async function createPendingApproval(
  summary: DraftSummary,
  opts: { client?: string; requestAccount?: string; configPath?: string; nowFn?: () => number } = {},
): Promise<PendingApproval> {
  const configPath = opts.configPath ?? configJsonPath();
  const now = (opts.nowFn ?? Date.now)();
  const id = `appr_${randomBytes(12).toString("hex")}`;
  const dir = snapshotDir(configPath, id);
  const media = await snapshotOne(summary.file, dir, "media");
  const cover = await snapshotOne(summary.cover, dir, "cover");
  const record: PendingApproval = {
    approval_id: id,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + APPROVAL_TTL_MS).toISOString(),
    client: normalizeClientKey(opts.client),
    request_account: opts.requestAccount ?? "",
    summary,
    snapshot_file: media.path,
    snapshot_cover: cover.path,
    media_sha256: media.sha256,
    cover_sha256: cover.sha256,
    media_url_hash: media.urlHash,
  };
  const cfg = readBridgeConfig(configPath, { strict: true });
  cfg.approval_pending = [...prunePending(cfg, configPath, now), record].slice(-20);
  writeBridgeConfigAtomic(configPath, cfg);
  return record;
}

/** Transient exact-bytes copy for an auto/trusted publish (not a pending approval). */
export async function snapshotMediaForPublish(
  file: string,
  cover: string | undefined,
  opts: { configPath?: string } = {},
): Promise<{
  file: string; cover?: string; mediaSha256?: string; coverSha256?: string;
  snapshotDirPath: string | null; cleanup: () => void;
}> {
  const configPath = opts.configPath ?? configJsonPath();
  const id = `pub_${randomBytes(12).toString("hex")}`;
  const dir = snapshotDir(configPath, id);
  const media = await snapshotOne(file, dir, "media");
  const cov = await snapshotOne(cover, dir, "cover");
  const made = Boolean(media.path || cov.path);
  return {
    file: media.path ?? file,
    cover: cov.path ?? cover,
    mediaSha256: media.sha256 ?? undefined,
    coverSha256: cov.sha256 ?? undefined,
    snapshotDirPath: made ? dir : null,
    cleanup: () => {
      if (made) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    },
  };
}

export function listPendingApprovals(
  configPath: string = configJsonPath(),
): PendingApproval[] {
  const cfg = readBridgeConfig(configPath);
  const now = Date.now();
  return pendingApprovals(cfg).filter((e) => Date.parse(e.expires_at) > now);
}

function summariesMatch(a: DraftSummary, b: DraftSummary): boolean {
  const normTags = (t: string[]) => t.map((h) => h.replace(/^#/, "").toLowerCase()).sort().join(",");
  return (
    a.kind === b.kind &&
    (!a.account_id || !b.account_id || a.account_id === b.account_id) &&
    a.file === b.file &&
    (a.cover ?? "") === (b.cover ?? "") &&
    a.caption === b.caption &&
    normTags(a.hashtags) === normTags(b.hashtags) &&
    (a.publish_at ?? "") === (b.publish_at ?? "") &&
    (a.comments_enabled ?? true) === (b.comments_enabled ?? true) &&
    Boolean(a.cross_post_facebook) === Boolean(b.cross_post_facebook) &&
    (a.media_kind ?? "") === (b.media_kind ?? "")
  );
}

export type ConsumeApprovalResult =
  | {
      ok: true;
      record: PendingApproval;
      /** Publish from these (snapshot copies for local media). */
      file: string;
      cover?: string;
      cleanup: () => void;
    }
  | { ok: false; error: string };

/**
 * Consume a pending approval for an approved re-call: the arguments
 * must match the approved draft exactly and the snapshot bytes must
 * still hash to the recorded SHA-256. The record is removed either
 * way once presented (one approval, one publish attempt).
 */
export async function consumePendingApproval(
  approvalId: string,
  summary: DraftSummary,
  opts: { configPath?: string; nowFn?: () => number; requestAccount?: string } = {},
): Promise<ConsumeApprovalResult> {
  const configPath = opts.configPath ?? configJsonPath();
  const now = (opts.nowFn ?? Date.now)();
  const cfg = readBridgeConfig(configPath, { strict: true });
  const pending = prunePending(cfg, configPath, now);
  const record = pending.find((e) => e.approval_id === approvalId);
  cfg.approval_pending = pending.filter((e) => e.approval_id !== approvalId);
  writeBridgeConfigAtomic(configPath, cfg);
  const cleanup = () => {
    try { rmSync(snapshotDir(configPath, approvalId), { recursive: true, force: true }); } catch { /* best effort */ }
  };
  if (!record) {
    cleanup();
    return {
      ok: false,
      error: "That approval_id is unknown or expired (approvals last 30 minutes). Nothing was published — call the tool again without user_approved to get a fresh draft, show it to the user, and only then re-call with the new approval_id.",
    };
  }
  if ((record.request_account ?? "") !== (opts.requestAccount ?? "") || !summariesMatch(record.summary, summary)) {
    cleanup();
    return {
      ok: false,
      error: "The approved re-call does not match the draft the user approved (media, caption, hashtags, account or time changed). Nothing was published — show the user a fresh draft and get approval for that exact post.",
    };
  }
  if (record.snapshot_file) {
    const actual = existsSync(record.snapshot_file)
      ? await sha256OfFile(record.snapshot_file).catch(() => null)
      : null;
    if (!actual || actual !== record.media_sha256) {
      cleanup();
      return {
        ok: false,
        error: "The approved media snapshot is missing or its bytes changed (SHA-256 mismatch). Nothing was published — get a fresh draft approved.",
      };
    }
  }
  if (record.snapshot_cover && record.cover_sha256) {
    const actual = existsSync(record.snapshot_cover)
      ? await sha256OfFile(record.snapshot_cover).catch(() => null)
      : null;
    if (!actual || actual !== record.cover_sha256) {
      cleanup();
      return {
        ok: false,
        error: "The approved cover snapshot is missing or its bytes changed (SHA-256 mismatch). Nothing was published — get a fresh draft approved.",
      };
    }
  }
  return {
    ok: true,
    record,
    file: record.snapshot_file ?? record.summary.file,
    cover: record.snapshot_cover ?? record.summary.cover,
    cleanup,
  };
}

/** Deny/remove a pending approval (GUI). Returns true if it existed. */
export function denyPendingApproval(
  approvalId: string,
  opts: { configPath?: string; client?: string } = {},
): boolean {
  const configPath = opts.configPath ?? configJsonPath();
  const cfg = readBridgeConfig(configPath, { strict: true });
  const pending = pendingApprovals(cfg);
  const record = pending.find((e) => e.approval_id === approvalId);
  if (!record) return false;
  cfg.approval_pending = pending.filter((e) => e.approval_id !== approvalId);
  writeBridgeConfigAtomic(configPath, cfg);
  try { rmSync(snapshotDir(configPath, approvalId), { recursive: true, force: true }); } catch { /* best effort */ }
  recordApprovalAudit({
    client: opts.client ?? "dashboard",
    kind: record.summary.kind,
    account_username: record.summary.account_username,
    decision: "approval_denied",
    media_sha256: record.media_sha256 ?? undefined,
  }, configPath);
  return true;
}

// ---------------------------------------------------------------------------
// Pending GUI actions (confirm:true tools): an AI can REQUEST, only the
// user clicking Approve in the bridge app executes. MCP confirm:true
// alone changes nothing (prompt-injected AI cannot self-confirm).
// ---------------------------------------------------------------------------
export interface PendingGuiAction {
  action_id: string; type: "set_startup_mode" | "set_default_account";
  value: string; label: string; client: string;
  created_at: string; expires_at: string;
}
export function createPendingGuiAction(type: PendingGuiAction["type"], value: string, label: string, opts:{client?:string;configPath?:string}={}): PendingGuiAction {
  const configPath = opts.configPath ?? configJsonPath();
  const now = Date.now();
  const rec: PendingGuiAction = { action_id: `act_${randomBytes(12).toString("hex")}`, type, value, label,
    client: normalizeClientKey(opts.client), created_at: new Date(now).toISOString(),
    expires_at: new Date(now + APPROVAL_TTL_MS).toISOString() };
  const cfg = readBridgeConfig(configPath, { strict: true });
  const kept = (Array.isArray(cfg.pending_gui_actions) ? cfg.pending_gui_actions as PendingGuiAction[] : [])
    .filter((e) => e && Date.parse(e.expires_at) > now && !(e.type===type && e.value===value));
  cfg.pending_gui_actions = [...kept, rec].slice(-10);
  writeBridgeConfigAtomic(configPath, cfg);
  return rec;
}
export function listPendingGuiActions(configPath: string = configJsonPath()): PendingGuiAction[] {
  const cfg = readBridgeConfig(configPath); const now = Date.now();
  return (Array.isArray(cfg.pending_gui_actions) ? cfg.pending_gui_actions as PendingGuiAction[] : [])
    .filter((e) => e && Date.parse(e.expires_at) > now);
}
export function consumePendingGuiAction(actionId: string, configPath: string = configJsonPath()): PendingGuiAction | null {
  const cfg = readBridgeConfig(configPath, { strict: true });
  const list = Array.isArray(cfg.pending_gui_actions) ? cfg.pending_gui_actions as PendingGuiAction[] : [];
  const rec = list.find((e) => e.action_id === actionId && Date.parse(e.expires_at) > Date.now()) ?? null;
  cfg.pending_gui_actions = list.filter((e) => e.action_id !== actionId);
  writeBridgeConfigAtomic(configPath, cfg);
  return rec;
}
