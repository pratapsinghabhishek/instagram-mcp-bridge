/**
 * temp-upload.ts — local file -> temporary public URL, invisibly.
 *
 * Instagram's Graph API only accepts public https URLs for media.
 * The backend (backend/src/media.js) hosts a file briefly: upload
 * with the ticket issued at connect time (MEDIA_UPLOAD_TICKET, 24h /
 * 5 uploads), hand the public_url to Instagram, then DELETE it right
 * after the post succeeds. Files also auto-expire on the backend
 * (24h) if the delete is missed.
 *
 * Ticket renewal (2026-12-13): connect also saves a rotating
 * single-use refresh credential (MEDIA_REFRESH_TOKEN, 30-day sliding
 * expiry). When the ticket is missing/expired/used up, the bridge
 * trades it for a fresh ticket + replacement credential, saves both
 * to .env, and retries the upload once — no daily reconnect. Only
 * when refresh also fails does the user see "reconnect once".
 */
import { createReadStream, statSync } from "node:fs";
import { config } from "./config.js";
import { envPath, upsertEnvFile } from "./env-file.js";
import { isUrl } from "./validate.js";
import { resolveMediaUrl } from "./instagram.js";

export interface TempUpload {
  url: string;
  mediaId: string;
  deleteToken: string;
  /** True when this came from the temp backend (delete after posting). */
  temporary: boolean;
}

export function tempUploadAvailable(): boolean {
  return Boolean((config.mediaUploadTicket || config.mediaRefreshToken) && config.backendUrl);
}

let refreshInFlight: Promise<boolean> | null = null;

/**
 * Trade the refresh credential for a fresh ticket. Rotates the
 * credential, persists both to .env (0600) and updates the in-memory
 * config. Concurrent callers share one trade (the credential is
 * single-use — parallel trades would look like reuse to the backend).
 */
export function refreshUploadTicket(): Promise<boolean> {
  if (!config.mediaRefreshToken || !config.backendUrl) return Promise.resolve(false);
  refreshInFlight ??= (async () => {
    try {
      const res = await fetch(`${config.backendUrl}/media/ticket/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: config.mediaRefreshToken }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || typeof json.upload_ticket !== "string") return false;
      config.mediaUploadTicket = json.upload_ticket;
      const values: Record<string, string> = { MEDIA_UPLOAD_TICKET: json.upload_ticket };
      if (typeof json.refresh_token === "string" && json.refresh_token) {
        config.mediaRefreshToken = json.refresh_token;
        values.MEDIA_REFRESH_TOKEN = json.refresh_token;
      }
      try { upsertEnvFile(envPath(), values); } catch { /* in-memory copy still works this run */ }
      return true;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function attemptUpload(
  fileOrUrl: string,
): Promise<{ upload?: TempUpload; status?: number; message?: string }> {
  const size = statSync(fileOrUrl).size;
  const res = await fetch(`${config.backendUrl}/media/upload`, {
    method: "PUT",
    headers: {
      "X-Upload-Ticket": config.mediaUploadTicket,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(size),
    },
    // Stream the file — a 100 MB reel must not be buffered in RAM.
    body: createReadStream(fileOrUrl) as unknown as BodyInit,
    // Node's fetch requires duplex for stream bodies.
    duplex: "half",
  } as RequestInit);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof json.public_url !== "string") {
    return { status: res.status, message: String(json.message ?? json.error ?? "unknown error") };
  }
  return {
    upload: {
      url: json.public_url,
      mediaId: String(json.media_id ?? ""),
      deleteToken: String(json.delete_token ?? ""),
      temporary: true,
    },
  };
}

/**
 * Resolve a local file or URL to a public URL.
 * - http(s) URL or IG_PUBLIC_BASE_URL file: returned as before.
 * - Local file + ticket: temp-uploaded (streamed, not buffered);
 *   expired/used-up ticket auto-renews via the refresh credential.
 * - Local file, no ticket and no refresh: clear error telling the
 *   user to reconnect Instagram once — no Instagram call.
 */
export async function resolveMediaUrlWithUpload(
  fileOrUrl: string,
  label: string,
): Promise<{ upload?: TempUpload; error?: string }> {
  const direct = resolveMediaUrl(fileOrUrl);
  if (direct) return { upload: { url: direct, mediaId: "", deleteToken: "", temporary: false } };
  if (isUrl(fileOrUrl)) return { upload: { url: fileOrUrl, mediaId: "", deleteToken: "", temporary: false } };
  if (!tempUploadAvailable()) {
    return {
      error:
        `${label} "${fileOrUrl}" is a local file, and Instagram needs a public https URL for images. ` +
        `This bridge has no temp-upload ticket (tickets are issued by the one-click --connect login; ` +
        `the BYOA --setup route does not issue one, and local VIDEO files do not need one — they upload ` +
        `directly to Meta). For an image, pass a public https URL or set IG_PUBLIC_BASE_URL in .env. ` +
        `No Instagram call was made.`,
    };
  }
  try {
    if (!config.mediaUploadTicket) await refreshUploadTicket();
    let result = config.mediaUploadTicket
      ? await attemptUpload(fileOrUrl)
      : { status: 401, message: "no ticket" };
    if (!result.upload && result.status === 401 && (await refreshUploadTicket())) {
      result = await attemptUpload(fileOrUrl);
    }
    if (!result.upload) {
      const hint =
        result.status === 401
          ? " The temp-upload ticket is expired or used up and auto-renewal failed — reconnect once with the one-click login (--connect) for a fresh ticket, or pass a public https URL. (Local video files do not need a ticket.)"
          : "";
      return {
        error:
          `Temp-upload of ${label.toLowerCase()} failed (${result.status}: ${result.message}).${hint} ` +
          `No Instagram call was made.`,
      };
    }
    return { upload: result.upload };
  } catch (e) {
    return {
      error:
        `Temp-upload of ${label.toLowerCase()} could not reach the bridge backend (${config.backendUrl}): ` +
        `${e instanceof Error ? e.message : String(e)}. Check the internet connection and retry — no Instagram call was made.`,
    };
  }
}

/** Best-effort delete of a temp file after posting. Never throws. */
export async function deleteTempUpload(upload: TempUpload | undefined): Promise<void> {
  if (!upload?.temporary || !upload.mediaId || !upload.deleteToken) return;
  try {
    await fetch(`${config.backendUrl}/media/${encodeURIComponent(upload.mediaId)}`, {
      method: "DELETE",
      headers: { "X-Delete-Token": upload.deleteToken },
    });
  } catch {
    // Auto-expires on the backend within 24h — a missed delete is safe.
  }
}
