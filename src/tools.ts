/**
 * tools.ts — the 12 v1 MCP tools: 8 posting / reading tools +
 * request_uninstall + set_startup_mode + list_accounts +
 * set_default_account.
 *
 * APPROVAL RULE (design, not just code): a publish tool must only be
 * called after the user has approved the exact video, caption, hashtags
 * and settings. The bridge cannot see that approval; the calling AI is
 * responsible for asking first, exactly like the live Allow step today.
 * The tool descriptions say this, so any AI reading them knows the rule.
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
import { config, credentialsStatus } from "./config.js";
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
  dryRunNote,
  fakeId,
} from "./instagram.js";
import { resolveMediaUrlWithUpload, deleteTempUpload, tempUploadAvailable, type TempUpload } from "./temp-upload.js";
import { createUninstallRequest, UNINSTALL_TOKEN_TTL_MS } from "./uninstall.js";
import { requestStartupModeChange } from "./startup.js";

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
] as const;

type Ctx = { poke: () => void };
const APPROVAL =
  "Only call this after the user has approved the exact media, caption, hashtags and settings. Do not post without that approval.";

function ok(payload: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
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
export interface PostReelArgs {
  file: string; caption?: string; hashtags?: string[];
  cover?: string; comments_enabled?: boolean; account?: string;
}
export async function postReelCore(argsIn: PostReelArgs): Promise<Record<string, unknown>> {
  const args = { caption: "", hashtags: [] as string[], comments_enabled: true, ...argsIn };
  const acct = accountOrError(args.account);
  if (!acct.account) return { ok: false, error: acct.error };
  const checks = [checkVideo(args.file), checkCaption(args.caption, args.hashtags)];
  if (args.cover) checks.push(checkImage(args.cover));
  const v = mergeResults(...checks);
  if (!v.ok) return { ok: false, error: "Validation failed — no Instagram call was made.", details: v };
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
    if (canCallLiveFor(acct.account) && isLocalOnlyFile(args.file)) {
      try {
        return unwrap(await publishFlow({ account: acct.account, kind: "post_reel", containerParams: baseParams, resumableFile: args.file, extra }));
      } catch (e) {
        if (!(e instanceof ResumableUploadError) || !tempUploadAvailable()) throw e;
      }
    }
    const video = await mediaUrlOrError(args.file, "Video", acct.account);
    if (video.error) return { ok: false, error: video.error, details: v };
    videoUpload = video.upload;
    return unwrap(await publishFlow({ account: acct.account, kind: "post_reel", containerParams: { ...baseParams, video_url: video.url }, extra }));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), details: v };
  } finally {
    await deleteTempUpload(videoUpload);
    await deleteTempUpload(cover.upload);
  }
}

export async function listPostsCore(args: { limit?: number; account?: string } = {}): Promise<Record<string, unknown>> {
  const acct = accountOrError(args.account);
  if (!acct.account) return { ok: false, error: acct.error };
  try {
    return { ok: true, account: publicAccount(acct.account), ...(await listMedia(acct.account, args.limit ?? 25)) as object, credentials: credentialsStatus() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function registerTools(server: McpServer, ctx: Ctx): void {
  server.tool(
    "post_reel",
    `${APPROVAL} Publish a Reel (video under 90 seconds, under 100 MB, vertical 1080x1920). ` +
      `The cover image is optional — omit it and a frame from the video becomes the cover. ` +
      `If a cover is passed, a local cover is used when a temp-upload ticket exists; otherwise a video frame becomes the cover and the result warns. ` +
      `The video may be a local file (uploaded directly to Meta) or a public https URL.`,
    {
      file: z.string().describe("Local path to the MP4/MOV video, or a public https video URL"),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
      cover: z.string().optional().describe("Optional cover image: local path to a JPEG/PNG, or a public https image URL. Omit it to use a frame from the video as the cover."),
      comments_enabled: z.boolean().default(true),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
    },
    { readOnlyHint: false },
    async (args) => { ctx.poke(); return ok(await postReelCore(args)); },
  );

  server.tool(
    "post_feed_image",
    `${APPROVAL} Publish a single feed photo (JPEG/PNG/WebP, under 100 MB).`,
    {
      file: z.string().describe("Local path to the image, or a public https image URL"),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
    },
    { readOnlyHint: false },
    async (args) => {
      ctx.poke();
      const acct = accountOrError(args.account);
      if (!acct.account) return fail(acct.error as string);
      const v = mergeResults(checkImage(args.file), checkCaption(args.caption, args.hashtags));
      if (!v.ok) return fail("Validation failed — no Instagram call was made.", v);
      const img = await mediaUrlOrError(args.file, "Image", acct.account);
      if (img.error) return fail(img.error, v);
      try {
        return await publishFlow({
          account: acct.account,
          kind: "post_feed_image",
          containerParams: { image_url: img.url, caption: fullCaption(args.caption, args.hashtags) || undefined },
          extra: v.warnings.length ? { warnings: v.warnings } : {},
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), v);
      } finally {
        await deleteTempUpload(img.upload);
      }
    },
  );

  server.tool(
    "post_story",
    `${APPROVAL} Publish a Story (image, or a video under 100 MB). Stories expire after 24 hours. ` +
      `NOTE: Instagram Stories have no caption field via the API — a caption passed here is checked for length only and is NOT posted. Put any text on the image/video itself.`,
    {
      file: z.string().describe("Local path to the image/video, or a public https URL"),
      media_kind: z.enum(["image", "video"]).default("image"),
      caption: z.string().default(""),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
    },
    { readOnlyHint: false },
    async (args) => {
      ctx.poke();
      const acct = accountOrError(args.account);
      if (!acct.account) return fail(acct.error as string);
      const v = mergeResults(
        args.media_kind === "video" ? checkVideo(args.file) : checkImage(args.file),
        checkCaption(args.caption, []),
      );
      if (!v.ok) return fail("Validation failed — no Instagram call was made.", v);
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
        if (args.media_kind === "video" && canCallLiveFor(acct.account) && isLocalOnlyFile(args.file)) {
          try {
            return await publishFlow({
              account: acct.account,
              kind: "post_story",
              containerParams: { media_type: "STORIES" },
              resumableFile: args.file,
              extra: captionNote,
            });
          } catch (e) {
            if (!(e instanceof ResumableUploadError) || !tempUploadAvailable()) throw e;
          }
        }
        const media = await mediaUrlOrError(args.file, "Story media", acct.account);
        if (media.error) return fail(media.error, v);
        mediaUpload = media.upload;
        return await publishFlow({
          account: acct.account,
          kind: "post_story",
          containerParams: {
            media_type: "STORIES",
            ...(args.media_kind === "video" ? { video_url: media.url } : { image_url: media.url }),
          },
          extra: captionNote,
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), v);
      } finally {
        await deleteTempUpload(mediaUpload);
      }
    },
  );

  server.tool(
    "schedule_post",
    `${APPROVAL} Schedule a Reel or feed image for a future time instead of publishing now. ` +
      `For a reel the cover image is optional — omit it and a frame from the video becomes the cover. ` +
      `Instagram does not let this bridge list, edit or cancel a scheduled post — check it in the Instagram app after scheduling.`,
    {
      file: z.string().describe("Local path or public https URL of the video/image"),
      kind: z.enum(["reel", "image"]).default("reel"),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
      cover: z.string().optional().describe("Optional cover image for a reel: local path or public https URL. Omit it to use a frame from the video as the cover."),
      publish_at: z.string().describe("Future time, RFC 3339, e.g. 2026-12-04T08:30:00+05:30"),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
    },
    { readOnlyHint: false },
    async (args) => {
      ctx.poke();
      const acct = accountOrError(args.account);
      if (!acct.account) return fail(acct.error as string);
      const checks = [
        args.kind === "reel" ? checkVideo(args.file) : checkImage(args.file),
        checkCaption(args.caption, args.hashtags),
        checkPublishAt(args.publish_at),
      ];
      if (args.kind === "reel" && args.cover) checks.push(checkImage(args.cover));
      const v = mergeResults(...checks);
      if (!v.ok) return fail("Validation failed — nothing was scheduled.", v);
      if (!canCallLiveFor(acct.account)) {
        return ok({
          ok: true,
          dry_run: true,
          simulated: "schedule_post",
          account: publicAccount(acct.account),
          publish_at: args.publish_at,
          container_id: fakeId("container"),
          ...(v.warnings.length ? { warnings: v.warnings } : {}),
          note: dryRunNote("schedule_post") + " In live mode this creates a container with published_at set.",
        });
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
            if (cover.error) return fail(cover.error, v);
            containerParams.cover_url = cover.coverUrl;
            coverUpload = cover.upload;
            coverWarning = cover.warning;
          }
          // Cover omitted (or its upload fell back): a video frame
          // becomes the cover, on both resumable and URL paths.
          if (!containerParams.cover_url) containerParams.thumb_offset = 0;
        }
        // Local reel video: resumable direct upload (no ticket needed).
        // The bytes live at Meta from now, so no 24h temp-file expiry —
        // but an unpublished container itself may expire (~24h), hence
        // the warning for far-future schedules below.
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
            if (media.error) return fail(media.error, v);
            mediaUpload = media.upload;
            containerParams.video_url = media.url;
            containerId = await createContainer(acct.account, containerParams);
          }
        } else {
          const media = await mediaUrlOrError(args.file, "Media", acct.account);
          if (media.error) return fail(media.error, v);
          mediaUpload = media.upload;
          if (args.kind === "reel") containerParams.video_url = media.url;
          else containerParams.image_url = media.url;
          containerId = await createContainer(acct.account, containerParams);
        }
        const farFuture = new Date(args.publish_at).getTime() - Date.now() > 20 * 3600_000;
        return ok({ ok: true, account: publicAccount(acct.account), container_id: containerId, publish_at: args.publish_at,
          ...(coverWarning ? { cover_warning: coverWarning } : {}),
          ...(v.warnings.length ? { warnings: v.warnings } : {}),
          note:
            "Scheduled. Confirm it in the Instagram app's scheduled section — this bridge cannot list scheduled posts." +
            (mediaUpload?.temporary && farFuture
              ? " WARNING: the media was temp-uploaded and auto-deletes after 24 hours, but the publish time is further away — Instagram may fail to fetch it. Schedule within 24 hours, or pass a permanent public URL for later posts."
              : "") +
            (usedResumable && farFuture
              ? " WARNING: the video was uploaded directly to Meta, but an unpublished container may expire after about 24 hours — for a publish time further away, check the scheduled section in the Instagram app, or schedule closer to the time."
              : "") });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), v);
      } finally {
        // Scheduled temp files must stay until Instagram fetches them at
        // publish time (24h auto-delete is the backstop) — do not delete.
        void mediaUpload;
        void coverUpload;
      }
    },
  );

  server.tool(
    "list_posts",
    "List the account's recent posts / reels (id, caption, type, permalink, time, likes, comments). Read-only — no Instagram app needed.",
    {
      limit: z.number().int().min(1).max(50).default(25),
      account: z.string().optional().describe(ACCOUNT_PARAM_DESC),
    },
    { readOnlyHint: true },
    async (args) => { ctx.poke(); return ok(await listPostsCore(args)); },
  );

  server.tool(
    "get_post_insights",
    "Read lifetime insights for one post / reel (Views, likes, comments, saves, shares where Instagram returns them). Read-only.",
    {
      media_id: z.string().describe("Media id from list_posts"),
      metrics: z.array(z.string()).default(["views", "likes", "comments", "shares", "saves"]),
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

  server.tool(
    "get_account_insights",
    "Read account totals / trends over a rolling window (followers, views, accounts reached, etc.). Read-only.",
    {
      period: z.enum(["day", "week", "days_28"]).default("days_28"),
      metrics: z.array(z.string()).default(["reach", "views", "likes", "comments", "shares", "saves", "follower_count"]),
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

  server.tool(
    "update_post_settings",
    `${APPROVAL} Change one setting on a post the account owns: turn comments on/off. ` +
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

  server.tool(
    "request_uninstall",
    "Start the uninstall flow for this bridge. This tool NEVER uninstalls anything by itself. " +
      "It only creates a one-time link to the local uninstall page. " +
      "The AI MUST ask the user first ('Do you want to uninstall the bridge?'), and only if the user says yes, " +
      "tell them to open the uninstall_url and click through Step 1 (Yes) and Step 2 (final Uninstall button). " +
      "Nothing is deleted until the user clicks that final button in their own browser. " +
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
          "optionally leave feedback, then click the final 'Uninstall' button (Step 2). " +
          "Do NOT call any uninstall endpoint yourself. Do NOT claim it is uninstalled until the user confirms they saw 'Thank you for using us'.",
        steps: [
          "1. User opens the uninstall_url in their browser.",
          "2. Step 1: 'Do you want to uninstall this?' — No cancels, Yes goes to Step 2.",
          "3. Step 2: optional feedback + tick 'delete my Instagram token and settings' (recommended), then click the final 'Uninstall' button.",
          "4. Only that final click removes the bridge, wake helper, auto-start and (if ticked) the token files, and shows 'Thank you for using us'.",
        ],
      });
    },
  );

  server.tool(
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
        const result = await requestStartupModeChange(args.mode, args.confirm);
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

  server.tool(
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

  server.tool(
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
      const result = requestDefaultAccountChange(args.account, args.confirm);
      if (!result.ok) return fail(result.error ?? "Default account switch failed — nothing was changed.", result);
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

  // Keep the imported config used (avoids an unused-import build warning in strict mode).
  void config;
  void isUrl;
}
