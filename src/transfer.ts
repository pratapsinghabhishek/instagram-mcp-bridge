/**
 * transfer.ts — "transfer access to another AI", with a human gate.
 *
 * SECURITY RULE (the whole point of this module): the MCP tool
 * `transfer_access` NEVER executes a transfer by itself — not even
 * with confirm=true. A confirm flag can be produced by a
 * prompt-injected AI just as easily as by the user, so the tool only
 * creates a PENDING request persisted in config.json (10-minute
 * expiry). The transfer happens only when the user clicks Approve
 * in the bridge app GUI (a session-token-authenticated local page
 * the AI cannot reach). Deny, expiry and approval are all audit
 * logged in config.json (time, target, result — never a token).
 *
 * revoke_old: the tool arg is only a REQUEST shown in the GUI. Old
 * access is removed only if the user ticks the box in the GUI
 * approval; the GUI choice overrides the tool arg in both
 * directions (unticked = keep old access, whatever the AI asked).
 *
 * On approve:
 *  - local target  → addAiClient() writes the bridge entry into that
 *    tool's config (existing backup/merge logic), and the result
 *    carries a prompt to paste into the target AI.
 *  - web target    → the relay is enabled (existing relay logic) and
 *    the result carries the personal Server URL + step prompt for
 *    that web AI. The user still approves the web AI's connection
 *    in the GUI when it first connects (relay approval card).
 *  - revoke_old (GUI-ticked only): local → the bridge entry is
 *    removed from every OTHER connected local client; web → other
 *    connected web AIs are revoked via the relay when they can be
 *    identified by name, otherwise the result says so and revokes
 *    nothing (never guess-revoke).
 *
 * This module deliberately does not import relay.ts/tools.ts (relay
 * imports tools, tools imports this) — the GUI injects the
 * add/remove/relay operations as deps.
 */
import { randomBytes } from "node:crypto";
import { configJsonPath } from "./config.js";
import { readBridgeConfig, writeBridgeConfigAtomic } from "./power.js";
import type { BridgeCommand } from "./ai-clients.js";

export const LOCAL_TRANSFER_TARGETS = [
  "claude-code",
  "codex",
  "vscode",
  "cursor",
  "claude-desktop",
  "gemini-cli",
  "windsurf",
] as const;

export const WEB_TRANSFER_TARGETS = ["claude-web", "chatgpt-web", "gemini-web"] as const;

export const TRANSFER_TARGETS = [...LOCAL_TRANSFER_TARGETS, ...WEB_TRANSFER_TARGETS] as const;

export type TransferTarget = (typeof TRANSFER_TARGETS)[number];

export const TRANSFER_TARGET_NAMES: Record<TransferTarget, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  vscode: "VS Code / Copilot",
  cursor: "Cursor",
  "claude-desktop": "Claude Desktop",
  "gemini-cli": "Gemini CLI",
  windsurf: "Windsurf",
  "claude-web": "Claude.ai (web)",
  "chatgpt-web": "ChatGPT (web)",
  "gemini-web": "Gemini (web)",
};

export function isTransferTarget(v: unknown): v is TransferTarget {
  return typeof v === "string" && (TRANSFER_TARGETS as readonly string[]).includes(v);
}

export function transferTargetKind(target: TransferTarget): "local" | "web" {
  return (WEB_TRANSFER_TARGETS as readonly string[]).includes(target) ? "web" : "local";
}

export const TRANSFER_TTL_MS = 10 * 60_000;
const AUDIT_CAP = 50;

export interface PendingTransfer {
  id: string;
  target: TransferTarget;
  target_name: string;
  kind: "local" | "web";
  /** What the requesting AI asked for — the GUI tick decides, not this. */
  revoke_old_requested: boolean;
  created_at: string;
  expires_at: string;
}

export interface TransferAuditEntry {
  time: string;
  target: string;
  result: "requested" | "approved" | "denied" | "expired" | "failed" | "superseded";
  revoke_old?: boolean;
  detail?: string;
}

interface TransferOpts {
  configPath?: string;
  nowFn?: () => number;
}

function pathOf(opts: TransferOpts): string {
  return opts.configPath ?? configJsonPath();
}
function nowOf(opts: TransferOpts): number {
  return (opts.nowFn ?? Date.now)();
}

function audit(cfg: Record<string, unknown>, entry: TransferAuditEntry): void {
  const raw = Array.isArray(cfg.transfer_audit) ? cfg.transfer_audit : [];
  raw.push(entry);
  cfg.transfer_audit = raw.slice(-AUDIT_CAP);
}

function parsePending(raw: unknown): PendingTransfer | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.id !== "string" || !p.id || !isTransferTarget(p.target)) return null;
  const created = typeof p.created_at === "string" ? p.created_at : "";
  const expires = typeof p.expires_at === "string" ? p.expires_at : "";
  if (!created || !expires || Number.isNaN(Date.parse(expires))) return null;
  return {
    id: p.id,
    target: p.target,
    target_name: TRANSFER_TARGET_NAMES[p.target],
    kind: transferTargetKind(p.target),
    revoke_old_requested: p.revoke_old_requested === true,
    created_at: created,
    expires_at: expires,
  };
}

/**
 * The live pending request, or null. An expired request is removed
 * and audit-logged on first sight (lazy expiry — no timer needed,
 * and it works across processes).
 */
export function getPendingTransfer(opts: TransferOpts = {}): PendingTransfer | null {
  const configPath = pathOf(opts);
  const cfg = readBridgeConfig(configPath);
  const pending = parsePending(cfg.transfer_pending);
  if (!pending) return null;
  if (Date.parse(pending.expires_at) <= nowOf(opts)) {
    try {
      const strict = readBridgeConfig(configPath, { strict: true });
      // Only clear if it is still the same request (another process
      // may have replaced it between the two reads).
      if (parsePending(strict.transfer_pending)?.id === pending.id) {
        delete strict.transfer_pending;
        audit(strict, {
          time: new Date(nowOf(opts)).toISOString(),
          target: pending.target,
          result: "expired",
        });
        writeBridgeConfigAtomic(configPath, strict);
      }
    } catch { /* expiry cleanup is best-effort; the request is dead either way */ }
    return null;
  }
  return pending;
}

export function getTransferAudit(opts: TransferOpts = {}): TransferAuditEntry[] {
  const raw = readBridgeConfig(pathOf(opts)).transfer_audit;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is TransferAuditEntry =>
      Boolean(e) && typeof e === "object" &&
      typeof (e as TransferAuditEntry).time === "string" &&
      typeof (e as TransferAuditEntry).target === "string" &&
      typeof (e as TransferAuditEntry).result === "string",
  );
}

export interface CreateTransferResult {
  ok: boolean;
  executed: false;
  needs_gui_approval: true;
  pending: PendingTransfer;
  instruction_for_ai: string;
  error?: string;
}

/**
 * Create (or return the identical live) pending transfer request.
 * This is ALL the MCP tool is allowed to do — see the header.
 * `confirm` is accepted for symmetry with other tools and is
 * deliberately IGNORED: it can never bypass GUI approval.
 */
export function createTransferRequest(
  args: { target: TransferTarget; revoke_old?: boolean; confirm?: boolean },
  opts: TransferOpts = {},
): CreateTransferResult {
  if (!isTransferTarget(args.target)) {
    throw new Error(
      `Unknown transfer target "${String(args.target)}". Use one of: ${TRANSFER_TARGETS.join(", ")}.`,
    );
  }
  const configPath = pathOf(opts);
  const now = nowOf(opts);
  const existing = getPendingTransfer(opts);
  if (existing && existing.target === args.target) {
    // Idempotent re-ask for the same target: keep the original
    // request (and its expiry) instead of extending it forever.
    return pendingResult(existing);
  }
  const cfg = readBridgeConfig(configPath, { strict: true });
  if (existing) {
    audit(cfg, {
      time: new Date(now).toISOString(),
      target: existing.target,
      result: "superseded",
      detail: `Replaced by a new request for ${args.target} before it was decided.`,
    });
  }
  const pending: PendingTransfer = {
    id: randomBytes(12).toString("base64url"),
    target: args.target,
    target_name: TRANSFER_TARGET_NAMES[args.target],
    kind: transferTargetKind(args.target),
    revoke_old_requested: args.revoke_old === true,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + TRANSFER_TTL_MS).toISOString(),
  };
  cfg.transfer_pending = { ...pending };
  audit(cfg, {
    time: pending.created_at,
    target: pending.target,
    result: "requested",
    revoke_old: pending.revoke_old_requested,
  });
  writeBridgeConfigAtomic(configPath, cfg);
  return pendingResult(pending);
}

function pendingResult(pending: PendingTransfer): CreateTransferResult {
  return {
    ok: true,
    executed: false,
    needs_gui_approval: true,
    pending,
    instruction_for_ai:
      `Nothing has been transferred yet, and you cannot approve this yourself — not even with confirm=true. ` +
      `Tell the user: "I have requested Instagram Bridge access for ${pending.target_name}. ` +
      `Please open the Instagram Posting MCP Bridge app and click Approve on the transfer request ` +
      `(it expires in 10 minutes). You can also tick 'remove access from my other AIs' there if you want that." ` +
      `Only after the user says they approved it in the app should ${pending.target_name} be used for Instagram. ` +
      `Never claim the transfer is done before that.`,
  };
}

/** Deny the pending request (GUI only). Returns what was denied. */
export function denyTransfer(
  id: string | undefined,
  opts: TransferOpts = {},
): { ok: boolean; denied?: PendingTransfer; error?: string } {
  const pending = getPendingTransfer(opts);
  if (!pending) return { ok: false, error: "No transfer request is waiting (it may have expired)." };
  if (id && id !== pending.id) {
    return { ok: false, error: "That transfer request is no longer the waiting one — refresh the app and check the current request." };
  }
  const configPath = pathOf(opts);
  const cfg = readBridgeConfig(configPath, { strict: true });
  delete cfg.transfer_pending;
  audit(cfg, {
    time: new Date(nowOf(opts)).toISOString(),
    target: pending.target,
    result: "denied",
  });
  writeBridgeConfigAtomic(configPath, cfg);
  return { ok: true, denied: pending };
}

/* ---------------- prompts (no token ever) ---------------- */

const APPROVAL_RULE_TEXT =
  "Rules: before any posting or settings change, show me the exact media, caption, hashtags and account, " +
  "and only call the posting tool after I explicitly approve. Post to exactly one account — the default, " +
  "or the one I name. Never ask me for an Instagram token; it stays on my PC.";

/** MCP config snippet for a local target (what /api/ai-prompt returns). */
export function localConfigSnippet(target: TransferTarget, cmd: BridgeCommand): string {
  const entry = cmd.args?.length ? { command: cmd.command, args: cmd.args } : { command: cmd.command };
  if (target === "codex") {
    const lines = ["[mcp_servers.instagram-bridge]", `command = ${JSON.stringify(cmd.command)}`];
    if (cmd.args?.length) lines.push(`args = [${cmd.args.map((a) => JSON.stringify(a)).join(", ")}]`);
    return lines.join("\n");
  }
  const rootKey = target === "vscode" ? "servers" : "mcpServers";
  return JSON.stringify({ [rootKey]: { "instagram-bridge": entry } }, null, 2);
}

function webSteps(target: TransferTarget, serverUrl: string | null): string {
  const url = serverUrl ?? "<your Server URL — turn on Web AI access in the bridge app to get it>";
  switch (target) {
    case "claude-web":
      return `In Claude.ai: Settings → Connectors → Add custom connector, paste this Server URL: ${url} — then approve the connection in the Instagram Posting MCP Bridge app on my PC.`;
    case "chatgpt-web":
      return `In ChatGPT: Plugins / Connectors → Add custom MCP server, paste this Server URL: ${url} , choose OAuth — then approve the connection in the Instagram Posting MCP Bridge app on my PC.`;
    case "gemini-web":
      return `In Gemini on the web, if your account shows a custom MCP / connected-apps option (it is officially limited — US only, 18+, personal accounts, English — so it may not appear), paste this Server URL there: ${url} — then approve the connection in the Instagram Posting MCP Bridge app on my PC. If the option does not appear, use Claude.ai instead.`;
    default:
      return `Paste this Server URL into the web AI's custom MCP/connector settings: ${url} — then approve the connection in the bridge app.`;
  }
}

/**
 * Copy-paste prompt that instructs the TARGET AI to connect
 * (/api/ai-prompt). Local: config snippet. Web: Server URL steps.
 * Contains no Instagram token and no relay secret — the Server URL
 * is the personal-but-shareable-with-your-own-AI address, exactly
 * what the dashboard already shows for pasting.
 */
export function buildAiConnectPrompt(
  target: TransferTarget,
  opts: { bridgeCommand: BridgeCommand; serverUrl?: string | null },
): string {
  const name = TRANSFER_TARGET_NAMES[target];
  if (transferTargetKind(target) === "web") {
    return [
      `Please connect to my Instagram Posting MCP Bridge so you can post to my Instagram for me.`,
      webSteps(target, opts.serverUrl ?? null),
      `After I approve, call list_accounts to confirm you can see my account, and tell me which account is the default.`,
      APPROVAL_RULE_TEXT,
    ].join("\n\n");
  }
  return [
    `Please connect to my Instagram Posting MCP Bridge so you can post to my Instagram for me.`,
    `Add this MCP server to your config (merge it in — do not remove my other servers), then restart/reload so the tools load:\n\n${localConfigSnippet(target, opts.bridgeCommand)}`,
    `After restarting, call list_accounts to confirm you can see my account, and tell me which account is the default. The tools are: post_reel, post_feed_image, post_story, schedule_post, list_posts, get_post_insights, get_account_insights, update_post_settings, list_accounts, set_default_account, bridge_status.`,
    APPROVAL_RULE_TEXT,
  ].join("\n\n");
}

/** Prompt to paste into the target AI AFTER a GUI-approved transfer. */
export function buildTransferPrompt(
  target: TransferTarget,
  opts: { bridgeCommand: BridgeCommand; serverUrl?: string | null },
): string {
  const name = TRANSFER_TARGET_NAMES[target];
  if (transferTargetKind(target) === "web") {
    return [
      `Instagram Bridge access has been transferred to you (${name}).`,
      webSteps(target, opts.serverUrl ?? null),
      `Once connected, your Instagram tools are available (post_reel, post_feed_image, post_story, schedule_post, list_posts, insights, list_accounts and more). First call list_accounts and tell me which account is the default.`,
      APPROVAL_RULE_TEXT,
    ].join("\n\n");
  }
  return [
    `Instagram Bridge access has been transferred to you (${name}) — the bridge has already been added to your MCP config on this PC. Please restart/reload if your Instagram tools are not visible yet.`,
    `Your Instagram tools are available: post_reel, post_feed_image, post_story, schedule_post, list_posts, get_post_insights, get_account_insights, update_post_settings, list_accounts, set_default_account, bridge_status. First call list_accounts and tell me which account is the default.`,
    APPROVAL_RULE_TEXT,
  ].join("\n\n");
}

/* ---------------- approve (GUI only) ---------------- */

export interface TransferDeps {
  /** Add the bridge to a local client's config (addAiClient). */
  addLocal: (target: TransferTarget) => Promise<{ ok: boolean; message: string }>;
  /** Remove the bridge from a local client's config (removeAiClient). */
  removeLocal: (target: TransferTarget) => Promise<{ ok: boolean; message: string }>;
  /** Local client ids currently connected (listAiClients). */
  listConnectedLocal: () => string[];
  /** Ensure the web relay is enabled; returns the Server URL. */
  ensureWeb: () => Promise<{ serverUrl: string | null; warning?: string }>;
  /** Connected web AIs (relay listClients). */
  listWebClients: () => Promise<Array<{ id: string; client_name: string }>>;
  /** Revoke one connected web AI (relay revokeClient). */
  revokeWebClient: (clientRecordId: string) => Promise<void>;
  bridgeCommand: BridgeCommand;
}

export interface ApproveTransferResult {
  ok: boolean;
  target?: TransferTarget;
  target_name?: string;
  kind?: "local" | "web";
  /** Prompt to paste into the target AI. */
  prompt?: string;
  /** Web targets only: the personal Server URL. */
  server_url?: string | null;
  revoke_old_applied?: boolean;
  revoked?: string[];
  notes?: string[];
  error?: string;
}

/** Which web target a connected client's display name belongs to, if identifiable. */
export function webTargetForClientName(clientName: string): TransferTarget | null {
  const n = clientName.toLowerCase();
  if (n.includes("claude")) return "claude-web";
  if (n.includes("chatgpt") || n.includes("openai")) return "chatgpt-web";
  if (n.includes("gemini") || n.includes("google")) return "gemini-web";
  return null;
}

/**
 * Execute a pending transfer. GUI ONLY — this is never reachable
 * from an MCP tool. `revokeOld` is the GUI checkbox; it overrides
 * whatever the requesting AI asked for.
 */
export async function approveTransfer(
  id: string | undefined,
  args: { revokeOld: boolean },
  deps: TransferDeps,
  opts: TransferOpts = {},
): Promise<ApproveTransferResult> {
  const pending = getPendingTransfer(opts);
  if (!pending) {
    return { ok: false, error: "No transfer request is waiting (it may have expired — ask the AI to request again)." };
  }
  if (id && id !== pending.id) {
    return { ok: false, error: "That transfer request is no longer the waiting one — refresh the app and check the current request." };
  }
  const configPath = pathOf(opts);
  const notes: string[] = [];
  const revoked: string[] = [];
  let serverUrl: string | null = null;

  const fail = (error: string): ApproveTransferResult => {
    // Keep the pending request so the user can fix the problem and
    // approve again before it expires; audit the failure.
    try {
      const cfg = readBridgeConfig(configPath, { strict: true });
      audit(cfg, {
        time: new Date(nowOf(opts)).toISOString(),
        target: pending.target,
        result: "failed",
        revoke_old: args.revokeOld,
        detail: error.slice(0, 300),
      });
      writeBridgeConfigAtomic(configPath, cfg);
    } catch { /* audit is best-effort on the failure path */ }
    return { ok: false, target: pending.target, target_name: pending.target_name, kind: pending.kind, error };
  };

  try {
    if (pending.kind === "local") {
      const added = await deps.addLocal(pending.target);
      if (!added.ok) return fail(added.message || `Could not add the bridge to ${pending.target_name}.`);
      notes.push(added.message);
      if (args.revokeOld) {
        for (const other of deps.listConnectedLocal()) {
          if (other === pending.target || !isTransferTarget(other)) continue;
          try {
            const removed = await deps.removeLocal(other);
            if (removed.ok) revoked.push(TRANSFER_TARGET_NAMES[other]);
            else notes.push(`Could not remove access from ${TRANSFER_TARGET_NAMES[other]}: ${removed.message}`);
          } catch (e) {
            notes.push(`Could not remove access from ${TRANSFER_TARGET_NAMES[other]}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        if (revoked.length === 0) notes.push("No other local AI had bridge access, so nothing else was removed.");
      }
    } else {
      const web = await deps.ensureWeb();
      serverUrl = web.serverUrl;
      if (!serverUrl) return fail("Web AI access could not be turned on, so there is no Server URL to give the web AI. Nothing was transferred.");
      if (web.warning) notes.push(web.warning);
      notes.push(
        `Web AI access is on. Paste the Server URL into ${pending.target_name} (steps in the prompt below), ` +
        `then approve its connection here in the app when the approval card appears.`,
      );
      if (args.revokeOld) {
        let clients: Array<{ id: string; client_name: string }> = [];
        try {
          clients = await deps.listWebClients();
        } catch {
          notes.push("Could not load the connected web AIs, so none were revoked. You can revoke them in the Web AI section below.");
        }
        let unidentifiable = 0;
        for (const client of clients) {
          const owner = webTargetForClientName(client.client_name);
          if (!owner) { unidentifiable++; continue; }
          if (owner === pending.target) continue;
          try {
            await deps.revokeWebClient(client.id);
            revoked.push(client.client_name);
          } catch (e) {
            notes.push(`Could not revoke ${client.client_name}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        if (unidentifiable > 0) {
          notes.push(
            `${unidentifiable} connected web AI(s) could not be identified by name, so they were NOT revoked — ` +
            `check "Connected web AIs" in the Web AI section and revoke any you no longer want.`,
          );
        }
        if (clients.length > 0 && revoked.length === 0 && unidentifiable === 0) {
          notes.push("No other web AI was connected, so nothing else was revoked.");
        }
      }
    }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }

  const cfg = readBridgeConfig(configPath, { strict: true });
  if (parsePending(cfg.transfer_pending)?.id === pending.id) delete cfg.transfer_pending;
  audit(cfg, {
    time: new Date(nowOf(opts)).toISOString(),
    target: pending.target,
    result: "approved",
    revoke_old: args.revokeOld,
    ...(revoked.length ? { detail: `Revoked: ${revoked.join(", ")}`.slice(0, 300) } : {}),
  });
  writeBridgeConfigAtomic(configPath, cfg);

  return {
    ok: true,
    target: pending.target,
    target_name: pending.target_name,
    kind: pending.kind,
    prompt: buildTransferPrompt(pending.target, { bridgeCommand: deps.bridgeCommand, serverUrl }),
    ...(pending.kind === "web" ? { server_url: serverUrl } : {}),
    revoke_old_applied: args.revokeOld,
    revoked,
    notes,
  };
}
