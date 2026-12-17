/**
 * unified-route.test.mjs — v1.3.0: Meta Unified Login is the main
 * connect route (route "unified", graph.facebook.com host, no Page).
 * Cross-post stays facebook-route ONLY; resumable upload and Meta
 * scheduling behave like the facebook route. Fake Graph only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ig-bridge-uni-"));
writeFileSync(join(home, "config.json"), JSON.stringify({
  accounts: [
    { id: "uniuser", username: "uniuser", ig_user_id: "333", ig_access_token: "fake-uni", route: "unified" },
    { id: "fbuser", username: "fbuser", ig_user_id: "222", ig_access_token: "fake-fb", route: "facebook", page_id: "999", page_name: "My Page" },
  ],
  default_account_id: "uniuser", approval_mode: "auto",
}));
process.env.BRIDGE_HOME = home;
process.env.IG_DRY_RUN = "false";
process.env.BRIDGE_TOKEN_STORE = "off";
process.env.BRIDGE_MEDIA_FOLDERS = tmpdir();
delete process.env.MEDIA_UPLOAD_TICKET;
delete process.env.IG_PUBLIC_BASE_URL;

const { postReelCore, schedulePostCore } = await import("../dist/tools.js");
const { listAccountsPublic } = await import("../dist/accounts.js");
const { upsertAccount } = await import("../dist/connect.js");

const video = join(mkdtempSync(join(tmpdir(), "ig-bridge-media-")), "reel.mp4");
writeFileSync(video, Buffer.alloc(1024, 1));
const jsonRes = (obj, ok = true, status = 200) => ({ ok, status, json: async () => obj });

function fakeFetch() {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith("https://rupload.facebook.com/")) return jsonRes({ success: true });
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

test("list_accounts shows unified connection route", () => {
  const list = listAccountsPublic();
  assert.equal(list.find((a) => a.id === "uniuser").connection_route, "unified");
  assert.equal(list.find((a) => a.id === "uniuser").facebook_page, null);
});

test("cross-post on unified account fails clearly, nothing posted", async () => {
  const calls = fakeFetch();
  const r = await postReelCore({ file: video, caption: "hi", account: "uniuser", cross_post_facebook: true, _client: "test" });
  assert.equal(r.ok, false);
  assert.match(r.error, /Unified Login/);
  assert.equal(calls.length, 0);
});

test("unified reel uses resumable upload on graph.facebook.com like facebook route", async () => {
  const calls = fakeFetch();
  const r = await postReelCore({ file: video, caption: "hi", account: "uniuser", _client: "test" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(calls.some((u) => u.startsWith("https://graph.facebook.com/")), calls.join("\n"));
  assert.ok(calls.some((u) => u.startsWith("https://rupload.facebook.com/")), calls.join("\n"));
  assert.ok(!calls.some((u) => u.includes("graph.instagram.com")), calls.join("\n"));
});

test("scheduling a reel on unified account is allowed (not blocked like instagram route)", async () => {
  fakeFetch();
  const r = await schedulePostCore({
    file: video, kind: "reel", caption: "hi", account: "uniuser",
    publish_at: new Date(Date.now() + 3600_000).toISOString(), _client: "test",
  });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("same username via unified + facebook keeps two entries (-uni suffix)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-upsert-uni-"));
  const paths = { envPath: join(dir, ".env"), configPath: join(dir, "config.json") };
  upsertAccount(paths, { igUserId: "111", igUsername: "same", accessToken: "fb-tok", expiresAt: null, route: "facebook", pageId: "999", pageName: "P" });
  const added = upsertAccount(paths, { igUserId: "111", igUsername: "same", accessToken: "uni-tok", expiresAt: null, route: "unified" });
  assert.equal(added.id, "same-uni");
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg.accounts.length, 2);
  assert.equal(cfg.accounts.find((a) => a.route === "facebook").ig_access_token, "fb-tok");
  assert.equal(cfg.accounts.find((a) => a.route === "unified").ig_access_token, "uni-tok");
  // Reconnect via unified updates in place, no third entry.
  upsertAccount(paths, { igUserId: "111", igUsername: "same", accessToken: "uni-tok-2", expiresAt: null, route: "unified" });
  const cfg2 = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg2.accounts.length, 2);
  assert.equal(cfg2.accounts.find((a) => a.route === "unified").ig_access_token, "uni-tok-2");
});
