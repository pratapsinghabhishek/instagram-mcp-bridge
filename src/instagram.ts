/**
 * instagram.ts — Meta Instagram Graph API client (NOT the Muse instagram-cli).
 *
 * Endpoints used (Graph API v21.0):
 *  POST /{ig-user-id}/media            create a media container
 *  POST /{ig-user-id}/media_publish    publish a finished container
 *  GET  /{ig-user-id}/media            list the account's media
 *  GET  /{ig-user-id}/insights         account insights
 *  GET  /{ig-media-id}/insights        per-post insights
 *  POST /{ig-media-id}                 only comment_enabled (turn comments on/off).
 *  Caption edit is NOT supported by Instagram Graph API — Meta documents no
 *  caption-edit endpoint for published media. Edit captions in the Instagram app.
 *  Verified 2026-12-03 via Meta docs / search: the only documented update for
 *  published media is POST /{ig-media-id} with comment_enabled.
 *
 * IMPORTANT — local files vs public URLs:
 * Instagram needs a PUBLIC https URL for video_url / image_url / cover_url.
 * A file on the user's PC is not reachable by Instagram's servers.
 * resolveMediaUrl() therefore:
 *   - passes a http(s) URL through unchanged,
 *   - builds one from IG_PUBLIC_BASE_URL + filename when that is set,
 *   - otherwise returns null, and the caller must fail with a clear
 *     message instead of calling Instagram (see tools.ts).
 * A temporary-upload helper is a planned later step, not v1.
 */
import { basename } from "node:path";
import { config, credentialsStatus } from "./config.js";
import { isUrl } from "./validate.js";
import { canCallLiveFor, publicAccount, type Account } from "./accounts.js";

export interface DryRunResult {
  dry_run: true;
  simulated: string;
  container_id: string;
  note: string;
}

function apiBase(): string {
  return `https://graph.facebook.com/${config.igApiVersion}`;
}

export function resolveMediaUrl(fileOrUrl: string): string | null {
  if (isUrl(fileOrUrl)) return fileOrUrl;
  if (config.publicBaseUrl) return `${config.publicBaseUrl}/${encodeURIComponent(basename(fileOrUrl))}`;
  return null;
}

export function dryRunNote(action: string): string {
  return (
    `DRY-RUN — no real Instagram call was made (${action}). ` +
    `${credentialsStatus()} ` +
    `Set IG_DRY_RUN=false with a real IG_USER_ID + IG_ACCESS_TOKEN in .env for a live post.`
  );
}

export function fakeId(prefix: string): string {
  return `${prefix}_dryrun_${Date.now().toString(36)}`;
}

async function graph(
  account: Account,
  path: string,
  method: "GET" | "POST" = "GET",
  params: Record<string, string | number | boolean | undefined> = {},
): Promise<unknown> {
  const body = new URLSearchParams();
  body.set("access_token", account.ig_access_token);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) body.set(k, String(v));
  }
  const url = `${apiBase()}${path}`;
  const res = await fetch(method === "GET" ? `${url}?${body}` : url, {
    method,
    headers: method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : undefined,
    body: method === "POST" ? body : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok || json.error) {
    const err = json.error as { message?: string; code?: number } | undefined;
    throw new Error(
      `Instagram Graph API error (${res.status}${err?.code ? ` / code ${err.code}` : ""}): ${err?.message ?? JSON.stringify(json)}`,
    );
  }
  return json;
}

export async function createContainer(account: Account, params: Record<string, string | number | boolean | undefined>): Promise<string> {
  if (!canCallLiveFor(account)) throw new Error("Live call blocked: " + credentialsStatus());
  const j = (await graph(account, `/${account.ig_user_id}/media`, "POST", params)) as { id?: string };
  if (!j.id) throw new Error("Instagram did not return a container id.");
  return j.id;
}

export async function publishContainer(account: Account, containerId: string): Promise<string> {
  if (!canCallLiveFor(account)) throw new Error("Live call blocked: " + credentialsStatus());
  const j = (await graph(account, `/${account.ig_user_id}/media_publish`, "POST", { creation_id: containerId })) as { id?: string };
  if (!j.id) throw new Error("Instagram did not return a published media id.");
  return j.id;
}

/** Poll until a video container is FINISHED, or time out with a clear error. */
export async function waitForContainer(account: Account, containerId: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const j = (await graph(account, `/${containerId}`, "GET", {
      fields: "status_code,status",
    })) as { status_code?: string; status?: string };
    if (j.status_code === "FINISHED") return;
    if (j.status_code === "ERROR") throw new Error(`Instagram container ${containerId} failed: ${j.status ?? "unknown error"}.`);
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(`Timed out waiting for Instagram to process container ${containerId}. It may still finish — check list_posts before retrying.`);
}

export async function listMedia(account: Account, limit = 25): Promise<unknown> {
  if (!canCallLiveFor(account)) {
    return {
      dry_run: true,
      simulated: "list_posts",
      account: publicAccount(account),
      note: dryRunNote("list_posts"),
      posts: [],
    };
  }
  return graph(account, `/${account.ig_user_id}/media`, "GET", {
    fields: "id,caption,media_type,media_url,permalink,timestamp,like_count,comments_count",
    limit,
  });
}

export async function accountInsights(account: Account, period: string, metrics: string[]): Promise<unknown> {
  if (!canCallLiveFor(account)) {
    return { dry_run: true, simulated: "get_account_insights", account: publicAccount(account), note: dryRunNote("get_account_insights"), data: [] };
  }
  return graph(account, `/${account.ig_user_id}/insights`, "GET", { metric: metrics.join(","), period });
}

export async function mediaInsights(account: Account, mediaId: string, metrics: string[]): Promise<unknown> {
  if (!canCallLiveFor(account)) {
    return { dry_run: true, simulated: "get_post_insights", account: publicAccount(account), note: dryRunNote("get_post_insights"), data: [] };
  }
  return graph(account, `/${mediaId}/insights`, "GET", { metric: metrics.join(",") });
}

export async function updateMedia(account: Account, mediaId: string, params: Record<string, string | boolean>): Promise<unknown> {
  // Graph API only supports comment_enabled here. Reject a caption edit explicitly
  // so a caller never thinks it worked — it must be done in the Instagram app.
  if ("caption" in params || "commenting_enabled" in params && typeof params.commenting_enabled !== "boolean") {
    throw new Error("Instagram Graph API does not allow editing a published post's caption. Edit the caption in the Instagram app. Only comments on/off (comment_enabled) can be changed via API.");
  }
  const allowed: Record<string, string | boolean> = {};
  if ("commenting_enabled" in params) allowed.comment_enabled = params.commenting_enabled as boolean;
  // Map legacy key name if present
  if ("comment_enabled" in params) allowed.comment_enabled = params.comment_enabled as boolean;
  if (!canCallLiveFor(account)) {
    return { dry_run: true, simulated: "update_media", media_id: mediaId, account: publicAccount(account), note: dryRunNote("update_media"), applied: allowed };
  }
  return graph(account, `/${mediaId}`, "POST", allowed);
}
