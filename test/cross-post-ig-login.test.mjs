/**
 * cross-post-ig-login.test.mjs — v1.2.0: Instagram Login is the main
 * connect route; Facebook connect is optional for Page cross-post.
 * cross_post_facebook defaults false, is bound into approval, works
 * only for Facebook-route accounts, and an Instagram post still
 * succeeds when the Facebook cross-post fails.
 * Fake Graph only — no real Meta call, no real token.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ig-bridge-cross-"));
writeFileSync(join(home, "config.json"), JSON.stringify({
  accounts: [
    { id: "iguser", username: "iguser", ig_user_id: "111", ig_access_token: "fake-ig", route: "instagram" },
    { id: "fbuser", username: "fbuser", ig_user_id: "222", ig_access_token: "fake-fb", route: "facebook", page_id: "999", page_name: "My Page" },
  ],
  default_account_id: "iguser", approval_mode: "auto",
}));
process.env.BRIDGE_HOME = home;
process.env.IG_DRY_RUN = "false";
process.env.BRIDGE_TOKEN_STORE = "off";
process.env.BRIDGE_MEDIA_FOLDERS = tmpdir();
delete process.env.MEDIA_UPLOAD_TICKET;
delete process.env.IG_PUBLIC_BASE_URL;

const { postReelCore, schedulePostCore } = await import("../dist/tools.js");
const { buildDraftCard } = await import("../dist/approval.js");
const { listAccountsPublic } = await import("../dist/accounts.js");
const { upsertAccount } = await import("../dist/connect.js");

const video = join(mkdtempSync(join(tmpdir(), "ig-bridge-media-")), "reel.mp4");
writeFileSync(video, Buffer.alloc(1024, 1));
const jsonRes = (obj, ok = true, status = 200) => ({ ok, status, json: async () => obj });

function fakeFetch({ fbVideoOk = true } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith("https://rupload.facebook.com/")) return jsonRes({ success: true });
    if (u.includes("graph-video.facebook.com")) {
      return fbVideoOk ? jsonRes({ id: "fbvid1" })
        : jsonRes({ error: { message: "(#200) pages_manage_posts permission required", code: 200 } }, false, 400);
    }
    if (u.includes("/999?") || u.includes("/999&")) return jsonRes({ access_token: "page-token", name: "My Page" });
    if (u.includes("/media_publish")) return jsonRes({ id: "media1" });
    if (init.method === "POST" && /\/\d+\/media$/.test(u.split("?")[0])) {
      const body = new URLSearchParams(String(init.body));
      if (body.get("upload_type") === "resumable") {
        return jsonRes({ id: "cont1", uri: "https://rupload.facebook.com/ig-api-upload/v21.0/cont1" });
      }
      return jsonRes({ id: "cont1" });
    }
    if (u.includes("/cont1")) return jsonRes({ status_code: "FINISHED" });
    return jsonRes({ error: { message: "not mocked: " + u } }, false, 404);
  };
  return calls;
}

test("list_accounts shows connection route and Facebook Page", () => {
  const list = listAccountsPublic();
  assert.equal(list.find((a) => a.id === "iguser").connection_route, "instagram");
  const fb = list.find((a) => a.id === "fbuser");
  assert.equal(fb.connection_route, "facebook");
  assert.equal(fb.facebook_page, "My Page");
});

test("draft card binds the cross-post choice", () => {
  const card = buildDraftCard({ kind: "reel", file: "x.mp4", caption: "c", hashtags: [], cross_post_facebook: true });
  assert.match(card, /Also post to Facebook Page: YES/);
  const card2 = buildDraftCard({ kind: "reel", file: "x.mp4", caption: "c", hashtags: [] });
  assert.match(card2, /Also post to Facebook Page: no/);
});

test("cross-post works for a Facebook-route account", async () => {
  const calls = fakeFetch();
  const r = await postReelCore({ file: video, caption: "hi", account: "fbuser", cross_post_facebook: true, _client: "test" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.facebook_cross_post.ok, true, JSON.stringify(r.facebook_cross_post));
  assert.equal(r.facebook_cross_post.facebook_post_id, "fbvid1");
  assert.ok(calls.some((u) => u.includes("graph-video.facebook.com")));
});

test("Instagram post still succeeds when Facebook cross-post fails (permission)", async () => {
  fakeFetch({ fbVideoOk: false });
  const r = await postReelCore({ file: video, caption: "hi", account: "fbuser", cross_post_facebook: true, _client: "test" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.facebook_cross_post.ok, false);
  assert.match(r.facebook_cross_post_warning, /pages_manage_posts/);
  assert.match(r.facebook_cross_post_warning, /reconnect/i);
});

test("cross-post on Instagram-Login account fails clearly, nothing posted", async () => {
  const calls = fakeFetch();
  const r = await postReelCore({ file: video, caption: "hi", account: "iguser", cross_post_facebook: true, _client: "test" });
  assert.equal(r.ok, false);
  assert.match(r.error, /Instagram Login/);
  assert.equal(calls.length, 0);
});

test("scheduling a reel on Instagram-Login account is a clear error", async () => {
  const r = await schedulePostCore({
    file: video, kind: "reel", caption: "hi", account: "iguser",
    publish_at: new Date(Date.now() + 3600_000).toISOString(), _client: "test",
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /published_at/);
});

test("same username via both routes keeps two entries (FB token not clobbered)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-upsert-"));
  const paths = { envPath: join(dir, ".env"), configPath: join(dir, "config.json") };
  upsertAccount(paths, { igUserId: "111", igUsername: "same", accessToken: "ig-tok", expiresAt: null, route: "instagram" });
  upsertAccount(paths, { igUserId: "111", igUsername: "same", accessToken: "fb-tok", expiresAt: null, route: "facebook", pageId: "999", pageName: "P" });
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg.accounts.length, 2);
  assert.equal(cfg.accounts.find((a) => a.route === "instagram").ig_access_token, "ig-tok");
  const fb = cfg.accounts.find((a) => a.route === "facebook");
  assert.equal(fb.ig_access_token, "fb-tok");
  assert.equal(fb.page_id, "999");
});
