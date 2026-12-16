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
import { createReadStream, statSync } from "node:fs";
import { config, credentialsStatus } from "./config.js";
import { isUrl } from "./validate.js";
import { canCallLiveFor, publicAccount, type Account } from "./accounts.js";
import { sanitizeForOutput, redactSecretsInString } from "./sanitize.js";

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
      redactSecretsInString(`Instagram Graph API error (${res.status}${err?.code ? ` / code ${err.code}` : ""}): ${err?.message ?? JSON.stringify(sanitizeForOutput(json))}`),
    );
  }
  return sanitizeForOutput(json);
}

export async function createContainer(account: Account, params: Record<string, string | number | boolean | undefined>): Promise<string> {
  if (!canCallLiveFor(account)) throw new Error("Live call blocked: " + credentialsStatus());
  const j = (await graph(account, `/${account.ig_user_id}/media`, "POST", params)) as { id?: string };
  if (!j.id) throw new Error("Instagram did not return a container id.");
  return j.id;
}

/**
 * Resumable upload (2026-12-13, BYOA decoupling): Meta's official
 * direct-upload flow for video. POST /{ig}/media with
 * upload_type=resumable returns { id, uri } where uri is on
 * rupload.facebook.com; the bridge then POSTs the file bytes there
 * with the user's own token. No public URL, no bridge backend, no
 * upload ticket — so BYOA users (own Meta App, no --connect ticket)
 * can post local video files single-go, and the file never touches
 * Abhishek's backend. Documented for Facebook Login (for Business)
 * apps, which is exactly the BYOA setup route. Images have no
 * resumable path — they still need a public URL / temp-upload ticket.
 */
export class ResumableUploadError extends Error {
  /** "create" | "upload" — both happen BEFORE publish, so a caller may safely fall back. */
  stage: "create" | "upload";
  constructor(stage: "create" | "upload", message: string) {
    super(message);
    this.stage = stage;
  }
}

export async function createResumableContainer(
  account: Account,
  params: Record<string, string | number | boolean | undefined>,
): Promise<{ containerId: string; uploadUri: string }> {
  if (!canCallLiveFor(account)) throw new Error("Live call blocked: " + credentialsStatus());
  let j: { id?: string; uri?: string };
  try {
    j = (await graph(account, `/${account.ig_user_id}/media`, "POST", {
      ...params,
      upload_type: "resumable",
    })) as { id?: string; uri?: string };
  } catch (e) {
    throw new ResumableUploadError("create", e instanceof Error ? e.message : String(e));
  }
  if (!j.id || !j.uri) {
    throw new ResumableUploadError("create", "Instagram did not return a resumable upload session (id + uri).");
  }
  // Only ever send the token + file to Meta's upload host — never to a
  // URI some other response tried to substitute.
  let uri: URL;
  try {
    uri = new URL(j.uri);
  } catch {
    throw new ResumableUploadError("create", "Instagram returned an invalid resumable upload URI.");
  }
  if (uri.protocol !== "https:" || uri.hostname !== "rupload.facebook.com") {
    throw new ResumableUploadError("create", `Refusing resumable upload to unexpected host "${uri.hostname}" (expected rupload.facebook.com).`);
  }
  return { containerId: j.id, uploadUri: j.uri };
}

/** POST the local file bytes to the rupload URI. Streamed, never buffered. */
export async function uploadResumableVideo(
  account: Account,
  uploadUri: string,
  filePath: string,
): Promise<void> {
  const size = statSync(filePath).size;
  // Open the stream eagerly: callers publish from an approval
  // snapshot that is cleaned up as soon as the tool call returns,
  // so the fd must exist before fetch starts consuming lazily.
  const stream = createReadStream(filePath);
  await new Promise<void>((resolve, reject) => {
    stream.once("open", () => resolve());
    stream.once("error", reject);
  });
  let res: Response;
  try {
    res = await fetch(uploadUri, {
      method: "POST",
      headers: {
        Authorization: `OAuth ${account.ig_access_token}`,
        offset: "0",
        file_size: String(size),
        "Content-Type": "application/octet-stream",
      },
      body: stream as unknown as BodyInit,
      duplex: "half",
    } as RequestInit);
  } catch (e) {
    throw new ResumableUploadError("upload", `Could not reach Meta's upload host: ${e instanceof Error ? e.message : String(e)}`);
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || json.success === false) {
    const err = json.error as { message?: string } | undefined;
    throw new ResumableUploadError(
      "upload",
      redactSecretsInString(`Meta resumable upload failed (${res.status}): ${err?.message ?? JSON.stringify(sanitizeForOutput(json))}`),
    );
  }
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
  const j = (await graph(account, `/${account.ig_user_id}/media`, "GET", {
    fields: "id,caption,media_type,permalink,timestamp,like_count,comments_count",
    limit,
  })) as { data?: Array<Record<string, unknown>> };
  // Field allowlist: only these reach the AI (never raw Graph objects).
  // media_url dropped: long signed CDN URLs bloat AI output and expire; permalink is enough.
  const FIELDS = ["id","caption","media_type","permalink","timestamp","like_count","comments_count"];
  return { posts: (j.data ?? []).map((p) => Object.fromEntries(FIELDS.filter((f) => f in p).map((f) => [f, p[f]]))) };
}

/** Insight rows -> allowlisted fields only. */
function allowInsightRows(rows: unknown[]): unknown[] {
  return rows.map((r) => {
    const o = (r ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const f of ["name","period","title","description"]) if (f in o) out[f] = o[f];
    if (Array.isArray(o.values)) out.values = o.values.map((v) => {
      const x = (v ?? {}) as Record<string, unknown>;
      return { ...(x.value !== undefined ? { value: x.value } : {}), ...(x.end_time ? { end_time: x.end_time } : {}) };
    });
    const tv = o.total_value as Record<string, unknown> | undefined;
    if (tv && typeof tv === "object") out.total_value = { ...(tv.value !== undefined ? { value: tv.value } : {}) };
    return out;
  });
}
// Meta metric names differ by level: media insights use "saved",
// account insights use "saves". Normalize each level to its own name.
const normalizeMediaMetric = (m: string) => (m === "saves" ? "saved" : m);
const normalizeAccountMetric = (m: string) => (m === "saved" ? "saves" : m);
// Meta: these account metrics only return with metric_type=total_value
// AND period=day (days_28 etc. fail); reach is a time-series metric and
// follower_count only supports period=day.
const TOTAL_VALUE_METRICS = new Set(["views","likes","comments","shares","saves","total_interactions","accounts_engaged","profile_views","website_clicks"]);
const DAY_ONLY_SERIES = new Set(["follower_count"]);

export async function accountInsights(account: Account, period: string, metrics: string[]): Promise<unknown> {
  if (!canCallLiveFor(account)) {
    return { dry_run: true, simulated: "get_account_insights", account: publicAccount(account), note: dryRunNote("get_account_insights"), data: [] };
  }
  const wanted = [...new Set(metrics.map(normalizeAccountMetric))];
  const series = wanted.filter((m) => !TOTAL_VALUE_METRICS.has(m));
  const totals = wanted.filter((m) => TOTAL_VALUE_METRICS.has(m));
  const data: unknown[] = []; const warnings: string[] = [];
  const collect = async (label: string, fn: () => Promise<unknown>) => {
    try { const r = (await fn()) as { data?: unknown[] }; if (Array.isArray(r.data)) data.push(...r.data); }
    catch (e) { warnings.push(`${label}: ${e instanceof Error ? e.message : String(e)}`); }
  };
  const daySeries = series.filter((m) => DAY_ONLY_SERIES.has(m));
  const periodSeries = series.filter((m) => !DAY_ONLY_SERIES.has(m));
  if (periodSeries.length) await collect("time-series metrics", () => graph(account, `/${account.ig_user_id}/insights`, "GET", { metric: periodSeries.join(","), period }));
  if (daySeries.length) await collect("daily metrics", () => graph(account, `/${account.ig_user_id}/insights`, "GET", { metric: daySeries.join(","), period: "day" }));
  if (totals.length) await collect("total-value metrics", () => graph(account, `/${account.ig_user_id}/insights`, "GET", { metric: totals.join(","), period: "day", metric_type: "total_value" }));
  // Current follower/media counts live on the profile node, not insights.
  let profile: unknown = undefined;
  try { profile = await graph(account, `/${account.ig_user_id}`, "GET", { fields: "username,followers_count,follows_count,media_count" }); }
  catch (e) { warnings.push(`profile counts: ${e instanceof Error ? e.message : String(e)}`); }
  if (!data.length && !profile && warnings.length) throw new Error(warnings.join(" | "));
  const p = profile as Record<string, unknown> | undefined;
  const safeProfile = p ? Object.fromEntries(["username","followers_count","follows_count","media_count"].filter((f) => f in p).map((f) => [f, p[f]])) : undefined;
  return sanitizeForOutput({ data: allowInsightRows(data), ...(safeProfile ? { profile: safeProfile } : {}), ...(warnings.length ? { warnings } : {}) });
}

export async function mediaInsights(account: Account, mediaId: string, metrics: string[]): Promise<unknown> {
  if (!canCallLiveFor(account)) {
    return { dry_run: true, simulated: "get_post_insights", account: publicAccount(account), note: dryRunNote("get_post_insights"), data: [] };
  }
  const wanted = [...new Set(metrics.map(normalizeMediaMetric))];
  const j = (await graph(account, `/${mediaId}/insights`, "GET", { metric: wanted.join(",") })) as { data?: unknown[] };
  return { data: allowInsightRows(j.data ?? []) };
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
