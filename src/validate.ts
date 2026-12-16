/**
 * validate.ts — every v1 rule, enforced BEFORE any Instagram call.
 * Limits (Instagram Graph API, verified Dec 2026):
 *  - Reel / video: < 100 MB, < 90 seconds, vertical 9:16, 1080x1920 preferred
 *  - Image: < 100 MB, JPEG/PNG/WebP
 *  - Caption (incl. hashtags): <= 2,200 characters
 *  - Cover image is optional (omitted = a video frame becomes the cover)
 *
 * Duration / resolution need ffprobe. If ffprobe is not installed the
 * check is skipped with a warning (the bridge says so in the result)
 * — it never silently pretends the check passed.
 */
import { statSync, existsSync, realpathSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { configDir, configJsonPath } from "./config.js";
import { extname, basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

export const MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MB
export const MAX_REEL_SECONDS = 90;
export const MAX_CAPTION_CHARS = 2200;

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  info: Record<string, unknown>;
}

export interface ProbeOptions {
  /** Folder checked for a bundled ffprobe (test seam). */
  exeDir?: string;
  /** Environment for the PATH lookup (test seam). */
  env?: NodeJS.ProcessEnv;
}

let ffprobeCache: boolean | null = null;

/** Is ffprobe available (bundled beside the program, or on PATH)? */
export function ffprobeAvailable(opts: ProbeOptions = {}): boolean {
  if (!opts.exeDir && !opts.env && ffprobeCache !== null) return ffprobeCache;
  const exeDir = opts.exeDir ?? dirname(process.execPath);
  const candidates = [
    join(exeDir, process.platform === "win32" ? "ffprobe.exe" : "ffprobe"),
    "ffprobe",
  ];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["-version"], { encoding: "utf-8", timeout: 3_000, windowsHide: true, env: opts.env ?? process.env });
      if (!opts.exeDir && !opts.env) ffprobeCache = true;
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") return true; // ran, even if unhappy
    }
  }
  if (!opts.exeDir && !opts.env) ffprobeCache = false;
  return false;
}

export const FFPROBE_MISSING_WARNING =
  "Duration could not be checked: ffprobe is not installed on this computer (the bridge still posts; Instagram rejects reels over 90 seconds). " +
  "Keep the video under 90 seconds, or install ffmpeg (which includes ffprobe) to enable the local check.";

function probeMedia(file: string, opts: ProbeOptions = {}): { duration?: number; width?: number; height?: number; ffprobeMissing?: boolean } {
  // Prefer an ffprobe bundled next to the bridge executable (the
  // installer can ship one so the 90s check always runs), then PATH.
  const exeDir = opts.exeDir ?? dirname(process.execPath);
  const candidates = [
    join(exeDir, process.platform === "win32" ? "ffprobe.exe" : "ffprobe"),
    "ffprobe",
  ];
  for (const bin of candidates) {
    try {
      const out = execFileSync(
        bin,
        ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", file],
        { encoding: "utf-8", timeout: 15_000, windowsHide: true, env: opts.env ?? process.env },
      );
      const j = JSON.parse(out) as {
        format?: { duration?: string };
        streams?: Array<{ width?: number; height?: number; codec_type?: string }>;
      };
      const video = j.streams?.find((s) => s.codec_type === "video");
      return {
        duration: j.format?.duration ? Number(j.format.duration) : undefined,
        width: video?.width,
        height: video?.height,
      };
    } catch (e) {
      // ENOENT = this candidate does not exist; try the next one.
      // Any other failure = ffprobe ran but could not read the file.
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") return {};
    }
  }
  return { ffprobeMissing: true };
}

export function isUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * File extension, ignoring any query string / fragment.
 * Public media URLs are often signed (S3 presigned, R2, Cloudinary…),
 * e.g. https://…/video.mp4?X-Amz-Signature=abc — extname() on the raw
 * string returns ".mp4?X-Amz-Signature=abc" and wrongly rejects it.
 */
export function extOf(pathOrUrl: string): string {
  if (isUrl(pathOrUrl)) {
    try {
      return extname(new URL(pathOrUrl).pathname).toLowerCase();
    } catch {
      return extname(pathOrUrl.split(/[?#]/)[0]).toLowerCase();
    }
  }
  return extname(pathOrUrl).toLowerCase();
}

/**
 * Local media must live inside an allowed folder (realpath-checked,
 * so symlinks cannot escape): default the user's home folder, plus
 * `media_folders` in config.json / BRIDGE_MEDIA_FOLDERS (path-list).
 * Bridge settings and credential folders are always refused, so a
 * prompt-injected AI cannot publish private files from elsewhere.
 */
export function mediaPathAllowed(pathOrUrl: string): { ok: boolean; error?: string } {
  if (isUrl(pathOrUrl)) return { ok: true };
  const home = homedir();
  const lexical = resolve(pathOrUrl);
  // Approval snapshots live in <settings>/approved-media — bridge-owned
  // exact-bytes copies, always allowed (GUI approve publishes them).
  try { for (const owned of ["approved-media", "scheduled-media", ".gui-uploads"]) {
      const snap = join(configDir(), owned);
      if (lexical.startsWith(snap + sep)) return { ok: true };
    } } catch { /* ignore */ }
  for (const d of [join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg")]) {
    if (lexical === d || lexical.startsWith(d + sep)) return { ok: false, error: "That file is inside a protected folder (bridge settings/credentials) and can never be posted." };
  }
  let real: string;
  try { real = realpathSync(pathOrUrl); } catch { return { ok: true }; } // not-found handled by caller
  const denied = [join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg")];
  try { denied.push(configDir()); } catch { /* ignore */ }
  for (const d of denied) {
    try { const rd = realpathSync(d); if (real === rd || real.startsWith(rd + sep)) return { ok: false, error: "That file is inside a protected folder (bridge settings/credentials) and can never be posted." }; } catch { /* absent */ }
  }
  const extra = (process.env.BRIDGE_MEDIA_FOLDERS || "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  let configured: string[] = [];
  try {
    {
      const cfg = JSON.parse(readFileSync(configJsonPath(), "utf8"));
      if (Array.isArray(cfg.media_folders)) configured = cfg.media_folders.map(String);
    }
  } catch { /* no config yet */ }
  const roots = [home, ...extra, ...configured];
  for (const root of roots) {
    try { const rr = realpathSync(resolve(root)); if (real === rr || real.startsWith(rr + sep)) return { ok: true }; } catch { /* absent root */ }
  }
  return { ok: false, error: `That file is outside the allowed media folders (your home folder by default). Move it into your home folder, or add its folder as "media_folders" in the bridge settings config.json. Nothing was posted.` };
}

export function checkFileExists(pathOrUrl: string, label: string): ValidationResult {
  const r: ValidationResult = { ok: true, errors: [], warnings: [], info: {} };
  if (isUrl(pathOrUrl)) {
    r.info[`${label}_url`] = pathOrUrl;
    r.warnings.push(`${label} is a URL — the bridge cannot check its size/duration locally; Instagram will reject it if it is over the limits.`);
    return r;
  }
  if (!existsSync(pathOrUrl)) {
    r.ok = false;
    r.errors.push(`${label} not found: ${pathOrUrl}`);
    return r;
  }
  const allowed = mediaPathAllowed(pathOrUrl);
  if (!allowed.ok) { r.ok = false; r.errors.push(allowed.error!); return r; }
  const size = statSync(pathOrUrl).size;
  r.info[`${label}_bytes`] = size;
  r.info[`${label}_file`] = basename(pathOrUrl);
  if (size >= MAX_FILE_BYTES) {
    r.ok = false;
    r.errors.push(`${label} is ${(size / 1024 / 1024).toFixed(1)} MB — Instagram limit is under 100 MB.`);
  }
  return r;
}

export function checkVideo(file: string, probeOpts: ProbeOptions = {}): ValidationResult {
  const r = checkFileExists(file, "video");
  if (!r.ok) return r;
  const ext = extOf(file);
  if (![".mp4", ".mov"].includes(ext)) {
    r.ok = false;
    r.errors.push(`Video must be MP4 or MOV, got "${ext}".`);
  }
  if (!isUrl(file)) {
    const probe = probeMedia(file, probeOpts);
    if (probe.duration !== undefined) {
      r.info.duration_seconds = Number(probe.duration.toFixed(2));
      if (probe.duration >= MAX_REEL_SECONDS) {
        r.ok = false;
        r.errors.push(
          `Video is ${probe.duration.toFixed(1)}s — Instagram API Reels are limited to under 90 seconds. ` +
            `Post a shorter cut, or post this one from the Instagram app (app allows up to 3 min).`,
        );
      }
    } else {
      r.warnings.push(
        probe.ffprobeMissing
          ? FFPROBE_MISSING_WARNING
          : "Duration could not be read from this file (ffprobe could not parse it) — the bridge still posts, but Instagram rejects reels over 90s and may reject a damaged file. Check the video plays correctly and is under 90 seconds.",
      );
    }
    if (probe.width && probe.height) {
      r.info.width = probe.width;
      r.info.height = probe.height;
      if (!(probe.width === 1080 && probe.height === 1920)) {
        r.warnings.push(`Video is ${probe.width}x${probe.height}, not 1080x1920 — Instagram prefers vertical 9:16 at 1080x1920.`);
      }
    }
  }
  return r;
}

export function checkImage(file: string): ValidationResult {
  const r = checkFileExists(file, "image");
  if (!r.ok) return r;
  const ext = extOf(file);
  if (![".jpg", ".jpeg", ".png", ".webp"].includes(ext)) {
    r.ok = false;
    r.errors.push(`Image must be JPEG, PNG or WebP, got "${ext}".`);
  }
  return r;
}

export function checkCaption(caption: string, hashtags: string[] = []): ValidationResult {
  const r: ValidationResult = { ok: true, errors: [], warnings: [], info: {} };
  const tags = hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`));
  const full = [caption.trim(), tags.join(" ")].filter(Boolean).join("\n\n");
  r.info.caption_chars = full.length;
  r.info.hashtag_count = tags.length;
  if (full.length > MAX_CAPTION_CHARS) {
    r.ok = false;
    r.errors.push(`Caption + hashtags is ${full.length} characters — Instagram limit is ${MAX_CAPTION_CHARS}. Shorten it by ${full.length - MAX_CAPTION_CHARS} characters.`);
  }
  if (tags.length > 30) r.warnings.push(`Instagram allows up to 30 hashtags; you gave ${tags.length}.`);
  return r;
}

export function checkPublishAt(publishAt: string): ValidationResult {
  const r: ValidationResult = { ok: true, errors: [], warnings: [], info: {} };
  const d = new Date(publishAt);
  if (Number.isNaN(d.getTime())) {
    r.ok = false;
    r.errors.push(`publish_at is not a valid date/time: "${publishAt}". Use RFC 3339, e.g. 2026-12-04T08:30:00+05:30.`);
    return r;
  }
  if (d.getTime() <= Date.now()) {
    r.ok = false;
    r.errors.push(`publish_at ${publishAt} is in the past. Schedule a future time.`);
  }
  r.info.publish_at = d.toISOString();
  return r;
}

export function mergeResults(...results: ValidationResult[]): ValidationResult {
  const out: ValidationResult = { ok: true, errors: [], warnings: [], info: {} };
  for (const r of results) {
    if (!r.ok) out.ok = false;
    out.errors.push(...r.errors);
    out.warnings.push(...r.warnings);
    Object.assign(out.info, r.info);
  }
  return out;
}
