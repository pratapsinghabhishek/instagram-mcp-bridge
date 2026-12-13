/**
 * media.js — temporary public media URLs for Instagram Graph API posts.
 *
 * Why this exists: Instagram needs a PUBLIC https URL for every video /
 * image. A file on the user's PC is not reachable by Instagram's servers.
 * This backend gives the local bridge a place to put a file for a short
 * time and get a public URL back — then the file is deleted.
 *
 * How abuse is limited (this endpoint is public by nature, so it must be
 * gated — it is NOT an open file host):
 *   1. Uploads need a short-lived upload ticket, issued only after a
 *      successful OAuth (POST /media/ticket with the one-time delivery
 *      token). No ticket = no upload. Tickets live 24h, max 5 uploads; a rotating single-use refresh
 *      credential (30-day sliding expiry) renews them without reconnect.
 *   2. Files are capped at 100 MB (Instagram's own limit) and checked by
 *      magic bytes — only mp4 / mov / jpg / png / webp are accepted.
 *   3. Every upload auto-expires after MEDIA_TTL_HOURS (default 24h) and
 *      the sweeper deletes the file + its DB row. The bridge should also
 *      DELETE the file right after the post succeeds.
 *   4. Per-IP rate limits (see server.js): 10 uploads/hour/IP.
 *   5. No file is ever executed or rendered as HTML — served with the
 *      exact content-type and Content-Disposition: inline, nosniff.
 *
 * The local bridge deletes the file after posting with
 *   DELETE /media/:id  (header X-Delete-Token: <delete_token from upload>)
 */
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomToken, hashToken, hashEquals } from "./security.js";
import {
  createUploadTicket as dbCreateTicket,
  consumeUploadTicketUse,
  createRefreshToken,
  getRefreshToken,
  rotateRefreshToken,
  revokeRefreshTokensForUser,
  countRecentTickets,
  getUploadTicket,
  insertMedia,
  getMedia,
  deleteMediaRow,
  listExpiredMedia,
  bumpServedCount,
} from "./dbAdapter.js";

export const MAX_MEDIA_BYTES = 100 * 1024 * 1024; // 100 MB — Instagram's limit

const ALLOWED = [
  { ext: "mp4", contentType: "video/mp4", magic: (b) => b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp" },
  { ext: "mov", contentType: "video/quicktime", magic: (b) => b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp" },
  { ext: "jpg", contentType: "image/jpeg", magic: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: "png", contentType: "image/png", magic: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: "webp", contentType: "image/webp", magic: (b) => b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
];

/** Sniff the file type from the first bytes. Returns the ALLOWED entry or null. */
export function sniffType(head) {
  for (const t of ALLOWED) {
    try {
      if (t.magic(head)) return t;
    } catch {
      // ignore — a short buffer simply does not match
    }
  }
  return null;
}

export const MAX_TICKETS_PER_USER_PER_DAY = 5;

/**
 * Issue an upload ticket after OAuth. The caller proves OAuth happened by
 * presenting the one-time delivery token the local installer received.
 * Returns { ticket, expiresAt, maxUploads } or null when the token is
 * unknown / already used / expired.
 *
 * CAP (added in the 2026-12-03 security audit): a delivery token used to
 * mint unlimited tickets (each good for 5 uploads) — anyone who saw the
 * token could keep minting. Now at most 5 tickets per IG user per 24h;
 * after that the user reconnects Instagram for a fresh delivery token.
 */
export async function issueUploadTicket(db, { findCompletedStateByDeliveryToken }, deliveryToken) {
  const completed = await findCompletedStateByDeliveryToken(db, deliveryToken);
  if (!completed) return null;
  if ((await countRecentTickets(db, completed.ig_user_id_hash)) >= MAX_TICKETS_PER_USER_PER_DAY) return null;
  const ticket = randomToken(32);
  const issued = await dbCreateTicket(db, { ticket, igUserIdHash: completed.ig_user_id_hash });
  // Also mint the rotating refresh credential so the bridge can renew
  // tickets without a daily Instagram reconnect (see refreshUploadTicket).
  const refresh = await createRefreshToken(db, { token: randomToken(32), igUserIdHash: completed.ig_user_id_hash });
  return { ...issued, refreshToken: refresh.token, refreshExpiresAt: refresh.expiresAt };
}

/**
 * Trade a refresh credential for a fresh upload ticket + a NEW
 * refresh credential (rotation). Design (2026-12-13):
 *   - The credential is single-use: presenting it revokes it and
 *     issues its replacement, with a 30-day sliding expiry. It can
 *     ONLY mint upload tickets (still capped at
 *     MAX_TICKETS_PER_USER_PER_DAY per user per 24h, each ticket
 *     24h/5 uploads) — it is not an unrestricted upload credential
 *     and never touches Instagram.
 *   - Reuse detection: presenting an already-rotated credential
 *     means it leaked or was replayed — every active credential for
 *     that user is revoked and the user reconnects Instagram once.
 *     (Tradeoff: if a rotation response is lost in transit, the next
 *     attempt looks like reuse and forces that one reconnect.)
 *   - The daily ticket cap is checked BEFORE rotation, so hitting
 *     the cap never burns the credential.
 * Returns { ticket, expiresAt, maxUploads, refreshToken,
 * refreshExpiresAt } or null.
 */
export async function refreshUploadTicket(db, refreshToken) {
  if (!refreshToken || typeof refreshToken !== "string") return null;
  const row = await getRefreshToken(db, refreshToken);
  if (!row) return null;
  if (row.revoked_at) {
    await revokeRefreshTokensForUser(db, row.ig_user_id_hash);
    return null;
  }
  if (row.expires_at <= Date.now()) return null;
  if ((await countRecentTickets(db, row.ig_user_id_hash)) >= MAX_TICKETS_PER_USER_PER_DAY) return null;
  const rotated = await rotateRefreshToken(db, refreshToken);
  if (!rotated) return null; // lost a concurrent rotation race
  const issued = await dbCreateTicket(db, { ticket: randomToken(32), igUserIdHash: row.ig_user_id_hash });
  const refresh = await createRefreshToken(db, { token: randomToken(32), igUserIdHash: row.ig_user_id_hash });
  return { ...issued, refreshToken: refresh.token, refreshExpiresAt: refresh.expiresAt };
}

/**
 * Handle PUT /media/upload — raw bytes in the body, ticket in the
 * X-Upload-Ticket header. Streams to a temp file (never buffers 100 MB
 * in memory), enforces the size cap while streaming, sniffs the type,
 * then moves the file into storage.
 *
 * Returns { status, json } for the server to send.
 */
export async function handleUpload(req, { db, storage, ttlMs }) {
  const ticket = req.headers["x-upload-ticket"];
  if (!ticket || typeof ticket !== "string") {
    return { status: 401, json: { error: "missing_upload_ticket", message: "Send header X-Upload-Ticket. Get one from POST /media/ticket after connecting Instagram." } };
  }
  const ticketRow = await getUploadTicket(db, ticket);
  if (!ticketRow) {
    return { status: 401, json: { error: "invalid_upload_ticket", message: "Upload ticket is unknown, expired, or used up (max 5 uploads per ticket, 24h). Reconnect Instagram to get a new one." } };
  }

  const tmpPath = join(tmpdir(), `ig-bridge-upload-${randomBytes(8).toString("hex")}`);
  let bytes = 0;
  let tooBig = false;
  const head = Buffer.alloc(16);
  let headLen = 0;
  try {
    await new Promise((resolvePromise, rejectPromise) => {
      const out = createWriteStream(tmpPath);
      req.on("data", (chunk) => {
        bytes += chunk.length;
        if (headLen < 16) {
          const take = Math.min(16 - headLen, chunk.length);
          chunk.copy(head, headLen, 0, take);
          headLen += take;
        }
        if (bytes > MAX_MEDIA_BYTES) {
          tooBig = true;
          req.destroy();
          out.destroy();
          rejectPromise(new Error("too_big"));
          return;
        }
        out.write(chunk);
      });
      req.on("end", () => out.end(resolvePromise));
      req.on("error", rejectPromise);
      out.on("error", rejectPromise);
    });
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    if (tooBig || err.message === "too_big") {
      return { status: 413, json: { error: "file_too_big", message: "File is over 100 MB — Instagram's limit. Compress it first." } };
    }
    return { status: 400, json: { error: "upload_failed", message: `Could not read the upload: ${err.message}` } };
  }

  if (bytes === 0) {
    await unlink(tmpPath).catch(() => {});
    return { status: 400, json: { error: "empty_file", message: "Uploaded file is empty." } };
  }
  const type = sniffType(head.subarray(0, headLen));
  if (!type) {
    await unlink(tmpPath).catch(() => {});
    return { status: 415, json: { error: "unsupported_type", message: "Only mp4 / mov / jpg / png / webp files are accepted (checked by file contents, not extension)." } };
  }

  // Count the upload against the ticket only now — a rejected file costs nothing.
  const used = await consumeUploadTicketUse(db, ticket);
  if (!used) {
    await unlink(tmpPath).catch(() => {});
    return { status: 401, json: { error: "invalid_upload_ticket", message: "Upload ticket was used up while uploading. Get a new one." } };
  }

  const mediaId = `${randomBytes(16).toString("hex")}.${type.ext}`;
  const deleteToken = randomToken(32);
  const expiresAt = Date.now() + ttlMs;
  try {
    const saved = await storage.save(mediaId, tmpPath, type.contentType);
    await insertMedia(db, {
      mediaId,
      igUserIdHash: ticketRow.ig_user_id_hash,
      contentType: type.contentType,
      bytes: saved.bytes,
      deleteToken,
      expiresAt,
    });
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    return { status: 500, json: { error: "storage_failed", message: `Could not store the file: ${err.message}` } };
  }
  return {
    status: 201,
    json: {
      media_id: mediaId,
      public_url: storage.urlFor(mediaId),
      content_type: type.contentType,
      bytes,
      expires_at: new Date(expiresAt).toISOString(),
      delete_token: deleteToken,
      note: "Give public_url to Instagram as video_url / image_url / cover_url. Delete it with DELETE /media/:id right after the post succeeds — it auto-deletes at expires_at anyway.",
    },
  };
}

/** GET /media/:id — serve a temp file (local storage only; S3 serves direct). */
export async function handleServe(req, res, { db, storage }) {
  const mediaId = decodeURIComponent(req.url.split("/").pop().split("?")[0]);
  const row = await getMedia(db, mediaId);
  if (!row || row.expires_at <= Date.now()) {
    return { status: 404, json: { error: "not_found", message: "No such media, or it already expired and was deleted." } };
  }
  if (typeof storage.readStream !== "function") {
    return { status: 500, json: { error: "not_served_here", message: "This storage backend serves files from its own public URL." } };
  }
  try {
    await bumpServedCount(db, mediaId);
    res.writeHead(200, {
      "Content-Type": row.content_type,
      "Content-Length": row.bytes,
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      // Temp files are deleted after the post (or after 24h). Never let a
      // shared cache keep serving a file the owner deleted — private,
      // no-store (Instagram fetches it fresh; the 24h expiry still applies).
      "Cache-Control": "private, no-store",
    });
    storage.readStream(mediaId).pipe(res);
    return { streamed: true };
  } catch {
    return { status: 404, json: { error: "not_found", message: "File is gone from storage." } };
  }
}

/** DELETE /media/:id — needs the delete_token returned at upload time. */
export async function handleDelete(req, { db, storage }) {
  const mediaId = decodeURIComponent(req.url.split("/").pop().split("?")[0]);
  const deleteToken = req.headers["x-delete-token"];
  const row = await getMedia(db, mediaId);
  if (!row) return { status: 404, json: { error: "not_found", message: "No such media." } };
  if (!deleteToken || !hashEquals(hashToken(String(deleteToken)), row.delete_token_hash)) {
    return { status: 403, json: { error: "wrong_delete_token", message: "Send the delete_token returned when the file was uploaded (header X-Delete-Token)." } };
  }
  await storage.delete(mediaId).catch(() => {});
  await deleteMediaRow(db, mediaId);
  return { status: 200, json: { deleted: true, media_id: mediaId } };
}

/** Delete every expired temp file (DB row + stored file). Runs hourly. */
export async function sweepExpired(db, storage) {
  const expired = await listExpiredMedia(db);
  let deleted = 0;
  for (const { media_id } of expired) {
    try {
      await storage.delete(media_id);
    } catch {
      // file may already be gone — the DB row is still removed below
    }
    if (await deleteMediaRow(db, media_id)) deleted += 1;
  }
  return { checked: expired.length, deleted };
}
