/**
 * tools.ts — the 14 MCP tools: 8 posting / reading tools +
 * request_uninstall + set_startup_mode + list_accounts +
 * set_default_account + bridge_status + transfer_access.
 *
 * MASTER POWER (src/power.ts): every tool goes through the wrapper
 * in registerTools, which fresh-reads `bridge_enabled` from
 * config.json on each call. When OFF, all tools are refused except
 * list_accounts and bridge_status, so an AI can still explain the
 * state instead of failing mysteriously.
 *
 * TRANSFER (src/transfer.ts): transfer_access never executes — it
 * only creates a pending request the user approves in the app GUI.
 *
 * APPROVAL MODES (src/approval.ts): config approval_mode ask (default)
 * / draft / auto, fresh-read on every posting call. In ask/draft a
 * posting tool called without user_approved:true publishes NOTHING and
 * returns { needs_approval:true, draft summary, instruction } — the AI
 * shows the exact post (draft mode: the clean draft card verbatim) and
 * re-calls with user_approved:true only after the user approves. In
 * auto (explicit user consent in the app) posting tools publish
 * directly. This is the bridge's own approval only: the host AI app's
 * allow/permission card (e.g. Muse's) is separate and not controlled
 * by the bridge. GUI posting passes user_approved:true because the
 * user's confirm click in the dashboard IS the approval.
 *
 * The same rule applies to set_startup_mode and set_default_account:
 * they never switch silently. A call with confirm=false only returns
 * a Yes/No prompt; only confirm=true (after the user said Yes) changes
 * anything.
 *
 * ANNOTATIONS: read tools carry readOnlyHint:true and every
 * posting/settings tool readOnlyHint:false, so web MCP clients
 * (ChatGPT/Claude/Gemini) classify read vs write correctly — some
 * only allow write tools, or ask extra confirmation, based on this.
 *
 * ACCOUNTS: every posting / reading tool takes an optional `account`
 * (account id or username from list_accounts). Omitted → the default
 * account. The account is resolved BEFORE any other check, so an
 * unknown account (or no default) fails with a clear error and no
 * Instagram call is ever made. A post goes to exactly ONE account —
 * never to all of them.
 *
 * VIDEO JUDGING IS NOT IN V1: these tools check size / duration /
 * ratio / caption length only. Checking subtitles, titles, audio gaps
 * or visual quality is a separate project.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { config } from "./config.js";
import { resolveAccount, listAccountsPublic, getDefaultAccountId, requestDefaultAccountChange, publicAccount, canCallLiveFor, type Account } from "./accounts.js";
import { checkVideo, checkImage, checkCaption, checkPublishAt, mergeResults, isUrl } from "./validate.js";
import {
  resolveMediaUrl,
  createContainer,
  createResumableContainer,
  uploadResumableVideo,
  ResumableUploadError,
  publishContainer,
  waitForContainer,
  listMedia,
  accountInsights,
  mediaInsights,
  updateMedia,
  crossPostToFacebookPage,
  dryRunNote,
  fakeId,
} from "./instagram.js";
import { resolveMediaUrlWithUpload, deleteTempUpload, tempUploadAvailable, type TempUpload } from "./temp-upload.js";
import { createUninstallRequest, UNINSTALL_TOKEN_TTL_MS } from "./uninstall.js";
import { requestStartupModeChange } from "./startup.js";
import { isBridgeEnabled, bridgePowerStatus, BRIDGE_OFF_ERROR } from "./power.js";
import { createTransferRequest, TRANSFER_TARGETS } from "./transfer.js";
import {
  approvalGate, approvalInstructions, approvalModeStatus, getApprovalMode,
  HOST_APP_ALLOW_CARD_NOTE, normalizeClientKey, recordApprovalAudit,
  createPendingApproval, consumePendingApproval, snapshotMediaForPublish, createPendingGuiAction,
  type DraftSummary,
} from "./approval.js";
import {
  enqueueScheduledStory, scheduledStorySummary, SCHEDULED_STORY_NOTE,
} from "./scheduled-stories.js";
import { extOf } from "./validate.js";
import { sanitizeForOutput } from "./sanitize.js";

export const TOOL_NAMES = [
  "post_reel",
  "post_feed_image",
  "post_story",
  "schedule_post",
  "list_posts",
  "get_post_insights",
  "get_account_insights",
  "update_post_settings",
  "request_uninstall",
  "set_startup_mode",
  "list_accounts",
  "set_default_account",
  "bridge_status",
  "transfer_access",
] as const;

/** Tools that stay available while the master switch is OFF. */
const ALLOWED_WHEN_OFF = new Set<string>(["list_accounts", "bridge_status"]);

type Ctx = {
  poke: () => void;
  /** Calling client identity, or a resolver (MCP clientInfo is known only after initialize). */
  client?: string | (() => string | undefined);
};
/** Approval wording for tool descriptions, with the mode at registration time. */
function approvalDesc(): string {
  const mode = getApprovalMode();
  return (
    `Bridge approval mode is currently "${mode}" (fresh-read on every call; bridge_status reports the current mode). ` +
    (mode === "auto"
      ? "The user consented to auto-approve, so this publishes directly. "
      : "Calling this publishes NOTHING and returns needs_approval with a draft summary to show the user; " +
        "only the user can approve it, by clicking Approve & publish in the bridge app — re-calling this tool can never approve it. ") +
    "This is the bridge's own approval only — the host AI app's allow card is separate and not controlled by the bridge."
  );
}
const USER_APPROVED_DESC =
  "Ignored over MCP: approval happens ONLY in the bridge app, where the user clicks Approve & publish on the exact draft. " +
  "In ask/draft mode a posting call publishes nothing and returns a needs_approval draft to show the user; " +
  "setting this true (or re-calling) can never approve or publish it. In auto mode allowed clients publish directly under the daily cap.";
const APPROVAL_ID_DESC =
  "Do not send this: an approval_id presented over MCP is refused. The pending draft is approved only by the user's " +
  "Approve & publish click in the bridge app, which binds the publish to the exact media bytes and arguments shown.";

function ok(payload: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text" as const, text: JSON.stringify(sanitizeForOutput(payload, new WeakSet(), true), null, 2) }] };
}
function fail(message: string, details?: unknown): { content: { type: "text"; text: string }[] } {
  return ok({ ok: false, error: message, ...(details ? { details } : {}) });
}

function fullCaption(caption: string, hashtags: string[]): string {
  const tags = hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`));
  return [caption.trim(), tags.join(" ")].filter(Boolean).join("\n\n");
}

/**
 * Local file -> public URL, invisibly: a URL or IG_PUBLIC_BASE_URL
 * file passes through; a local file is temp-uploaded to the backend
 * (ticket from connect time) and deleted after posting. In dry-run
 * nothing is uploaded — a placeholder URL simulates the flow, so a
 * local-file dry-run test works single-go instead of failing.
 */
async function mediaUrlOrError(
  fileOrUrl: string,
  label: string,
  account: Account,
): Promise<{ url?: string; upload?: TempUpload; error?: string }> {
  if (!canCallLiveFor(account)) {
    const direct = resolveMediaUrl(fileOrUrl);
    return { url: direct ?? `https://temp-upload.invalid/dry-run/${encodeURIComponent(label.toLowerCase())}` };
  }
  const r = await resolveMediaUrlWithUpload(fileOrUrl, label);
  if (r.error || !r.upload) return { error: r.error ?? `Could not resolve ${label}.` };
  return { url: r.upload.url, upload: r.upload };
}

/** True when this is a local file with no public URL — resumable-upload territory for video. */
function isLocalOnlyFile(fileOrUrl: string): boolean {
  return !isUrl(fileOrUrl) && !resolveMediaUrl(fileOrUrl);
}

/**
 * Cover image for a reel. Public URL / IG_PUBLIC_BASE_URL / temp-upload
 * ticket -> cover_url as before. A LOCAL cover with no ticket (the BYOA
 * case) cannot be hosted anywhere safe, so the reel uses thumb_offset
 * (a video frame) instead and the result carries a clear warning —
 * never a silent drop, never a failed post over a cover.
 */
export async function coverOrThumb(
  cover: string,
  account: Account,
): Promise<{ coverUrl?: string; upload?: TempUpload; warning?: string; error?: string }> {
  if (canCallLiveFor(account) && isLocalOnlyFile(cover) && !tempUploadAvailable()) {
    return {
      warning:
        "The local cover image was NOT used: cover images need a public URL and this bridge has no temp-upload ticket " +
        "(BYOA setup does not issue one). The reel uses a video frame as its cover instead. " +
        "Pass a public https cover URL if you want a custom cover.",
    };
  }
  const r = await mediaUrlOrError(cover, "Cover", account);
  if (r.error) {
    // A cover must never sink the whole post: fall back to a video
    // frame (thumb_offset) and warn clearly instead of failing.
    return {
      warning:
        `The cover image was NOT used (${r.error}) The reel uses a video frame as its cover instead.`,
    };
  }
  return { coverUrl: r.url, upload: r.upload };
}

const ACCOUNT_PARAM_DESC =
  "Which Instagram account this goes to: an account id or username from list_accounts. " +
  "Omit it to use the default account. A post always goes to exactly ONE account — never to all of them.";

/** Resolve the account for a call first — unknown / missing default fails before any Instagram call. */
function accountOrError(ref: string | undefined): { account?: Account; error?: string } {
  const r = resolveAccount(ref);
  if (!r.ok || !r.account) return { error: r.error ?? "Could not resolve an Instagram account." };
  return { account: r.account };
}

const CROSS_POST_DESC =
  "Also publish this to the linked Facebook Page. Default false. ALWAYS ask the user first whether they also want it on Facebook — never assume. " +
  "Only set true after the user says yes. Requires the Facebook connection route and the pages_manage_posts permission; if that fails, the Instagram post still succeeds and the result explains why.";
const CROSS_ASK_NOTE =
  "Before posting, ask the user whether they also want this on their Facebook Page (cross_post_facebook) — never assume either way.";

function crossRouteError(account: Account, cross?: boolean): string | null {
  if (cross && account.route !== "facebook") {
    const how = account.route === "unified" ? "Unified Login" : "Instagram Login";
    return `cross_post_facebook cannot work for this account: it connected with ${how}, so no Facebook Page is linked. ` +
      "Nothing was posted. Either post to Instagram only (cross_post_facebook=false), or connect the Facebook route in the bridge app first.";
  }
  return null;
}

/** Merge an optional Facebook cross-post into a successful Instagram result. */
async function withCrossPost(
  result: Record<string, unknown>, account: Account, cross: boolean | undefined,
  args: { kind: "video" | "photo" | "story"; media_kind?: "image" | "video"; file: string; caption: string; publishAt?: string },
): Promise<Record<string, unknown>> {
  if (!cross || result.ok !== true) return result;
  const fb = await crossPostToFacebookPage(account, args);
  return { ...result, facebook_cross_post: fb,
    ...(fb.ok ? {} : { facebook_cross_post_warning: `Instagram succeeded, but the Facebook cross-post failed: ${fb.error}` }) };
}

async function publishFlow(args: {
  account: Account;
  containerParams: Record<string, string | number | boolean | undefined>;
  kind: string;
  /** Local video file to send via Meta resumable upload instead of video_url. */
  resumableFile?: string;
  /** Extra fields merged into the returned payload (warnings, notes). */
  extra?: Record<string, unknown>;
}): Promise<{ content: { type: "text"; text: string }[] }> {
  if (!canCallLiveFor(args.account)) {
    return ok({
      ok: true,
      dry_run: true,
      simulated: args.kind,
      account: publicAccount(args.account),
      container_id: fakeId("container"),
      media_id: fakeId("media"),
      note: dryRunNote(args.kind),
      ...(args.extra ?? {}),
    });
  }
  let containerId: string;
  if (args.resumableFile) {
    const session = await createResumableContainer(args.account, args.containerParams);
    containerId = session.containerId;
    await uploadResumableVideo(args.account, session.uploadUri, args.resumableFile);
  } else {
    containerId = await createContainer(args.account, args.containerParams);
  }
  // Video containers need processing time; images are usually instant.
  await waitForContainer(args.account, containerId);
  const mediaId = await publishContainer(args.account, containerId);
  return ok({
    ok: true,
    account: publicAccount(args.account),
    media_id: mediaId,
    container_id: containerId,
    permalink: `https://www.instagram.com/p/${mediaId}/ (open the post in the app to confirm — the Graph API does not return the shortcode directly)`,
    note: "Posted. Verify the post in the Instagram app before telling the user it is live.",
    ...(args.extra ?? {}),
  });
}

/** Payload-returning cores shared by MCP tools and the browser GUI. */
/** Internal call context (never accepted from MCP except approval_id). */
export interface PostCallContext {
  approval_id?: string;
  _client?: string;
  _trusted_approval?: boolean;
  _media_sha256?: string;
}
export interface PostReelArgs extends PostCallContext {
  file: string; caption?: string; hashtags?: string[];
  cover?: string; comments_enabled?: boolean; account?: string;
  cross_post_facebook?: boolean;
  user_approved?: boolean;
}
export async function postReelCore(argsIn: PostReelArgs): Promise<Record<string, unknown>> {
  if (!isBridgeEnabled()) return { ok: false, error: BRIDGE_OFF_ERROR, bridge_enabled: false };
  const args = { caption: "", hashtags: [] as string[], comments_enabled: true, ...argsIn };
  const acct = accountOrError(args.account);
  if (!acct.account) return { ok: false, error: acct.error };
  const crossErr = crossRouteError(acct.account, args.cross_post_facebook);
  if (crossErr) return { ok: false, error: crossErr };
  const checks = [checkVideo(args.file), checkCaption(args.caption, args.hashtags)];
  if (args.cover) checks.push(checkImage(args.cover));
  const v = mergeResults(...checks);
  if (!v.ok) return { ok: false, error: "Validation failed — no Instagram call was made.", details: v };
  const gate = approvalGate({
    userApproved: args.user_approved,
    client: args._client,
    trusted: args._trusted_approval,
    mediaSha256: args._media_sha256,
    summary: {
      kind: "reel", account_id: acct.account.id, account_username: acct.account.username,
      file: args.file, media_kind: "video", caption: args.caption, hashtags: args.hashtags,
      ...(args.cover ? { cover: args.cover } : {}), comments_enabled: args.comments_enabled,
      cross_post_facebook: Boolean(args.cross_post_facebook),
    },
  });
  if (gate) return { ...gate };
  let cover: Awaited<ReturnType<typeof coverOrThumb>> = {};
  if (args.cover) {
    cover = await coverOrThumb(args.cover, acct.account);
    if (cover.error) return { ok: false, error: cover.error, details: v };
  }
  const extra = { ...(cover.warning ? { cover_warning: cover.warning } : {}), ...(v.warnings.length ? { warnings: v.warnings } : {}) };
  const baseParams = {
    media_type: "REELS",
    cover_url: cover.coverUrl,
    caption: fullCaption(args.caption, args.hashtags) || undefined,
    // No usable cover image (omitted, or upload fell back): a video
    // frame becomes the cover. Works on both the local resumable path
    // and the public-URL path — same container params either way.
    thumb_offset: cover.coverUrl ? undefined : 0,
  };
  let videoUpload: TempUpload | undefined;
  const unwrap = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text) as Record<string, unknown>;
  try {
    if (canCallLiveFor(acct.account) && acct.account.route !== "instagram" && isLocalOnlyFile(args.file)) {
      try {
        return await withCrossPost(unwrap(await publishFlow({ account: acct.account, kind: "post_reel", containerParams: baseParams, resumableFile: args.file, extra })),
          acct.account, args.cross_post_facebook, { kind: "video", file: args.file, caption: fullCaption(args.caption, args.hashtags) });
      } catch (e) {
        if (!(e instanceof ResumableUploadError) || !tempUploadAvailable()) throw e;
      }
    }
    const video = await mediaUrlOrError(args.file, "Video", acct.account);
    if (video.error) return { ok: false, error: video.error, details: v };
    videoUpload = video.upload;
    return await withCrossPost(unwrap(await publishFlow({ account: acct.account, kind: "post_reel", containerParams: { ...baseParams, video_url: video.url }, extra })),
      acct.account, args.cross_post_facebook, { kind: "video", file: args.file, caption: fullCaption(args.caption, args.hashtags) });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), details: v };
  } finally {
    await deleteTempUpload(videoUpload);
    await deleteTempUpload(cover.upload);
  }
}

const unwrapPayload = (r: { content: { text: string }[] }): Record<string, unknown> =>
  JSON.parse(r.content[0].text) as Record<string, unknown>;

export interface PostFeedImageArgs extends PostCallContext {
  file: string; caption?: string; hashtags?: string[];
  account?: string; cross_post_facebook?: boolean; user_approved?: boolean;
}
export async function postFeedImageCore(argsIn: PostFeedImageArgs): Promise<Record<string, unknown>> {
  if (!isBridgeEnabled()) return { ok: false, error: BRIDGE_OFF_ERROR, bridge_enabled: false };
  const args = { caption: "", hashtags: [] as string[], ...argsIn };
  const acct = accountOrError(args.account);
  if (!acct.account) return { ok: false, error: acct.error };
  const crossErr = crossRouteError(acct.account, args.cross_post_facebook);
  if (crossErr) return { ok: false, error: crossErr };
  const v = mergeResults(checkImage(args.file), checkCaption(args.caption, args.hashtags));
  if (!v.ok) return { ok: false, error: "Validation failed — no Instagram call was made.", details: v };
  const gate = approvalGate({
    userApproved: args.user_approved,
    client: args._client,
    trusted: args._trusted_approval,
    mediaSha256: args._media_sha256,
    summary: {
      kind: "feed_image", account_id: acct.account.id, account_username: acct.account.username,
      file: args.file, media_kind: "image", caption: args.caption, hashtags: args.hashtags,
      cross_post_facebook: Boolean(args.cross_post_facebook),
    },
  });
  if (gate) return { ...gate };
  const img = await mediaUrlOrError(args.file, "Image", acct.account);
  if (img.error) return { ok: false, error: img.error, details: v };
  try {
    return await withCrossPost(unwrapPayload(await publishFlow({
      account: acct.account,
      kind: "post_feed_image",
      containerParams: { image_url: img.url, caption: fullCaption(args.caption, args.hashtags) || undefined },
      extra: v.warnings.length ? { warnings: v.warnings } : {},
    })), acct.account, args.cross_post_facebook,
      { kind: "photo", file: args.file, caption: fullCaption(args.caption, args.hashtags) });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), details: v };
  } finally {
    await deleteTempUpload(img.upload);
  }
}

export interface PostStoryArgs extends PostCallContext {
  file: string; media_kind?: "image" | "video"; caption?: string;
  account?: string; cross_post_facebook?: boolean; user_approved?: boolean;
}
/**
 * Clear Story failure wording. Meta restricts Story publishing via
 * the Graph API for some Creator accounts even when reels/feed posts
 * work on the same account; a generic Graph error leaves users
 * guessing, so name that case explicitly (hedged: only Meta knows
 * the account's exact eligibility).
 */
export function explainStoryPublishError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (/permission|creator|business|professional|media_type|stories|story|not supported|unsupported|invalid parameter/i.test(message)) {
    return (
      `${message} — Story publishing through the Instagram API is restricted for some Creator accounts ` +
      "(reels and feed posts may still work on the same account). If this is a Creator account, either switch it to a " +
      "Business account in the Instagram app (Settings → Account type and tools) linked to a Facebook Page, reconnect " +
      "the bridge, and retry — or post this story directly in the Instagram app. Nothing was published."
    );
  }
  return message;
}

export async function postStoryCore(argsIn: PostStoryArgs): Promise<Record<string, unknown>> {
  if (!isBridgeEnabled()) return { ok: false, error: BRIDGE_OFF_ERROR, bridge_enabled: false };
  const args = { media_kind: "image" as const, caption: "", ...argsIn };
  const acct = accountOrError(args.account);
  if (!acct.account) return { ok: false, error: acct.error };
  const crossErr = crossRouteError(acct.account, args.cross_post_facebook);
  if (crossErr) return { ok: false, error: crossErr };
  const v = mergeResults(
    args.media_kind === "video" ? checkVideo(args.file) : checkImage(args.file),
    checkCaption(args.caption, []),
  );
  if (!v.ok) return { ok: false, error: "Validation failed — no Instagram call was made.", details: v };
  const gate = approvalGate({
    userApproved: args.user_approved,
    client: args._client,
    trusted: args._trusted_approval,
    mediaSha256: args._media_sha256,
    summary: {
      kind: "story", account_id: acct.account.id, account_username: acct.account.username,
      file: args.file, media_kind: args.media_kind, caption: args.caption, hashtags: [],
      cross_post_facebook: Boolean(args.cross_post_facebook),
    },
  });
  if (gate) return { ...gate };
  // Stories carry no caption via the Graph API — never pretend one was posted.
  const captionNote = {
    ...(v.warnings.length ? { warnings: v.warnings } : {}),
    ...(args.caption.trim()
      ? { caption_ignored_warning: "Stories have no caption field in the Instagram Graph API, so the caption you passed was NOT posted. Put text on the image/video itself if you need words on the story." }
      : {}),
  };
  let mediaUpload: TempUpload | undefined;
  try {
    // Local story VIDEO: direct resumable upload, same as reels.
    if (args.media_kind === "video" && canCallLiveFor(acct.account) && acct.account.route !== "instagram" && isLocalOnlyFile(args.file)) {
      try {
        return await withCrossPost(unwrapPayload(await publishFlow({
          account: acct.account,
          kind: "post_story",
          containerParams: { media_type: "STORIES" },
          resumableFile: args.file,
          extra: captionNote,
        })), acct.account, args.cross_post_facebook,
          { kind: "story", media_kind: "video", file: args.file, caption: args.caption });
      } catch (e) {
        if (!(e instanceof ResumableUploadError) || !tempUploadAvailable()) {
          return { ok: false, error: explainStoryPublishError(e), details: v };
        }
      }
    }
    const media = await mediaUrlOrError(args.file, "Story media", acct.account);
    if (media.error) return { ok: false, error: media.error, details: v };
    mediaUpload = media.upload;
    const storyResult = await withCrossPost(unwrapPayload(await publishFlow({
      account: acct.account,
      kind: "post_story",
      containerParams: {
        media_type: "STORIES",
        ...(args.media_kind === "video" ? { video_url: media.url } : { image_url: media.url }),
      },
      extra: captionNote,
    })), acct.account, args.cross_post_facebook,
      { kind: "story", media_kind: args.media_kind, file: args.file, caption: args.caption });
    return storyResult;
  } catch (e) {
    return { ok: false, error: explainStoryPublishError(e), details: v };
  } finally {
    await deleteTempUpload(mediaUpload);
  }
}

export interface SchedulePostArgs extends PostCallContext {
  file: string; kind?: "reel" | "image" | "story";
  /** Story only: image or video. Inferred from the file extension when omitted. */
  media_kind?: "image" | "video";
  caption?: string; hashtags?: string[]; cover?: string;
  publish_at: string; account?: string; cross_post_facebook?: boolean; user_approved?: boolean;
  /** Internal (GUI): the file is a bridge-owned copy that may be deleted after a scheduled story publishes. */
  owned_file?: boolean;
  /** Internal: SHA-256 of the exact scheduled-story bytes. */
  media_sha256?: string;
}

/** Infer story media kind from the extension when the caller did not say. */
export function inferStoryMediaKind(file: string): "image" | "video" {
  return [".mp4", ".mov"].includes(extOf(file)) ? "video" : "image";
}

export async function schedulePostCore(
  argsIn: SchedulePostArgs,
  opts: { configPath?: string } = {},
): Promise<Record<string, unknown>> {
  if (!isBridgeEnabled()) return { ok: false, error: BRIDGE_OFF_ERROR, bridge_enabled: false };
  const args = { kind: "reel" as const, caption: "", hashtags: [] as string[], ...argsIn };
  const acct = accountOrError(args.account);
  if (!acct.account) return { ok: false, error: acct.error };
  const crossErr = crossRouteError(acct.account, args.cross_post_facebook);
  if (crossErr) return { ok: false, error: crossErr };
  if (acct.account.route === "instagram" && args.kind !== "story") {
    return { ok: false, error:
      "Scheduling reels/feed photos is not available for Instagram Login accounts: Meta's published_at scheduling does not exist on that route, " +
      "and containers expire after 24 hours. Nothing was scheduled. Post it now with post_reel/post_feed_image, schedule a story (local queue), " +
      "or connect the Facebook route for Meta scheduling." };
  }
  const storyMediaKind = args.media_kind ?? inferStoryMediaKind(args.file);
  const checks = [
    args.kind === "reel" || (args.kind === "story" && storyMediaKind === "video")
      ? checkVideo(args.file)
      : checkImage(args.file),
    checkCaption(args.caption, args.kind === "story" ? [] : args.hashtags),
    checkPublishAt(args.publish_at),
  ];
  if (args.kind === "reel" && args.cover) checks.push(checkImage(args.cover));
  const v = mergeResults(...checks);
  if (!v.ok) return { ok: false, error: "Validation failed — nothing was scheduled.", details: v };
  const gate = approvalGate({
    userApproved: args.user_approved,
    client: args._client,
    trusted: args._trusted_approval,
    mediaSha256: args._media_sha256,
    summary: {
      kind: args.kind === "story" ? "scheduled_story" : args.kind === "image" ? "scheduled_image" : "scheduled_reel",
      account_id: acct.account.id, account_username: acct.account.username,
      file: args.file,
      media_kind: args.kind === "image" ? "image" : args.kind === "story" ? storyMediaKind : "video",
      caption: args.caption, hashtags: args.kind === "story" ? [] : args.hashtags,
      ...(args.kind === "reel" && args.cover ? { cover: args.cover } : {}),
      publish_at: args.publish_at,
      cross_post_facebook: Boolean(args.cross_post_facebook),
    },
  });
  if (gate) return { ...gate };

  if (args.kind === "story") {
    // Meta's published_at scheduling has no documented story
    // equivalent in this API usage, so stories go to the local
    // queue (src/scheduled-stories.ts) and a running bridge process
    // publishes them when due. Queued even in dry-run: the executor
    // then simulates the publish and marks the entry dry_run.
    const entry = enqueueScheduledStory(
      {
        file: args.file,
        media_kind: storyMediaKind,
        caption: args.caption,
        account: acct.account.id,
        account_username: acct.account.username,
        publish_at: args.publish_at,
        owned_file: args.owned_file,
        media_sha256: args.media_sha256 ?? args._media_sha256,
        cross_post_facebook: Boolean(args.cross_post_facebook),
      },
      { configPath: opts.configPath },
    );
    return {
      ok: true,
      scheduled: true,
      mechanism: "local_queue",
      queue_id: entry.id,
      status: entry.status,
      account: publicAccount(acct.account),
      publish_at: entry.publish_at,
      ...(canCallLiveFor(acct.account) ? {} : { dry_run: true }),
      ...(v.warnings.length ? { warnings: v.warnings } : {}),
      ...(args.caption.trim()
        ? { caption_ignored_warning: "Stories have no caption field in the Instagram Graph API, so the caption was saved with the queue entry but will NOT be posted. Put text on the image/video itself." }
        : {}),
      note:
        "Story scheduled in the bridge's local queue. " + SCHEDULED_STORY_NOTE +
        (args.owned_file
          ? " The exact approved media bytes were copied into the bridge settings folder, so you can close the dashboard and the original file may change safely."
          : " Keep the media file where it is until it publishes — the queue references it by URL."),
    };
  }

  if (!canCallLiveFor(acct.account)) {
    return {
      ok: true,
      dry_run: true,
      simulated: "schedule_post",
      account: publicAccount(acct.account),
      publish_at: args.publish_at,
      container_id: fakeId("container"),
      ...(v.warnings.length ? { warnings: v.warnings } : {}),
      note: dryRunNote("schedule_post") + " In live mode this creates a container with published_at set.",
      ...(args.cross_post_facebook ? { facebook_cross_post: { ok: true, dry_run: true, scheduled: true } } : {}),
    };
  }
  let mediaUpload: TempUpload | undefined;
  let coverUpload: TempUpload | undefined;
  try {
    const containerParams: Record<string, string | number | boolean | undefined> = {
      caption: fullCaption(args.caption, args.hashtags) || undefined,
      published_at: args.publish_at,
    };
    let coverWarning: string | undefined;
    if (args.kind === "reel") {
      containerParams.media_type = "REELS";
      if (args.cover) {
        const cover = await coverOrThumb(args.cover, acct.account);
        if (cover.error) return { ok: false, error: cover.error, details: v };
        containerParams.cover_url = cover.coverUrl;
        coverUpload = cover.upload;
        coverWarning = cover.warning;
      }
      if (!containerParams.cover_url) containerParams.thumb_offset = 0;
    }
    let containerId: string;
    let usedResumable = false;
    if (args.kind === "reel" && isLocalOnlyFile(args.file)) {
      try {
        const session = await createResumableContainer(acct.account, containerParams);
        containerId = session.containerId;
        await uploadResumableVideo(acct.account, session.uploadUri, args.file);
        usedResumable = true;
      } catch (e) {
        if (!(e instanceof ResumableUploadError) || !tempUploadAvailable()) throw e;
        const media = await mediaUrlOrError(args.file, "Media", acct.account);
        if (media.error) return { ok: false, error: media.error, details: v };
        mediaUpload = media.upload;
        containerParams.video_url = media.url;
        containerId = await createContainer(acct.account, containerParams);
      }
    } else {
      const media = await mediaUrlOrError(args.file, "Media", acct.account);
      if (media.error) return { ok: false, error: media.error, details: v };
      mediaUpload = media.upload;
      if (args.kind === "reel") containerParams.video_url = media.url;
      else containerParams.image_url = media.url;
      containerId = await createContainer(acct.account, containerParams);
    }
    const farFuture = new Date(args.publish_at).getTime() - Date.now() > 20 * 3600_000;
    return await withCrossPost({ ok: true, scheduled: true, mechanism: "meta_published_at", account: publicAccount(acct.account), container_id: containerId, publish_at: args.publish_at,
      ...(coverWarning ? { cover_warning: coverWarning } : {}),
      ...(v.warnings.length ? { warnings: v.warnings } : {}),
      note:
        "Scheduled with Meta. Confirm it in the Instagram app's scheduled section — this bridge cannot list scheduled posts." +
        (mediaUpload?.temporary && farFuture
          ? " WARNING: the media was temp-uploaded and auto-deletes after 24 hours, but the publish time is further away — Instagram may fail to fetch it. Schedule within 24 hours, or pass a permanent public URL for later posts."
          : "") +
        (usedResumable && farFuture
          ? " WARNING: the video was uploaded directly to Meta, but an unpublished container may expire after about 24 hours — for a publish time further away, check the scheduled section in the Instagram app, or schedule closer to the time."
          : "") }, acct.account, args.cross_post_facebook,
      { kind: args.kind === "reel" ? "video" : "photo", file: args.file,
        caption: fullCaption(args.caption, args.hashtags), publishAt: args.publish_at });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), details: v };
  } finally {
    // Scheduled temp files must stay until Instagram fetches them at
    // publish time (24h auto-delete is the backstop) — do not delete.
    void mediaUpload;
    void coverUpload;
  }
}

export async function listPostsCore(args: { limit?: number; account?: string } = {}): Promise<Record<string, unknown>> {
  if (!isBridgeEnabled()) return { ok: false, error: BRIDGE_OFF_ERROR, bridge_enabled: false };
  const acct = accountOrError(args.account);
  if (!acct.account) return { ok: false, error: acct.error };
  try {
    return { ok: true, account: publicAccount(acct.account), ...(await listMedia(acct.account, args.limit ?? 25)) as object };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}


  // Exact-bytes approval + per-client auto policy enforcement at the
  // MCP boundary (every transport: stdio, HTTP, web relay). A draft
  // response snapshots local media and returns an approval_id; the
  // approved re-call must present it with identical arguments and
  // publishes the snapshot copy. Auto-approved local media is copied
  // first and published from the copy. Internal core callers (GUI
  // confirm click, scheduled-story executor) bypass this wrapper and
  // pass _trusted_approval instead.
  const POSTING_TOOLS = new Set(["post_reel", "post_feed_image", "post_story", "schedule_post"]);
  const summaryFromArgs = (name: string, a: Record<string, unknown>): DraftSummary => {
    const kind = name === "post_reel" ? "reel"
      : name === "post_feed_image" ? "feed_image"
      : name === "post_story" ? "story"
      : a.kind === "story" ? "scheduled_story"
      : a.kind === "image" ? "scheduled_image" : "scheduled_reel";
    return {
      kind: kind as DraftSummary["kind"],
      file: String(a.file ?? ""),
      media_kind: name === "post_feed_image" || (name === "schedule_post" && a.kind === "image")
        ? "image"
        : name === "post_reel" || (name === "schedule_post" && a.kind !== "story")
          ? "video"
          : ((a.media_kind as string | undefined) ?? inferStoryMediaKind(String(a.file ?? ""))) as "image" | "video",
      caption: String(a.caption ?? ""),
      hashtags: Array.isArray(a.hashtags) ? a.hashtags.map(String) : [],
      ...(a.cover ? { cover: String(a.cover) } : {}),
      ...(name === "post_reel" ? { comments_enabled: a.comments_enabled !== false } : {}),
      ...(a.publish_at ? { publish_at: String(a.publish_at) } : {}),
      cross_post_facebook: a.cross_post_facebook === true,
    };
  };
  const parsePayload = (r: { content: { text: string }[] }): Record<string, unknown> | null => {
    try { return JSON.parse(r.content[0].text) as Record<string, unknown>; } catch { return null; }
  };
  const auditOutcome = (
    name: string, client: string, a: Record<string, unknown>,
    payload: Record<string, unknown> | null, mediaSha256?: string,
  ): void => {
    if (!payload || payload.needs_approval) return;
    recordApprovalAudit({
      client,
      kind: summaryFromArgs(name, a).kind,
      decision: payload.ok === true
        ? (payload.scheduled === true ? "scheduled" : "published")
        : "publish_failed",
      media_sha256: mediaSha256,
      media_id: typeof payload.media_id === "string" ? payload.media_id : undefined,
      detail: payload.ok === true ? undefined : String(payload.error ?? "").slice(0, 200),
    });
  };
  const withPendingApproval = async (
    result: { content: { type: "text"; text: string }[] },
    client: string,
    a: Record<string, unknown>,
  ): Promise<{ content: { type: "text"; text: string }[] }> => {
    const payload = parsePayload(result);
    if (!payload?.needs_approval || !payload.draft) return result;
    const record = await createPendingApproval(payload.draft as DraftSummary, {
      client,
      requestAccount: typeof a.account === "string" ? a.account : "",
    });
    return ok({
      ...payload,
      approval_id: record.approval_id,
      approval_expires_at: record.expires_at,
      ...(record.media_sha256 ? { media_sha256: record.media_sha256 } : {}),
      ...(record.cover_sha256 ? { cover_sha256: record.cover_sha256 } : {}),
      exact_bytes_note: record.snapshot_file
        ? "The exact media bytes were snapshotted and hashed (SHA-256 above). The approved re-call publishes that snapshot, even if the original file changes."
        : "Media is a public URL: the URL is bound into this approval, but Meta fetches the bytes at publish time, so a changed file at that URL would publish changed bytes.",
    });
  };

export function registerTools(server: McpServer, ctx: Ctx): void {
  // Master-power gate: fresh config read on every call (the switch
  // may have been flipped in the app, another process). Blocked
  // tools return a clear error and make no Instagram call.
  const tool = (
    name: string,
    description: string,
    schema: Record<string, unknown>,
    annotations: { readOnlyHint: boolean },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (args: any) => Promise<{ content: { type: "text"; text: string }[] }>,
  ): void => {
    const title = name.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
    const fullAnnotations = {
      title,
      readOnlyHint: annotations.readOnlyHint,
      destructiveHint: !annotations.readOnlyHint,
      idempotentHint: annotations.readOnlyHint,
      openWorldHint: false,
    };
    const register = typeof server.registerTool === "function"
      ? (cb: unknown) => (server.registerTool as (...a: unknown[]) => unknown)(name, {
          title, description, inputSchema: schema, annotations: fullAnnotations,
          _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mcp"] }] },
        }, cb)
      : (cb: unknown) => (server.tool as (...a: unknown[]) => unknown)(name, description, schema, fullAnnotations, cb);
    register(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (args: any) => {
        ctx.poke();
        if (!ALLOWED_WHEN_OFF.has(name) && !isBridgeEnabled()) {
          return fail(BRIDGE_OFF_ERROR, { bridge_enabled: false });
        }
        if (!POSTING_TOOLS.has(name)) return handler(args);
        const client = normalizeClientKey(
          typeof ctx.client === "function" ? ctx.client() : ctx.client,
        );
        // MCP calls can NEVER claim user approval — in ANY mode. Without
        // this, auto mode trusted user_approved:true and skipped the
        // client allowlist + daily cap (found 2026-12-16). The GUI's
        // trusted path does not go through here.
        const callArgs: Record<string, unknown> = { ...(args ?? {}), _client: client, user_approved: false };
        const mode = getApprovalMode();

        // GUI-ONLY APPROVAL: an AI presenting approval_id/user_approved
        // over MCP can NEVER publish (prompt-injected AI self-approve
        // bypass). Only the user's Approve click in the bridge app
        // publishes a pending draft. Do not consume the approval here.
        if (typeof args?.approval_id === "string" && args.approval_id) {
          recordApprovalAudit({ client, kind: summaryFromArgs(name, callArgs).kind,
            decision: "mcp_approval_refused_gui_only" });
          return fail("Approval can only happen in the bridge app: ask the user to open it and click Approve & publish on this exact draft (section 3). Nothing was published, and re-calling this tool cannot approve it.",
            { needs_approval: true, posted: false, approval_id: args.approval_id });
        }
        if (mode !== "auto") {
          // Ask/draft: an approval claim without approval_id is not
          // proof the user saw this exact post — force a fresh draft.
          const result = await handler(callArgs);
          return withPendingApproval(result, client, callArgs);
        }

        // Auto: copy local media first, publish the exact hashed bytes.
        const snap = await snapshotMediaForPublish(
          String(args?.file ?? ""),
          typeof args?.cover === "string" ? args.cover : undefined,
        );
        callArgs.file = snap.file;
        if (snap.cover) callArgs.cover = snap.cover;
        callArgs._media_sha256 = snap.mediaSha256;
        if (name === "schedule_post" && args?.kind === "story") {
          callArgs.owned_file = Boolean(snap.snapshotDirPath);
          callArgs.media_sha256 = snap.mediaSha256;
        }
        try {
          const result = await handler(callArgs);
          const payload = parsePayload(result);
          if (payload?.needs_approval) {
            // Client not auto-allowed / daily cap: draft from the
            // ORIGINAL arguments, snapshotted as a pending approval.
            snap.cleanup();
            return withPendingApproval(result, client, { ...(args ?? {}) });
          }
          auditOutcome(name, client, args ?? {}, payload, snap.mediaSha256);
          if (!(name === "schedule_post" && args?.kind === "story" && payload?.ok === true)) {
            snap.cleanup();
          }
          return result;
        } catch (e) {
          snap.cleanup();
          throw e;
        }
      },
    );
  };

  tool(
    "post_reel",
    `${approvalDesc()} Publish a Reel (video under 90 seconds, under 100 MB, vertical 1080x1920). ` +
      `The cover image is optional — omit it and a frame from the video becomes the cover. ` +
      `If a cover is passed, a local cover is used when a temp-upload ticket exists; otherwise a video frame becomes the cover and the result warns. ` +
      `The video may be a local file (uploaded directly to Meta) or a public https URL. ${CROSS_ASK_NOTE}`,
    {
      file: z.string().describe("Local path to the MP4/MOV video, or a public https video URL"),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
      cover: z.string().optional().describe("Optional cover image: local path to a JPEG/PNG, or a public https image URL. Omit it to use a frame from the video as the cover."),
      comments_enabled: z.boolean().default(true),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
      cross_post_facebook: z.boolean().default(false).describe(CROSS_POST_DESC),
      user_approved: z.boolean().default(false).describe(USER_APPROVED_DESC),
      approval_id: z.string().optional().describe(APPROVAL_ID_DESC),
    },
    { readOnlyHint: false },
    async (args) => { ctx.poke(); return ok(await postReelCore(args)); },
  );

  tool(
    "post_feed_image",
    `${approvalDesc()} Publish a single feed photo (JPEG/PNG/WebP, under 100 MB). ${CROSS_ASK_NOTE}`,
    {
      file: z.string().describe("Local path to the image, or a public https image URL"),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
      cross_post_facebook: z.boolean().default(false).describe(CROSS_POST_DESC),
      user_approved: z.boolean().default(false).describe(USER_APPROVED_DESC),
      approval_id: z.string().optional().describe(APPROVAL_ID_DESC),
    },
    { readOnlyHint: false },
    async (args) => { ctx.poke(); return ok(await postFeedImageCore(args)); },
  );

  tool(
    "post_story",
    `${approvalDesc()} Publish a Story (image, or a video under 100 MB). Stories expire after 24 hours. ` +
      `${CROSS_ASK_NOTE} NOTE: Instagram Stories have no caption field via the API — a caption passed here is checked for length only and is NOT posted. Put any text on the image/video itself.`,
    {
      file: z.string().describe("Local path to the image/video, or a public https URL"),
      media_kind: z.enum(["image", "video"]).default("image"),
      caption: z.string().default(""),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
      cross_post_facebook: z.boolean().default(false).describe(CROSS_POST_DESC),
      user_approved: z.boolean().default(false).describe(USER_APPROVED_DESC),
      approval_id: z.string().optional().describe(APPROVAL_ID_DESC),
    },
    { readOnlyHint: false },
    async (args) => { ctx.poke(); return ok(await postStoryCore(args)); },
  );

  tool(
    "schedule_post",
    `${approvalDesc()} Schedule a Reel, feed image or Story for a future time instead of publishing now. ` +
      `Reels/feed images are scheduled with Meta (published_at). Stories have no Meta scheduling in this API, so a scheduled story ` +
      `goes into the bridge's local queue and a running bridge process publishes it when due — the PC must be on and the bridge ` +
      `running (app open, auto-start, or web relay) at that time, otherwise it publishes late when the bridge next runs. ` +
      `For a reel the cover image is optional — omit it and a frame from the video becomes the cover. ` +
      `Instagram does not let this bridge list, edit or cancel a Meta-scheduled post — check it in the Instagram app after scheduling. ` +
      `A locally queued story can be cancelled in the bridge app. ${CROSS_ASK_NOTE}`,
    {
      file: z.string().describe("Local path or public https URL of the video/image"),
      kind: z.enum(["reel", "image", "story"]).default("reel"),
      media_kind: z.enum(["image", "video"]).optional().describe("Story only: whether the file is an image or a video. Inferred from the file extension when omitted."),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
      cover: z.string().optional().describe("Optional cover image for a reel: local path or public https URL. Omit it to use a frame from the video as the cover."),
      publish_at: z.string().describe("Future time, RFC 3339, e.g. 2026-12-04T08:30:00+05:30"),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
      cross_post_facebook: z.boolean().default(false).describe(CROSS_POST_DESC),
      user_approved: z.boolean().default(false).describe(USER_APPROVED_DESC),
      approval_id: z.string().optional().describe(APPROVAL_ID_DESC),
    },
    { readOnlyHint: false },
    async (args) => { ctx.poke(); return ok(await schedulePostCore(args)); },
  );

  tool(
    "list_posts",
    "List the account's recent posts / reels (id, caption, type, permalink, time, likes, comments). Read-only — no Instagram app needed.",
    {
      limit: z.number().int().min(1).max(50).default(25),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
    },
    { readOnlyHint: true },
    async (args) => { ctx.poke(); return ok(await listPostsCore(args)); },
  );

  tool(
    "get_post_insights",
    "Read lifetime insights for one post / reel (Views, likes, comments, saves, shares where Instagram returns them). Read-only.",
    {
      media_id: z.string().describe("Media id from list_posts"),
      metrics: z.array(z.string()).default(["views", "likes", "comments", "shares", "saved"]),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
    },
    { readOnlyHint: true },
    async (args) => {
      ctx.poke();
      const acct = accountOrError(args.account);
      if (!acct.account) return fail(acct.error as string);
      try {
        return ok({ ok: true, account: publicAccount(acct.account), media_id: args.media_id, ...(await mediaInsights(acct.account, args.media_id, args.metrics)) as object });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  tool(
    "get_account_insights",
    "Read account totals / trends over a rolling window (followers, views, accounts reached, etc.). Read-only.",
    {
      period: z.enum(["day", "week", "days_28"]).default("days_28"),
      metrics: z.array(z.string()).default(["reach", "views", "likes", "comments", "shares", "saves"]),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
    },
    { readOnlyHint: true },
    async (args) => {
      ctx.poke();
      const acct = accountOrError(args.account);
      if (!acct.account) return fail(acct.error as string);
      try {
        return ok({ ok: true, account: publicAccount(acct.account), ...(await accountInsights(acct.account, args.period, args.metrics)) as object });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  tool(
    "update_post_settings",
    `Only call this after the user has approved the change. Change one setting on a post the account owns: turn comments on/off. ` +
      `Note: Instagram Graph API does NOT allow editing a published post's caption — edit captions in the Instagram app.`,
    { media_id: z.string(), comments_enabled: z.boolean(), account: z.string().optional().describe(ACCOUNT_PARAM_DESC) },
    { readOnlyHint: false },
    async (args) => {
      ctx.poke();
      const acct = accountOrError(args.account);
      if (!acct.account) return fail(acct.error as string);
      try {
        return ok({
          ok: true,
          account: publicAccount(acct.account),
          media_id: args.media_id,
          ...(await updateMedia(acct.account, args.media_id, { commenting_enabled: args.comments_enabled })) as object,
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  tool(
    "request_uninstall",
    "Start the uninstall flow for this bridge. This tool NEVER uninstalls anything by itself. " +
      "It only creates a one-time link to the local uninstall page. " +
      "The AI MUST ask the user first ('Do you want to uninstall the bridge?'), and only if the user says yes, " +
      "tell them to open the uninstall_url and click through Step 1 (Yes) and Step 2 (final Uninstall button). " +
      "Nothing is deleted until the user clicks that final button in their own browser. " +
      "That final click does a clean uninstall: bridge entries removed from their AI tools, auto-start removed, " +
      "web-AI access revoked on the server, and the token/settings folder deleted — unless they tick 'Keep my settings' " +
      "(unchecked by default) on Step 2. " +
      "The link expires in 15 minutes and works once.",
    { reason: z.string().optional().describe("Optional reason the user gave for uninstalling") },
    { readOnlyHint: false },
    async (args) => {
      ctx.poke();
      const created = createUninstallRequest(args.reason);
      return ok({
        ok: true,
        uninstalled: false,
        nothing_deleted: true,
        uninstall_url: created.url,
        expires_in_minutes: UNINSTALL_TOKEN_TTL_MS / 60_000,
        instruction_for_ai:
          "Ask the user first: 'Do you want to uninstall the Instagram MCP Bridge?' " +
          "Only if they say yes, share the uninstall_url and tell them: open it, click 'Yes, uninstall' (Step 1), " +
          "optionally leave feedback, tick 'Keep my settings' only if they want to keep their token for a reinstall " +
          "(it is unchecked by default, so everything is deleted), then click the final 'Uninstall' button (Step 2). " +
          "Do NOT call any uninstall endpoint yourself. Do NOT claim it is uninstalled until the user confirms they saw 'Thank you for using us'.",
        steps: [
          "1. User opens the uninstall_url in their browser.",
          "2. Step 1: 'Do you want to uninstall this?' — No cancels, Yes goes to Step 2.",
          "3. Step 2: optional feedback + 'Keep my settings' checkbox (unchecked by default = token and settings are deleted; tick it only to keep them), then click the final 'Uninstall' button.",
          "4. Only that final click removes the bridge entries from their AI tools, auto-start, web-AI access and (unless 'Keep my settings' was ticked) the token/settings, and shows 'Thank you for using us'.",
        ],
      });
    },
  );

  tool(
    "set_startup_mode",
    "Switch the bridge between auto-start and on-demand, any time, with no reinstall. " +
      "This tool NEVER switches silently: a call with confirm=false (or omitted) changes NOTHING — " +
      "it only returns the exact Yes/No question to ask the user. Only call it again with confirm=true " +
      "after the user said Yes to that question. " +
      "auto_start: a tiny wake helper (5–10 MB RAM) starts at login so your AI can wake the bridge when you need to post; " +
      "if Web AI access is enabled, the headless web relay also starts at login so web AIs stay connected after a reboot. " +
      "The full bridge still shuts itself off after 5 min idle. " +
      "on_demand: nothing runs at login; you start the bridge yourself when you want to post. " +
      "The mode is saved to config.json (startup_mode, in the per-user settings folder) and the OS auto-start entries are created/removed " +
      "(Windows: HKCU Run values, user hive, no admin; macOS: LaunchAgent plists; Linux: autostart .desktop files). " +
      "If the OS entry cannot be changed, the mode is NOT saved and the tool returns a clear error.",
    {
      mode: z.enum(["auto_start", "on_demand"]).describe("The startup mode to switch to"),
      confirm: z.boolean().default(false).describe("Must be true ONLY after the user said Yes to the switch. With false, nothing changes — the tool only returns the confirmation question."),
    },
    { readOnlyHint: false },
    async (args) => {
      ctx.poke();
      try {
        const result = await requestStartupModeChange(args.mode, false);
        if (result.ok && !result.already_in_mode) {
          const act = createPendingGuiAction("set_startup_mode", args.mode,
            `Switch bridge startup mode to ${args.mode === "auto_start" ? "auto-start" : "on-demand"}`,
            { client: typeof ctx.client === "function" ? ctx.client() : ctx.client });
          return ok({ ok: true, switched: false, needs_gui_confirmation: true, action_id: act.action_id,
            current_mode: result.current_mode, requested_mode: result.requested_mode,
            instruction_for_ai: "Nothing changed yet. Tell the user to open the bridge app (section 3) and click Approve on this request. An AI cannot confirm this change itself — confirm:true over MCP never executes it." });
        }
        if (!result.ok) return fail(result.error ?? "Startup mode switch failed — nothing was changed.", result);
        if (result.needs_confirmation) {
          return ok({
            ok: true,
            switched: false,
            needs_confirmation: true,
            current_mode: result.current_mode,
            requested_mode: result.requested_mode,
            question_to_ask_user:
              `Do you want to switch the Instagram MCP Bridge to ${result.requested_mode === "auto_start" ? "auto-start" : "on-demand"}? ` +
              (result.requested_mode === "auto_start"
                ? "A tiny wake helper (5–10 MB RAM) will start when your PC turns on, so your AI can wake the bridge when you need to post. If Web AI access is on, the web relay will start at login too. It still turns itself off after 5 minutes idle."
                : "Nothing will run when your PC turns on — no wake helper and no web relay. You start the bridge yourself (double-click / On button) when you want to post.") +
              ` Current mode is ${result.current_mode}.`,
            instruction_for_ai: result.instruction_for_ai,
          });
        }
        if (result.already_in_mode) {
          return ok({
            ok: true,
            switched: false,
            already_in_mode: true,
            current_mode: result.current_mode,
            requested_mode: result.requested_mode,
            note: `Already in ${result.current_mode} mode — the auto-start entries were re-checked and refreshed (useful after moving the program file), no reinstall needed.`,
          });
        }
        return ok({
          ok: true,
          switched: true,
          previous_mode: result.current_mode,
          mode: result.requested_mode,
          autostart: result.autostart,
          note: "Switched instantly — no reinstall. The new mode takes effect from the next login (the currently running bridge is unaffected).",
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  tool(
    "list_accounts",
    "List the Instagram accounts this bridge can post to (id, username, which one is the default, and how many days each token has left). " +
      "Read-only. Tokens and full Instagram user ids are NEVER shown here — only the short id and username. " +
      "A token expiring within 7 days is flagged so you can warn the user to reconnect in time; an account with unknown expiry (old single-account setup) shows null, never a guessed number. " +
      "Use the id (or username) from this list as the 'account' on a post, or in set_default_account to change the default.",
    {},
    { readOnlyHint: true },
    async () => {
      ctx.poke();
      const accounts = listAccountsPublic();
      const expiring = accounts.filter((a) => a.token_expires_soon);
      const expiryWarning =
        expiring.length === 0
          ? ""
          : " Warning: " +
            expiring
              .map((a) =>
                a.token_expires_in_days !== null && a.token_expires_in_days < 0
                  ? `@${a.username}'s Instagram token has EXPIRED — posts from that account will fail until it is reconnected`
                  : `@${a.username}'s Instagram token expires in ${a.token_expires_in_days} day${a.token_expires_in_days === 1 ? "" : "s"} — tell the user to reconnect it soon with the one-click Instagram login`,
              )
              .join("; ") +
            ".";
      return ok({
        ok: true,
        bridge_enabled: isBridgeEnabled(),
        accounts,
        default_account_id: getDefaultAccountId(),
        count: accounts.length,
        note:
          accounts.length === 0
            ? "No Instagram account is connected yet. Double-click the bridge and click Connect Instagram in the dashboard (app team / invited testers now, public after Meta App Review), or use the dashboard's own-Meta-App setup."
            : "A post goes to the default account unless you pass 'account' on that one call. Nothing is ever posted to more than one account at once." + expiryWarning,
      });
    },
  );

  tool(
    "set_default_account",
    "Change which Instagram account posts go to by default. " +
      "This tool NEVER switches silently: a call with confirm=false (or omitted) changes NOTHING — " +
      "it only returns the exact Yes/No question to ask the user. Only call it again with confirm=true " +
      "after the user said Yes to that question. " +
      "After the switch, every post without an 'account' goes to the new default; " +
      "you can still post to another account any time by naming it on that one post. " +
      "The default is saved to config.json (default_account_id). " +
      "There is deliberately NO tool that adds an account with a pasted token — a second account is added only " +
      "through the one-click Instagram login, which delivers the token to this PC. Never paste a token in chat.",
    {
      account: z.string().describe("Account id or username from list_accounts — the account to make the default"),
      confirm: z.boolean().default(false).describe("Must be true ONLY after the user said Yes to the switch. With false, nothing changes — the tool only returns the confirmation question."),
    },
    { readOnlyHint: false },
    async (args) => {
      ctx.poke();
      const result = requestDefaultAccountChange(args.account, false);
      if (result.ok && result.requested && result.requested === result.current_default) {
        return ok({ ok: true, switched: false, already_default: true, current_default: result.current_default, requested_account: result.requested, requested_username: result.requested_username, note: `@${result.requested_username} is already the default account — nothing was changed.` });
      }
      if (result.ok && !result.already_default) {
        const act = createPendingGuiAction("set_default_account", String(result.requested ?? args.account),
          `Make @${result.requested_username} the default Instagram account`,
          { client: typeof ctx.client === "function" ? ctx.client() : ctx.client });
        return ok({ ok: true, switched: false, needs_gui_confirmation: true, action_id: act.action_id,
          current_default: result.current_default, requested_account: result.requested,
          requested_username: result.requested_username,
          instruction_for_ai: "Nothing changed yet. Tell the user to open the bridge app (section 3) and click Approve on this request. An AI cannot confirm this change itself — confirm:true over MCP never executes it." });
      }
      if (!result.ok) return fail(result.error ?? "Default account switch failed — nothing was changed.", result);
      if (result.already_default) {
        return ok({ ok: true, switched: false, already_default: true,
          current_default: result.current_default, requested_account: result.requested,
          requested_username: result.requested_username,
          note: `@${result.requested_username} is already the default account — nothing was changed.` });
      }
      if (result.needs_confirmation) {
        return ok({
          ok: true,
          switched: false,
          needs_confirmation: true,
          current_default: result.current_default,
          requested_account: result.requested,
          requested_username: result.requested_username,
          question_to_ask_user:
            `Do you want to make @${result.requested_username} the default Instagram account for posting? ` +
            `From now on, every post without an account choice will go to @${result.requested_username}. ` +
            `You can still post to another account any time by naming it on that one post.`,
          instruction_for_ai: result.instruction_for_ai,
        });
      }
      if (result.already_default) {
        return ok({
          ok: true,
          switched: false,
          already_default: true,
          current_default: result.current_default,
          requested_account: result.requested,
          note: `@${result.requested_username} is already the default account — nothing was changed.`,
        });
      }
      return ok({
        ok: true,
        switched: true,
        previous_default: result.current_default,
        default_account_id: result.requested,
        default_username: result.requested_username,
        note: `From now on, posts without an 'account' go to @${result.requested_username}. To post to a different account once, pass its id or username as 'account' on that call.`,
      });
    },
  );

  tool(
    "bridge_status",
    "Check whether the bridge's master power switch is ON or OFF, the current approval mode " +
      "(ask / auto / draft — ask is the default; in ask/draft a posting call only creates a draft the user approves " +
      "in the bridge app, in auto allowed clients publish directly up to a daily cap), and any locally queued scheduled stories. " +
      "Read-only, and available even while OFF " +
      "(when every other tool except list_accounts is refused). If it is OFF, tell the user to open the " +
      "Instagram Posting MCP Bridge app and turn it on — you cannot turn it on from here. " +
      "Note: turning the bridge OFF does not cancel posts already scheduled with Meta/Instagram; " +
      "those may still publish at their scheduled time. Locally queued stories pause while OFF and publish late after it is turned back on. " +
      HOST_APP_ALLOW_CARD_NOTE,
    {},
    { readOnlyHint: true },
    async () => {
      const power = bridgePowerStatus();
      const accounts = listAccountsPublic();
      const approval = approvalModeStatus();
      const stories = scheduledStorySummary();
      return ok({
        ok: true,
        bridge_enabled: power.bridge_enabled,
        status: power.status,
        note: power.note,
        approval_mode: approval.approval_mode,
        approval: {
          mode: approval.approval_mode,
          description: approval.description,
          auto_consent_at: approval.approval_auto_consent_at,
          auto_approve_clients: approval.auto_approve_clients,
          auto_daily_cap: approval.auto_daily_cap,
          auto_used_today: approval.auto_used_today,
          host_app_note: approval.host_app_note,
        },
        scheduled_stories: stories,
        accounts_connected: accounts.length,
        default_account_id: getDefaultAccountId(),
        instruction_for_ai: power.bridge_enabled
          ? `The bridge is ON. ${approvalInstructions()}`
          : "The bridge is OFF. Tell the user: 'Open the Instagram Posting MCP Bridge app and turn it on, then ask me again.' Do not retry posting tools until they confirm it is on.",
      });
    },
  );

  tool(
    "transfer_access",
    "Request giving another AI access to this Instagram bridge (for example moving from Claude Code to Codex, " +
      "or to Claude.ai / ChatGPT / Gemini on the web). " +
      "This tool NEVER transfers anything by itself — not even with confirm=true. It only creates a pending " +
      "request (expires in 10 minutes) that the USER must approve in the Instagram Posting MCP Bridge app. " +
      "That GUI approval is deliberate: it stops a prompt-injected AI from transferring access to itself. " +
      "After calling this, tell the user to open the bridge app and click Approve (they can also tick " +
      "'remove access from my other AIs' there — that tick, not revoke_old here, decides whether old access is removed). " +
      "Local targets are added to that tool's MCP config on approval; web targets get the personal Server URL to paste in. " +
      "Never claim the transfer is done until the user confirms they approved it in the app.",
    {
      target: z.enum(TRANSFER_TARGETS).describe(
        "Which AI should get access: a local tool on this PC (claude-code, codex, vscode, cursor, claude-desktop, gemini-cli, windsurf) " +
        "or a web AI (claude-web, chatgpt-web, gemini-web).",
      ),
      revoke_old: z.boolean().default(false).describe(
        "Request removing bridge access from the user's other AIs after the transfer. This is only a request shown in the app — " +
        "old access is removed only if the user ticks that box when approving in the GUI.",
      ),
      confirm: z.boolean().default(false).describe(
        "Accepted for symmetry with other tools and deliberately IGNORED: it can never bypass the user's approval in the bridge app.",
      ),
    },
    { readOnlyHint: false },
    async (args) => {
      try {
        const result = createTransferRequest({
          target: args.target,
          revoke_old: args.revoke_old,
          confirm: args.confirm,
        });
        return ok({
          ok: true,
          executed: false,
          transferred: false,
          needs_gui_approval: true,
          pending_transfer: result.pending,
          instruction_for_ai: result.instruction_for_ai,
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  // Keep the imported config used (avoids an unused-import build warning in strict mode).
  void config;
  void isUrl;
}
