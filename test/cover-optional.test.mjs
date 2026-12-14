/**
 * cover-optional.test.mjs — reel cover is OPTIONAL (live Codex finding
 * 2026-12-13: post_reel's mandatory cover blocked a no-cover retry when
 * the local cover upload hit EXDEV).
 *
 * Omitted cover must mean thumb_offset (a video frame becomes the
 * cover) on BOTH paths: local file via Meta resumable upload, and
 * public video URL via video_url. Same for schedule_post.
 *
 * Fake Graph only — no real Meta call, no real token.
 * Run: npm run build && node --test test/cover-optional.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolated fake account, live mode, before importing the bridge.
const home = mkdtempSync(join(tmpdir(), "ig-bridge-cover-opt-"));
writeFileSync(
  join(home, "config.json"),
  JSON.stringify({
    accounts: [{ id: "tester", username: "tester", ig_user_id: "123", ig_access_token: "fake-token" }],
    default_account_id: "tester", approval_mode: "auto",
  }),
);
process.env.BRIDGE_HOME = home;
process.env.IG_DRY_RUN = "false";
process.env.BRIDGE_TOKEN_STORE = "off";
process.env.BRIDGE_MEDIA_FOLDERS = tmpdir();
delete process.env.MEDIA_UPLOAD_TICKET;
delete process.env.IG_PUBLIC_BASE_URL;

const { registerTools } = await import("../dist/tools.js");

// Capture tool definitions + handlers without a real MCP server.
const tools = new Map();
registerTools(
  { tool: (name, description, schema, annotations, handler) => tools.set(name, { description, schema, annotations, handler }) },
  { poke: () => {} },
);

const jsonRes = (obj) => ({ ok: true, status: 200, json: async () => obj });

/** Fake Graph + rupload. Returns the container-create bodies seen. */
function fakeGraph() {
  const containers = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://rupload.facebook.com/")) return jsonRes({ success: true });
    if (u.includes("/media_publish")) return jsonRes({ id: "media1" });
    if (init.method === "POST" && u.includes("/123/media")) {
      const body = new URLSearchParams(String(init.body));
      containers.push(body);
      if (body.get("upload_type") === "resumable") {
        return jsonRes({ id: "cont1", uri: "https://rupload.facebook.com/ig-api-upload/v21.0/cont1" });
      }
      return jsonRes({ id: "cont1" });
    }
    if (u.includes("/cont1")) return jsonRes({ status_code: "FINISHED" });
    throw new Error(`Unexpected fetch in test: ${u}`);
  };
  return containers;
}

function localVideo() {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-cover-video-"));
  const file = join(dir, "reel.mp4");
  writeFileSync(file, Buffer.alloc(2048, 7));
  return file;
}

const payload = (r) => JSON.parse(r.content[0].text);
/** Ask mode: draft first (snapshot + approval_id), then approved re-call. */
async function approved(name, args) {
  const draft = payload(await tools.get(name).handler(args));
  if (!draft.approval_id) return draft;
  return payload(await tools.get(name).handler({ ...args, approval_id: draft.approval_id }));
}
const future = () => new Date(Date.now() + 3600_000).toISOString();

test("schema: cover is optional on post_reel and schedule_post", () => {
  for (const name of ["post_reel", "schedule_post"]) {
    const t = tools.get(name);
    assert.ok(t, `${name} registered`);
    assert.equal(t.schema.cover.isOptional(), true, `${name} cover must be optional`);
    assert.match(t.description, /cover image is optional/i, `${name} description says optional`);
    assert.match(t.description, /frame from the video/i, `${name} description explains the fallback`);
  }
});

test("post_reel local file, no cover: resumable container gets thumb_offset, no cover_url", async () => {
  const containers = fakeGraph();
  const r = await approved("post_reel", {
    file: localVideo(), caption: "hi", hashtags: [], comments_enabled: true,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(containers.length, 1);
  assert.equal(containers[0].get("upload_type"), "resumable");
  assert.equal(containers[0].get("thumb_offset"), "0");
  assert.equal(containers[0].get("cover_url"), null);
});

test("post_reel public URL, no cover: video_url container gets thumb_offset, no cover_url", async () => {
  const containers = fakeGraph();
  const r = await approved("post_reel", {
    file: "https://example.com/reel.mp4", caption: "hi", hashtags: [], comments_enabled: true,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(containers.length, 1);
  assert.equal(containers[0].get("video_url"), "https://example.com/reel.mp4");
  assert.equal(containers[0].get("thumb_offset"), "0");
  assert.equal(containers[0].get("cover_url"), null);
});

test("post_reel with cover URL: cover_url sent, no thumb_offset", async () => {
  const containers = fakeGraph();
  const r = await approved("post_reel", {
    file: "https://example.com/reel.mp4", caption: "hi", hashtags: [],
    cover: "https://example.com/cover.jpg", comments_enabled: true,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(containers[0].get("cover_url"), "https://example.com/cover.jpg");
  assert.equal(containers[0].get("thumb_offset"), null);
});

test("schedule_post local reel, no cover: resumable container gets thumb_offset", async () => {
  const containers = fakeGraph();
  const r = await approved("schedule_post", {
    file: localVideo(), kind: "reel", caption: "hi", hashtags: [], publish_at: future(),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(containers.length, 1);
  assert.equal(containers[0].get("upload_type"), "resumable");
  assert.equal(containers[0].get("thumb_offset"), "0");
  assert.equal(containers[0].get("cover_url"), null);
});

test("schedule_post URL reel, no cover: thumb_offset + published_at, no cover_url", async () => {
  const containers = fakeGraph();
  const at = future();
  const r = await approved("schedule_post", {
    file: "https://example.com/reel.mp4", kind: "reel", caption: "hi", hashtags: [], publish_at: at,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(containers.length, 1);
  assert.equal(containers[0].get("video_url"), "https://example.com/reel.mp4");
  assert.equal(containers[0].get("thumb_offset"), "0");
  assert.equal(containers[0].get("cover_url"), null);
  assert.equal(containers[0].get("published_at"), at);
});
