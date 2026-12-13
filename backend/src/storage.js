/**
 * storage.js — pluggable storage for temporary media uploads.
 *
 * Interface every storage backend implements:
 *   save(mediaId, tmpPath, contentType) -> { bytes }
 *   urlFor(mediaId, contentType)        -> public https URL Instagram can fetch
 *   readStream(mediaId)                 -> readable stream (local only)
 *   delete(mediaId)                     -> boolean (true when something was removed)
 *   exists(mediaId)                     -> boolean
 *
 * Backends:
 *   LocalFilesystemStorage (MEDIA_STORAGE=local, default) — files under
 *     MEDIA_DIR, served by this backend at GET /media/:id. Dev + single-VM
 *     deploys. Files are deleted by the sweeper after MEDIA_TTL_HOURS.
 *   S3CompatibleStorage (MEDIA_STORAGE=s3) — Cloudflare R2 / AWS S3 via
 *     SigV4-signed PUT/GET/DELETE (see sigv4.js). Credentials come from
 *     S3_* env vars ONLY — never hard-coded. Files are fetched by Instagram
 *     straight from the bucket's public URL, never proxied through us.
 *     NOTE: the S3 path is implemented but UNTESTED against a live bucket
 *     (no bucket exists yet). The signing function itself IS tested against
 *     the AWS test vector (test/sigv4.test.js). Do not flip MEDIA_STORAGE=s3
 *     in production until one real upload round-trips against your bucket.
 */
import { createReadStream } from "node:fs";
import { rename, copyFile, unlink, stat, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { signRequest } from "./sigv4.js";

export class NotConfiguredError extends Error {
  constructor(message) {
    super(message);
    this.name = "NotConfiguredError";
  }
}

export class LocalFilesystemStorage {
  constructor({ dir, publicBaseUrl }) {
    if (!dir) throw new NotConfiguredError("MEDIA_DIR is not set");
    if (!publicBaseUrl) throw new NotConfiguredError("MEDIA_PUBLIC_BASE_URL is not set");
    this.dir = dir;
    this.publicBaseUrl = publicBaseUrl.replace(/\/$/, "");
  }

  async init() {
    await mkdir(this.dir, { recursive: true });
  }

  pathFor(mediaId) {
    // mediaId is server-generated (random hex + safe extension) — basename
    // is a second guard so a crafted id can never escape MEDIA_DIR.
    return join(this.dir, basename(mediaId));
  }

  async save(mediaId, tmpPath, _contentType, renameFn = rename) {
    await mkdir(this.dir, { recursive: true });
    try {
      await renameFn(tmpPath, this.pathFor(mediaId));
    } catch (err) {
      // Uploads land in os.tmpdir(), which is often a different
      // filesystem than MEDIA_DIR (tmpfs vs disk, C: vs D:) — rename
      // then fails with EXDEV. Copy + unlink works across devices.
      if (err.code !== "EXDEV") throw err;
      await copyFile(tmpPath, this.pathFor(mediaId));
      await unlink(tmpPath);
    }
    const { size } = await stat(this.pathFor(mediaId));
    return { bytes: size };
  }

  urlFor(mediaId) {
    return `${this.publicBaseUrl}/${encodeURIComponent(mediaId)}`;
  }

  readStream(mediaId) {
    return createReadStream(this.pathFor(mediaId));
  }

  async delete(mediaId) {
    try {
      await unlink(this.pathFor(mediaId));
      return true;
    } catch (err) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
  }

  async exists(mediaId) {
    try {
      await stat(this.pathFor(mediaId));
      return true;
    } catch {
      return false;
    }
  }
}

export class S3CompatibleStorage {
  constructor({ endpoint, bucket, region, accessKey, secretKey, publicBaseUrl }) {
    for (const [name, value] of [
      ["S3_ENDPOINT", endpoint],
      ["S3_BUCKET", bucket],
      ["S3_REGION", region],
      ["S3_ACCESS_KEY", accessKey],
      ["S3_SECRET_KEY", secretKey],
      ["S3_PUBLIC_BASE_URL", publicBaseUrl],
    ]) {
      if (!value) throw new NotConfiguredError(`${name} is not set — S3 storage is not configured`);
    }
    this.endpoint = endpoint.replace(/\/$/, "");
    this.bucket = bucket;
    this.region = region;
    this.accessKey = accessKey;
    this.secretKey = secretKey;
    this.publicBaseUrl = publicBaseUrl.replace(/\/$/, "");
  }

  async init() {
    // Nothing to create — the bucket must already exist (created in the
    // provider console). A failed first upload will surface the real error.
  }

  objectUrl(mediaId) {
    return `${this.endpoint}/${this.bucket}/${encodeURIComponent(mediaId)}`;
  }

  urlFor(mediaId) {
    return `${this.publicBaseUrl}/${encodeURIComponent(mediaId)}`;
  }

  async save(mediaId, tmpPath, contentType) {
    const { readFile } = await import("node:fs/promises");
    const body = await readFile(tmpPath);
    const url = this.objectUrl(mediaId);
    const headers = signRequest({
      method: "PUT",
      url,
      headers: { "content-type": contentType },
      body,
      accessKey: this.accessKey,
      secretKey: this.secretKey,
      region: this.region,
      includePayloadHash: true,
    });
    const res = await fetch(url, { method: "PUT", headers: { ...headers, "Content-Type": contentType }, body });
    if (!res.ok) throw new Error(`S3 upload failed (${res.status}): ${await res.text()}`);
    return { bytes: body.length };
  }

  // S3 objects are fetched by Instagram directly from the public URL —
  // the backend never proxies file bytes.
  readStream() {
    throw new Error("S3 storage serves files from the bucket's public URL, not through this backend");
  }

  async delete(mediaId) {
    const url = this.objectUrl(mediaId);
    const headers = signRequest({
      method: "DELETE",
      url,
      accessKey: this.accessKey,
      secretKey: this.secretKey,
      region: this.region,
      includePayloadHash: true,
    });
    const res = await fetch(url, { method: "DELETE", headers });
    if (res.status === 204 || res.status === 200) return true;
    if (res.status === 404) return false;
    throw new Error(`S3 delete failed (${res.status}): ${await res.text()}`);
  }

  async exists(mediaId) {
    const url = this.objectUrl(mediaId);
    const headers = signRequest({
      method: "GET",
      url,
      accessKey: this.accessKey,
      secretKey: this.secretKey,
      region: this.region,
      includePayloadHash: true,
    });
    const res = await fetch(url, { method: "GET", headers });
    return res.ok;
  }
}

/** Build the configured storage backend from env. Throws NotConfiguredError
 *  with a clear message when the chosen backend is missing its settings. */
export function createStorageFromEnv(env) {
  const kind = (env.MEDIA_STORAGE || "local").toLowerCase();
  if (kind === "s3") {
    return new S3CompatibleStorage({
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      region: env.S3_REGION,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: env.S3_SECRET_KEY,
      publicBaseUrl: env.S3_PUBLIC_BASE_URL,
    });
  }
  if (kind !== "local") throw new NotConfiguredError(`Unknown MEDIA_STORAGE=${kind} (use "local" or "s3")`);
  return new LocalFilesystemStorage({
    dir: env.MEDIA_DIR || "./data/media",
    publicBaseUrl: env.MEDIA_PUBLIC_BASE_URL || `${(env.BACKEND_PUBLIC_URL || "http://localhost:3000").replace(/\/$/, "")}/media`,
  });
}
