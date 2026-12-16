/**
 * scheduled-stories.ts — local scheduled-story queue.
 *
 * WHY LOCAL: Meta's published_at scheduling (used by schedule_post
 * for reels/feed images in src/tools.ts) has no documented story
 * equivalent in this codebase's Graph API usage — story containers
 * (media_type=STORIES) publish immediately. Rather than gamble on
 * an undocumented published_at for stories, a scheduled story is
 * persisted here and published by whichever bridge process is
 * running when it comes due:
 *  - the GUI / desktop app process (ticker in src/gui.ts),
 *  - the web-AI relay loop (src/relay.ts ticks every poll cycle),
 *  - the local MCP server process (src/index.ts ticker),
 *  - the wake helper, which cannot post itself (it holds no token)
 *    but spawns the bridge when a story is due (src/wake.ts).
 * Honest limit, stated in every status/result: the PC must be ON
 * and a bridge process running (auto-start recommended) at the due
 * time. If the PC is off, the story stays pending and publishes
 * late when the bridge next runs — it is never silently dropped.
 *
 * Storage: `scheduled_stories` array in config.json (same atomic
 * write + preserve-every-key pattern as power/transfer). Local media
 * is snapshotted at approval/schedule time (GUI upload copy or the
 * approval snapshot copy) and its SHA-256 stored on the entry; the
 * executor re-hashes before publishing and refuses changed bytes.
 * URL media is referenced by URL (Meta fetches it at publish time).
 *
 * Approval: queueing goes through the approval gate in tools.ts;
 * execution does not re-ask — the approval covered this scheduled
 * story. Master power OFF pauses execution (stays pending).
 *
 * Crash safety: claiming flips pending -> publishing with a claim
 * id, re-read to verify the claim won (GUI + relay may tick at the
 * same moment). A story stuck in "publishing" for over 15 minutes
 * (process died mid-publish) is marked failed with "check
 * Instagram before retrying" instead of auto-retrying, so a story
 * can never be double-posted by recovery logic.
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { rmSync } from "node:fs";
import { configJsonPath } from "./config.js";
import { readBridgeConfig, writeBridgeConfigAtomic, isBridgeEnabled } from "./power.js";

export type ScheduledStoryStatus = "pending" | "publishing" | "published" | "failed" | "cancelled";

export interface ScheduledStory {
  id: string;
  file: string;
  media_kind: "image" | "video";
  caption: string;
  /** Account id or username reference (resolved again at publish time). */
  account?: string;
  account_username?: string;
  publish_at: string;
  cross_post_facebook?: boolean;
  status: ScheduledStoryStatus;
  created_at: string;
  attempts: number;
  claim_id?: string;
  claimed_at?: string;
  published_at_actual?: string;
  media_id?: string;
  dry_run?: boolean;
  last_error?: string;
  /** True when `file` is a bridge-owned copy (GUI upload / approval snapshot) that may be deleted after publishing. */
  owned_file?: boolean;
  /** SHA-256 of the exact local bytes approved for this story, when known. */
  media_sha256?: string;
}

const STALE_CLAIM_MS = 15 * 60_000;
const KEEP_FINISHED = 20;

interface QueueOpts {
  configPath?: string;
  nowFn?: () => number;
}

function pathOf(opts: QueueOpts): string {
  return opts.configPath ?? configJsonPath();
}
function nowOf(opts: QueueOpts): number {
  return (opts.nowFn ?? Date.now)();
}

function parseQueue(raw: unknown): ScheduledStory[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is ScheduledStory =>
      !!e && typeof e === "object" &&
      typeof (e as ScheduledStory).id === "string" &&
      typeof (e as ScheduledStory).file === "string" &&
      typeof (e as ScheduledStory).publish_at === "string" &&
      typeof (e as ScheduledStory).status === "string",
  );
}

/** All queued stories (fresh read), oldest due first. */
export function listScheduledStories(opts: QueueOpts = {}): ScheduledStory[] {
  const q = parseQueue(readBridgeConfig(pathOf(opts)).scheduled_stories);
  return q.sort((a, b) => a.publish_at.localeCompare(b.publish_at));
}

function saveQueue(configPath: string, queue: ScheduledStory[]): void {
  const cfg = readBridgeConfig(configPath, { strict: true });
  // Keep every pending/publishing entry; trim old finished ones.
  const active = queue.filter((s) => s.status === "pending" || s.status === "publishing");
  const finished = queue
    .filter((s) => s.status !== "pending" && s.status !== "publishing")
    .sort((a, b) => (b.published_at_actual ?? b.created_at).localeCompare(a.published_at_actual ?? a.created_at))
    .slice(0, KEEP_FINISHED);
  cfg.scheduled_stories = [...active, ...finished];
  writeBridgeConfigAtomic(configPath, cfg);
}

export function enqueueScheduledStory(
  input: {
    file: string;
    media_kind: "image" | "video";
    caption?: string;
    account?: string;
    account_username?: string;
    publish_at: string;
    owned_file?: boolean;
    media_sha256?: string;
    cross_post_facebook?: boolean;
  },
  opts: QueueOpts = {},
): ScheduledStory {
  const configPath = pathOf(opts);
  const entry: ScheduledStory = {
    id: `story_${randomBytes(8).toString("hex")}`,
    file: input.file,
    media_kind: input.media_kind,
    caption: input.caption ?? "",
    ...(input.account ? { account: input.account } : {}),
    ...(input.account_username ? { account_username: input.account_username } : {}),
    publish_at: new Date(input.publish_at).toISOString(),
    status: "pending",
    created_at: new Date(nowOf(opts)).toISOString(),
    attempts: 0,
    ...(input.owned_file ? { owned_file: true } : {}),
    ...(input.media_sha256 ? { media_sha256: input.media_sha256 } : {}),
    ...(input.cross_post_facebook ? { cross_post_facebook: true } : {}),
  };
  const queue = listScheduledStories(opts);
  queue.push(entry);
  saveQueue(configPath, queue);
  return entry;
}

/** Cancel a still-pending story. Returns the entry, or null if not cancellable. */
export function cancelScheduledStory(id: string, opts: QueueOpts = {}): ScheduledStory | null {
  const configPath = pathOf(opts);
  const queue = listScheduledStories(opts);
  const entry = queue.find((s) => s.id === id);
  if (!entry || entry.status !== "pending") return null;
  entry.status = "cancelled";
  saveQueue(configPath, queue);
  return entry;
}

export interface ScheduledStorySummary {
  pending: number;
  overdue: number;
  next_publish_at: string | null;
  note: string;
}

export const SCHEDULED_STORY_NOTE =
  "Scheduled stories are published by this bridge from a local queue (Meta does not schedule stories through this API), " +
  "so this PC must be ON and the bridge running (app open, auto-start, or web relay) at the due time. " +
  "If the PC is off, the story publishes late when the bridge next runs.";

export function scheduledStorySummary(opts: QueueOpts = {}): ScheduledStorySummary {
  const now = nowOf(opts);
  const pending = listScheduledStories(opts).filter((s) => s.status === "pending");
  return {
    pending: pending.length,
    overdue: pending.filter((s) => Date.parse(s.publish_at) <= now).length,
    next_publish_at: pending.length ? pending[0].publish_at : null,
    note: SCHEDULED_STORY_NOTE,
  };
}

/** True when a pending story is due (wake helper: spawn the bridge). */
export function hasDueScheduledStory(opts: QueueOpts = {}): boolean {
  const now = nowOf(opts);
  return listScheduledStories(opts).some(
    (s) => s.status === "pending" && Date.parse(s.publish_at) <= now,
  );
}

export type StoryPostFn = (args: {
  file: string;
  media_kind: "image" | "video";
  caption: string;
  account?: string;
  user_approved: true;
  _client?: string;
  _trusted_approval?: boolean;
  _media_sha256?: string;
  cross_post_facebook?: boolean;
}) => Promise<Record<string, unknown>>;

async function sha256OfLocalFile(path: string): Promise<string | null> {
  if (/^https?:\/\//i.test(path) || !existsSync(path)) return null;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export interface RunDueResult {
  ran: number;
  published: string[];
  failed: string[];
  skipped_reason?: "bridge_off" | "already_running" | "none_due";
}

// One executor per config path per process; cross-process claims
// are handled by the claim-id re-read below.
const running = new Set<string>();

/**
 * Publish every due pending story, oldest first. `postFn` is
 * injected (tools.postStoryCore) so this module stays light enough
 * for the wake helper to import the queue checks.
 */
export async function runDueScheduledStories(
  postFn: StoryPostFn,
  opts: QueueOpts & { onPublished?: (entry: ScheduledStory) => void } = {},
): Promise<RunDueResult> {
  const configPath = pathOf(opts);
  const result: RunDueResult = { ran: 0, published: [], failed: [] };
  if (running.has(configPath)) return { ...result, skipped_reason: "already_running" };
  if (!isBridgeEnabled(configPath)) return { ...result, skipped_reason: "bridge_off" };
  running.add(configPath);
  try {
    const now = nowOf(opts);
    // Recover stale claims first: died mid-publish -> failed, never
    // auto-retry (the story may already be live; double-post risk).
    let queue = listScheduledStories(opts);
    let recovered = false;
    for (const s of queue) {
      if (s.status === "publishing" && s.claimed_at && now - Date.parse(s.claimed_at) > STALE_CLAIM_MS) {
        s.status = "failed";
        s.last_error =
          "Publishing was interrupted (the bridge stopped mid-publish). The story may or may not be live — " +
          "check Instagram before posting it again. It was not retried automatically, to avoid a duplicate.";
        recovered = true;
      }
    }
    if (recovered) saveQueue(configPath, queue);

    for (;;) {
      queue = listScheduledStories(opts);
      const due = queue.find(
        (s) => s.status === "pending" && Date.parse(s.publish_at) <= nowOf(opts),
      );
      if (!due) break;
      if (!isBridgeEnabled(configPath)) {
        result.skipped_reason = "bridge_off";
        break;
      }
      // Claim, then re-read: if another process claimed it first,
      // its claim id wins and this process moves on.
      const claimId = randomBytes(8).toString("hex");
      due.status = "publishing";
      due.claim_id = claimId;
      due.claimed_at = new Date(nowOf(opts)).toISOString();
      due.attempts += 1;
      saveQueue(configPath, queue);
      const verify = listScheduledStories(opts).find((s) => s.id === due.id);
      if (!verify || verify.claim_id !== claimId || verify.status !== "publishing") continue;

      result.ran += 1;
      let outcome: Record<string, unknown>;
      try {
        // Exact bytes: refuse to publish a local file whose bytes no
        // longer match the hash recorded when it was approved.
        if (due.media_sha256) {
          const actual = await sha256OfLocalFile(due.file).catch(() => null);
          if (actual !== due.media_sha256) {
            throw new Error(
              "The scheduled story media is missing or its bytes changed since approval (SHA-256 mismatch), so it was NOT published. Schedule it again with the correct file.",
            );
          }
        }
        outcome = await postFn({
          file: due.file,
          media_kind: due.media_kind,
          caption: due.caption,
          account: due.account,
          user_approved: true, // approved when it was scheduled
          _client: "scheduled-story",
          _trusted_approval: true,
          _media_sha256: due.media_sha256,
          cross_post_facebook: Boolean(due.cross_post_facebook),
        });
      } catch (e) {
        outcome = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      const after = listScheduledStories(opts);
      const entry = after.find((s) => s.id === due.id);
      if (entry && entry.claim_id === claimId) {
        if (outcome.ok === true) {
          entry.status = "published";
          entry.published_at_actual = new Date(nowOf(opts)).toISOString();
          if (typeof outcome.media_id === "string") entry.media_id = outcome.media_id;
          if (outcome.dry_run === true) entry.dry_run = true;
          delete entry.last_error;
          result.published.push(entry.id);
          saveQueue(configPath, after);
          // Bridge-owned copy (GUI upload): its job is done.
          if (entry.owned_file) {
            try { rmSync(entry.file, { force: true }); } catch { /* best effort */ }
          }
          opts.onPublished?.(entry);
        } else {
          entry.status = "failed";
          entry.last_error =
            typeof outcome.error === "string" ? outcome.error : "Publishing the scheduled story failed.";
          result.failed.push(entry.id);
          saveQueue(configPath, after);
        }
      }
    }
    if (result.ran === 0 && !result.skipped_reason) result.skipped_reason = "none_due";
    return result;
  } finally {
    running.delete(configPath);
  }
}

/**
 * Periodic executor for long-lived bridge processes (GUI/desktop,
 * MCP server). Ticks immediately, then every intervalMs. The timer
 * is unref'd — it never keeps a process alive by itself.
 */
export function startScheduledStoryTicker(
  postFn: StoryPostFn,
  opts: QueueOpts & {
    intervalMs?: number;
    onPublished?: (entry: ScheduledStory) => void;
    log?: (msg: string) => void;
  } = {},
): () => void {
  const tick = () => {
    void runDueScheduledStories(postFn, opts)
      .then((r) => {
        if (r.published.length) {
          opts.log?.(`[instagram-mcp-bridge] Published ${r.published.length} scheduled stor${r.published.length === 1 ? "y" : "ies"}.`);
        }
        if (r.failed.length) {
          opts.log?.(`[instagram-mcp-bridge] ${r.failed.length} scheduled stor${r.failed.length === 1 ? "y" : "ies"} failed to publish — open the dashboard to see why.`);
        }
      })
      .catch(() => { /* queue read/write hiccup: next tick retries */ });
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs ?? 30_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
