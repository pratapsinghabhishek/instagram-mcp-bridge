/**
 * resumable.test.mjs — Meta resumable (direct) video upload, fake Graph.
 * No real Meta call, no real token. Run after `npm run build`:
 *   node --test test/resumable.test.mjs
 *
 * Why this exists: BYOA users have no backend temp-upload ticket, so
 * local video files must go straight to Meta (rupload.facebook.com)
 * with the user's own token — never to the bridge backend.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.IG_DRY_RUN = "false";
const { createResumableContainer, uploadResumableVideo, ResumableUploadError } =
  await import("../dist/instagram.js");

const account = { id: "a1", username: "tester", ig_user_id: "123", ig_access_token: "fake-token" };

function fakeFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return calls;
}
const jsonRes = (obj, ok = true, status = 200) => ({
  ok,
  status,
  json: async () => obj,
});

test("create resumable container sends upload_type=resumable, no video_url", async () => {
  const calls = fakeFetch(async () =>
    jsonRes({ id: "cont1", uri: "https://rupload.facebook.com/ig-api-upload/v21.0/cont1" }));
  const s = await createResumableContainer(account, { media_type: "REELS", caption: "hi" });
  assert.equal(s.containerId, "cont1");
  assert.match(s.uploadUri, /^https:\/\/rupload\.facebook\.com\//);
  const body = String(calls[0].init.body);
  assert.match(body, /upload_type=resumable/);
  assert.doesNotMatch(body, /video_url/);
});

test("refuses a non-Meta upload host (token must never go elsewhere)", async () => {
  fakeFetch(async () => jsonRes({ id: "c", uri: "https://evil.example.com/upload" }));
  await assert.rejects(
    () => createResumableContainer(account, { media_type: "REELS" }),
    (e) => e instanceof ResumableUploadError && e.stage === "create",
  );
});

test("graph error becomes ResumableUploadError stage=create (safe to fall back)", async () => {
  fakeFetch(async () => jsonRes({ error: { message: "upload_type not supported", code: 100 } }, false, 400));
  await assert.rejects(
    () => createResumableContainer(account, { media_type: "REELS" }),
    (e) => e instanceof ResumableUploadError && e.stage === "create",
  );
});

test("upload posts bytes with OAuth header, offset 0, file_size; token not in URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-resumable-"));
  const file = join(dir, "reel.mp4");
  writeFileSync(file, Buffer.alloc(2048, 3));
  const calls = fakeFetch(async () => jsonRes({ success: true }));
  await uploadResumableVideo(account, "https://rupload.facebook.com/ig-api-upload/v21.0/cont1", file);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].url, /fake-token/);
  assert.equal(calls[0].init.headers.Authorization, "OAuth fake-token");
  assert.equal(calls[0].init.headers.offset, "0");
  assert.equal(calls[0].init.headers.file_size, "2048");
});

test("upload failure becomes stage=upload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-resumable-"));
  const file = join(dir, "reel.mp4");
  writeFileSync(file, Buffer.alloc(10, 1));
  fakeFetch(async () => jsonRes({ error: { message: "bad offset" } }, false, 400));
  await assert.rejects(
    () => uploadResumableVideo(account, "https://rupload.facebook.com/x", file),
    (e) => e instanceof ResumableUploadError && e.stage === "upload",
  );
});
