/**
 * tools.ts — the 10 v1 MCP tools: 8 posting / reading tools +
 * request_uninstall + set_startup_mode.
 *
 * APPROVAL RULE (design, not just code): a publish tool must only be
 * called after the user has approved the exact video, caption, hashtags
 * and settings. The bridge cannot see that approval; the calling AI is
 * responsible for asking first, exactly like the live Allow step today.
 * The tool descriptions say this, so any AI reading them knows the rule.
 *
 * The same rule applies to set_startup_mode: it never switches
 * silently. A call with confirm=false only returns a Yes/No prompt;
 * only confirm=true (after the user said Yes) changes anything.
 *
 * VIDEO JUDGING IS NOT IN V1: these tools check size / duration /
 * ratio / caption length only. Checking subtitles, titles, audio gaps
 * or visual quality is a separate project.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { config, canCallLive, credentialsStatus } from "./config.js";
import { checkVideo, checkImage, checkCaption, checkPublishAt, mergeResults, isUrl } from "./validate.js";
import {
  resolveMediaUrl,
  createContainer,
  publishContainer,
  waitForContainer,
  listMedia,
  accountInsights,
  mediaInsights,
  updateMedia,
  dryRunNote,
  fakeId,
} from "./instagram.js";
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

/** Local file -> public URL, or a clear error explaining the missing step. */
function mediaUrlOrError(fileOrUrl: string, label: string): { url?: string; error?: string } {
  const url = resolveMediaUrl(fileOrUrl);
  if (url) return { url };
  return {
    error:
      `${label} "${fileOrUrl}" is a local file, and Instagram needs a public https URL ` +
      `for it. Upload it to a public URL first (temporary hosting, S3, R2, etc.) and pass that URL, ` +
      `or set IG_PUBLIC_BASE_URL in .env to a folder where this file is publicly served. ` +
      `No Instagram call was made.`,
  };
}

async function publishFlow(args: {
  containerParams: Record<string, string | number | boolean | undefined>;
  kind: string;
  /** Extra fields merged into the returned payload (warnings, notes). */
  extra?: Record<string, unknown>;
}): Promise<{ content: { type: "text"; text: string }[] }> {
  if (!canCallLive()) {
    return ok({
      ok: true,
      dry_run: true,
      simulated: args.kind,
      container_id: fakeId("container"),
      media_id: fakeId("media"),
      note: dryRunNote(args.kind),
      ...(args.extra ?? {}),
    });
  }
  const containerId = await createContainer(args.containerParams);
  // Video containers need processing time; images are usually instant.
  await waitForContainer(containerId);
  const mediaId = await publishContainer(containerId);
  return ok({
    ok: true,
    media_id: mediaId,
    container_id: containerId,
    permalink: `https://www.instagram.com/p/${mediaId}/ (open the post in the app to confirm — the Graph API does not return the shortcode directly)`,
    note: "Posted. Verify the post in the Instagram app before telling the user it is live.",
    ...(args.extra ?? {}),
  });
}

export function registerTools(server: McpServer, ctx: Ctx): void {
  server.tool(
    "post_reel",
    `${APPROVAL} Publish a Reel (video under 90 seconds, under 100 MB, vertical 1080x1920). ` +
      `A cover image is required. The video must be a public https URL, or a local file when IG_PUBLIC_BASE_URL is set (see README).`,
    {
      file: z.string().describe("Local path to the MP4/MOV video, or a public https video URL"),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
      cover: z.string().describe("Local path to a JPEG/PNG cover image, or a public https image URL"),
      comments_enabled: z.boolean().default(true),
    },
    async (args) => {
      ctx.poke();
      const v = mergeResults(checkVideo(args.file), checkImage(args.cover), checkCaption(args.caption, args.hashtags));
      if (!v.ok) return fail("Validation failed — no Instagram call was made.", v);
      const video = mediaUrlOrError(args.file, "Video");
      if (video.error) return fail(video.error, v);
      const cover = mediaUrlOrError(args.cover, "Cover");
      if (cover.error) return fail(cover.error, v);
      try {
        return await publishFlow({
          kind: "post_reel",
          containerParams: {
            media_type: "REELS",
            video_url: video.url,
            cover_url: cover.url,
            caption: fullCaption(args.caption, args.hashtags) || undefined,
            thumb_offset: 0,
          },
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), v);
      }
    },
  );

  server.tool(
    "post_feed_image",
    `${APPROVAL} Publish a single feed photo (JPEG/PNG/WebP, under 100 MB).`,
    {
      file: z.string().describe("Local path to the image, or a public https image URL"),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
    },
    async (args) => {
      ctx.poke();
      const v = mergeResults(checkImage(args.file), checkCaption(args.caption, args.hashtags));
      if (!v.ok) return fail("Validation failed — no Instagram call was made.", v);
      const img = mediaUrlOrError(args.file, "Image");
      if (img.error) return fail(img.error, v);
      try {
        return await publishFlow({
          kind: "post_feed_image",
          containerParams: { image_url: img.url, caption: fullCaption(args.caption, args.hashtags) || undefined },
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), v);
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
    },
    async (args) => {
      ctx.poke();
      const v = mergeResults(
        args.media_kind === "video" ? checkVideo(args.file) : checkImage(args.file),
        checkCaption(args.caption, []),
      );
      if (!v.ok) return fail("Validation failed — no Instagram call was made.", v);
      const media = mediaUrlOrError(args.file, "Story media");
      if (media.error) return fail(media.error, v);
      // Stories carry no caption via the Graph API — never pretend one was posted.
      const captionNote = args.caption.trim()
        ? { caption_ignored_warning: "Stories have no caption field in the Instagram Graph API, so the caption you passed was NOT posted. Put text on the image/video itself if you need words on the story." }
        : {};
      try {
        return await publishFlow({
          kind: "post_story",
          containerParams: {
            media_type: "STORIES",
            ...(args.media_kind === "video" ? { video_url: media.url } : { image_url: media.url }),
          },
          extra: captionNote,
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), v);
      }
    },
  );

  server.tool(
    "schedule_post",
    `${APPROVAL} Schedule a Reel or feed image for a future time instead of publishing now. ` +
      `Instagram does not let this bridge list, edit or cancel a scheduled post — check it in the Instagram app after scheduling.`,
    {
      file: z.string().describe("Local path or public https URL of the video/image"),
      kind: z.enum(["reel", "image"]).default("reel"),
      caption: z.string().default(""),
      hashtags: z.array(z.string()).default([]),
      cover: z.string().optional().describe("Cover image for a reel (required for reels)"),
      publish_at: z.string().describe("Future time, RFC 3339, e.g. 2026-12-04T08:30:00+05:30"),
    },
    async (args) => {
      ctx.poke();
      const checks = [
        args.kind === "reel" ? checkVideo(args.file) : checkImage(args.file),
        checkCaption(args.caption, args.hashtags),
        checkPublishAt(args.publish_at),
      ];
      if (args.kind === "reel" && args.cover) checks.push(checkImage(args.cover));
      const v = mergeResults(...checks);
      if (!v.ok) return fail("Validation failed — nothing was scheduled.", v);
      if (args.kind === "reel" && !args.cover) return fail("A reel needs a cover image. Pass 'cover'.", v);
      const media = mediaUrlOrError(args.file, "Media");
      if (media.error) return fail(media.error, v);
      if (!canCallLive()) {
        return ok({
          ok: true,
          dry_run: true,
          simulated: "schedule_post",
          publish_at: args.publish_at,
          container_id: fakeId("container"),
          note: dryRunNote("schedule_post") + " In live mode this creates a container with published_at set.",
        });
      }
      try {
        const containerParams: Record<string, string | number | boolean | undefined> = {
          caption: fullCaption(args.caption, args.hashtags) || undefined,
          published_at: args.publish_at,
        };
        if (args.kind === "reel") {
          containerParams.media_type = "REELS";
          containerParams.video_url = media.url;
          const cover = mediaUrlOrError(args.cover as string, "Cover");
          if (cover.error) return fail(cover.error, v);
          containerParams.cover_url = cover.url;
        } else {
          containerParams.image_url = media.url;
        }
        const containerId = await createContainer(containerParams);
        return ok({ ok: true, container_id: containerId, publish_at: args.publish_at, note: "Scheduled. Confirm it in the Instagram app's scheduled section — this bridge cannot list scheduled posts." });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), v);
      }
    },
  );

  server.tool(
    "list_posts",
    "List the account's recent posts / reels (id, caption, type, permalink, time, likes, comments). Read-only — no Instagram app needed.",
    { limit: z.number().int().min(1).max(50).default(25) },
    async (args) => {
      ctx.poke();
      try {
        return ok({ ok: true, ...(await listMedia(args.limit)) as object, credentials: credentialsStatus() });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "get_post_insights",
    "Read lifetime insights for one post / reel (Views, likes, comments, saves, shares where Instagram returns them). Read-only.",
    {
      media_id: z.string().describe("Media id from list_posts"),
      metrics: z.array(z.string()).default(["views", "likes", "comments", "shares", "saves"]),
    },
    async (args) => {
      ctx.poke();
      try {
        return ok({ ok: true, media_id: args.media_id, ...(await mediaInsights(args.media_id, args.metrics)) as object });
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
    },
    async (args) => {
      ctx.poke();
      try {
        return ok({ ok: true, ...(await accountInsights(args.period, args.metrics)) as object });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.tool(
    "update_post_settings",
    `${APPROVAL} Change one setting on a post the account owns: turn comments on/off. ` +
      `Note: Instagram Graph API does NOT allow editing a published post's caption — edit captions in the Instagram app.`,
    { media_id: z.string(), comments_enabled: z.boolean() },
    async (args) => {
      ctx.poke();
      try {
        return ok({
          ok: true,
          media_id: args.media_id,
          ...(await updateMedia(args.media_id, { commenting_enabled: args.comments_enabled })) as object,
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
      "the full bridge still shuts itself off after 5 min idle. " +
      "on_demand: nothing runs at login; you start the bridge yourself when you want to post. " +
      "The mode is saved to config.json (startup_mode) and the OS auto-start entry is created/removed " +
      "(Windows: HKCU Run value, user hive, no admin; macOS: LaunchAgent plist; Linux: autostart .desktop file). " +
      "If the OS entry cannot be changed, the mode is NOT saved and the tool returns a clear error.",
    {
      mode: z.enum(["auto_start", "on_demand"]).describe("The startup mode to switch to"),
      confirm: z.boolean().default(false).describe("Must be true ONLY after the user said Yes to the switch. With false, nothing changes — the tool only returns the confirmation question."),
    },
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
                ? "A tiny wake helper (5–10 MB RAM) will start when your PC turns on, so your AI can wake the bridge when you need to post. It still turns itself off after 5 minutes idle."
                : "Nothing will run when your PC turns on. You start the bridge yourself (double-click / On button) when you want to post.") +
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
            note: `Already in ${result.current_mode} mode — nothing was changed, no reinstall needed.`,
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

  // Keep the imported config used (avoids an unused-import build warning in strict mode).
  void config;
  void isUrl;
}
