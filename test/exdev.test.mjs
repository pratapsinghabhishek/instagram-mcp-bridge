/**
 * exdev.test.mjs — cross-device rename (EXDEV) must not break moves,
 * and a failed cover upload must fall back to a video-frame cover
 * with a warning instead of failing the whole post.
 *
 * Run: npm run build && node --test test/exdev.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renameSyncWithFallback } from "../dist/fs-utils.js";

function exdev() {
  const e = new Error("EXDEV: cross-device link not permitted");
  e.code = "EXDEV";
  return e;
}

test("renameSyncWithFallback: EXDEV falls back to copy + unlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-exdev-"));
  const src = join(dir, "src.txt");
  const dest = join(dir, "dest.txt");
  writeFileSync(src, "hello");
  renameSyncWithFallback(src, dest, () => { throw exdev(); });
  assert.equal(readFileSync(dest, "utf-8"), "hello");
  assert.equal(existsSync(src), false);
});

test("renameSyncWithFallback: non-EXDEV errors still throw, src untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-exdev-"));
  const src = join(dir, "src.txt");
  writeFileSync(src, "hello");
  assert.throws(
    () => renameSyncWithFallback(src, join(dir, "dest.txt"), () => {
      const e = new Error("EPERM"); e.code = "EPERM"; throw e;
    }),
    /EPERM/,
  );
  assert.equal(existsSync(src), true);
});

test("coverOrThumb: cover upload failure warns and falls back, never errors", async () => {
  // Live account + ticket present, but backend unreachable -> the
  // temp-upload of the local cover fails (the live EXDEV case).
  process.env.IG_DRY_RUN = "false";
  process.env.MEDIA_UPLOAD_TICKET = "fake-ticket";
  process.env.BRIDGE_BACKEND_URL = "http://127.0.0.1:1";
  const { coverOrThumb } = await import("../dist/tools.js");
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-cover-"));
  const cover = join(dir, "cover.png");
  writeFileSync(cover, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const account = { id: "a", username: "a", ig_user_id: "123", ig_access_token: "fake" };
  const r = await coverOrThumb(cover, account);
  assert.equal(r.error, undefined);
  assert.equal(r.coverUrl, undefined);
  assert.match(r.warning, /cover image was NOT used/);
  assert.match(r.warning, /video frame/);
});
