/**
 * approval-story-gui.test.mjs — approval modes (ask/auto/draft),
 * scheduled-story local queue, GUI story/feed routes + white redesign.
 * Dry-run + fake post functions only — no real Instagram call.
 * Run after `npm run build`: node --test test/approval-story-gui.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
process.env.BRIDGE_MEDIA_FOLDERS = tmpdir(); // test media lives in tmp, outside home
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ig-bridge-approval-"));
const configPath = join(home, "config.json");
writeFileSync(configPath, JSON.stringify({
  accounts: [{ id: "tester", username: "tester.one", ig_user_id: "123", ig_access_token: "fake-token" }],
  default_account_id: "tester",
}));
process.env.BRIDGE_HOME = home;
process.env.IG_DRY_RUN = "true";
process.env.BRIDGE_TOKEN_STORE = "off";

const approval = await import("../dist/approval.js");
const queue = await import("../dist/scheduled-stories.js");
const { registerTools } = await import("../dist/tools.js");
const { startGui } = await import("../dist/gui.js");
const { startWakeHelper } = await import("../dist/wake.js");

function captureTools() {
  const tools = new Map();
  registerTools(
    { tool: (name, description, schema, annotations, handler) => tools.set(name, { description, schema, annotations, handler }) },
    { poke: () => {} },
  );
  return tools;
}
const payload = (r) => JSON.parse(r.content[0].text);
const future = (ms = 3600_000) => new Date(Date.now() + ms).toISOString();
const readCfg = (p = configPath) => JSON.parse(readFileSync(p, "utf8"));

test("approval config: ask default, auto needs consent + records timestamp, switch back anytime, fresh read", () => {
  assert.equal(approval.getApprovalMode(configPath), "ask");

  const noConsent = approval.setApprovalMode("auto", { configPath });
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.needs_consent, true);
  assert.equal(approval.getApprovalMode(configPath), "ask", "nothing changed without consent");

  const auto = approval.setApprovalMode("auto", { consent: true, configPath });
  assert.equal(auto.ok, true);
  assert.equal(auto.approval_mode, "auto");
  assert.ok(auto.approval_auto_consent_at, "consent timestamp recorded");
  assert.equal(readCfg().approval_auto_consent_at, auto.approval_auto_consent_at);
  assert.equal(readCfg().accounts[0].username, "tester.one", "other config keys preserved");

  // Switching back needs no consent; auto again needs fresh consent.
  assert.equal(approval.setApprovalMode("draft", { configPath }).ok, true);
  assert.equal(approval.setApprovalMode("auto", { configPath }).ok, false);
  assert.equal(approval.setApprovalMode("ask", { configPath }).ok, true);

  const bad = approval.setApprovalMode("yolo", { consent: true, configPath });
  assert.equal(bad.ok, false);
  assert.equal(approval.getApprovalMode(configPath), "ask");

  // Fresh read: a hand-edited file is honoured on the next decision.
  const cfg = readCfg(); cfg.approval_mode = "draft";
  writeFileSync(configPath, JSON.stringify(cfg));
  assert.equal(approval.getApprovalMode(configPath), "draft");
  approval.setApprovalMode("ask", { configPath });
});

test("ask mode: posting tools publish nothing without user_approved, dry-run works with it", async () => {
  approval.setApprovalMode("ask", { configPath });
  const tools = captureTools();
  const calls = [
    ["post_reel", { file: "https://example.com/r.mp4", caption: "hi", hashtags: ["facts"], comments_enabled: true }],
    ["post_feed_image", { file: "https://example.com/p.jpg", caption: "hi", hashtags: [] }],
    ["post_story", { file: "https://example.com/s.jpg", media_kind: "image", caption: "" }],
    ["schedule_post", { file: "https://example.com/r.mp4", kind: "reel", caption: "hi", hashtags: [], publish_at: future() }],
    ["schedule_post", { file: "https://example.com/s.jpg", kind: "story", caption: "", hashtags: [], publish_at: future() }],
  ];
  for (const [name, args] of calls) {
    const r = payload(await tools.get(name).handler(args));
    assert.equal(r.ok, false, name);
    assert.equal(r.needs_approval, true, name);
    assert.equal(r.posted, false, name);
    assert.equal(r.approval_mode, "ask", name);
    assert.equal(r.draft.account_username, "tester.one", name);
    assert.match(r.instruction, /show them/i, name);
    assert.match(r.instruction, /bridge app/, name);
    assert.match(r.host_app_note, /not controlled by the bridge/, name);
    assert.ok(r.approval_id, `${name} draft carries an approval_id`);
    // MCP re-call can NEVER approve: GUI Approve click only.
    const ok = payload(await tools.get(name).handler({ ...args, user_approved: true, approval_id: r.approval_id }));
    assert.equal(ok.ok, false, `${name} MCP approval refused: ${JSON.stringify(ok)}`);
  }
  // The approved scheduled story queued; the unapproved one did not.
  const stories = queue.listScheduledStories({ configPath });
  assert.equal(stories.filter((s) => s.status === "pending").length, 0);
});

test("draft mode: clean draft card; auto mode: publishes directly; bridge_status + descriptions carry the mode", async () => {
  approval.setApprovalMode("draft", { configPath });
  let tools = captureTools();
  const r = payload(await tools.get("post_reel").handler({
    file: "https://example.com/r.mp4", caption: "Space facts", hashtags: ["science", "#space"],
    comments_enabled: true,
  }));
  assert.equal(r.needs_approval, true);
  assert.equal(r.approval_mode, "draft");
  assert.equal(r.summary, r.draft_card);
  assert.match(r.draft_card, /Draft — Reel \(not published yet\)/);
  assert.match(r.draft_card, /Account: @tester\.one/);
  assert.match(r.draft_card, /Caption: Space facts/);
  assert.match(r.draft_card, /Hashtags: #science #space/);
  assert.match(r.draft_card, /Approve to publish/);
  assert.match(r.instruction, /verbatim/);
  assert.match(tools.get("post_reel").description, /"draft"/);
  assert.ok(tools.get("post_reel").schema.user_approved, "user_approved param exists");

  approval.setApprovalMode("auto", { consent: true, configPath });
  tools = captureTools();
  assert.match(tools.get("post_reel").description, /"auto"/);
  assert.match(tools.get("post_reel").description, /host AI app's allow card is separate/);
  const auto = payload(await tools.get("post_reel").handler({
    file: "https://example.com/r.mp4", caption: "hi", hashtags: [], comments_enabled: true,
  }));
  assert.equal(auto.ok, true);
  assert.equal(auto.dry_run, true);

  const status = payload(await tools.get("bridge_status").handler({}));
  assert.equal(status.approval_mode, "auto");
  assert.ok(status.approval.auto_consent_at);
  assert.match(status.approval.host_app_note, /Muse/);
  assert.equal(typeof status.scheduled_stories.pending, "number");
  assert.match(approval.approvalInstructions(configPath), /"auto"/);
  approval.setApprovalMode("ask", { configPath });
});

test("scheduled-story queue: persisted, due execution, failure, power-off pause, stale claim, cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-queue-"));
  const qp = join(dir, "config.json");
  writeFileSync(qp, JSON.stringify({ keep: "me" }));
  const entry = queue.enqueueScheduledStory(
    { file: "https://example.com/s.jpg", media_kind: "image", account: "tester", publish_at: future(60_000) },
    { configPath: qp },
  );
  assert.equal(entry.status, "pending");
  assert.equal(readCfg(qp).keep, "me", "other keys preserved");
  assert.equal(queue.listScheduledStories({ configPath: qp }).length, 1);
  assert.equal(queue.scheduledStorySummary({ configPath: qp }).pending, 1);
  assert.match(queue.scheduledStorySummary({ configPath: qp }).note, /PC must be ON/);

  // Not due yet.
  let posted = 0;
  const postFn = async () => { posted += 1; return { ok: true, media_id: "m1" }; };
  let r = await queue.runDueScheduledStories(postFn, { configPath: qp });
  assert.equal(r.ran, 0);
  assert.equal(posted, 0);

  // Due -> published with media id recorded.
  r = await queue.runDueScheduledStories(postFn, {
    configPath: qp, nowFn: () => Date.now() + 120_000,
  });
  assert.deepEqual(r.published, [entry.id]);
  const done = queue.listScheduledStories({ configPath: qp })[0];
  assert.equal(done.status, "published");
  assert.equal(done.media_id, "m1");
  assert.ok(done.published_at_actual);

  // Failure is recorded honestly, not retried silently.
  const e2 = queue.enqueueScheduledStory(
    { file: "https://example.com/s2.jpg", media_kind: "image", publish_at: future(-1000) },
    { configPath: qp },
  );
  r = await queue.runDueScheduledStories(
    async () => ({ ok: false, error: "Meta said no" }), { configPath: qp },
  );
  assert.deepEqual(r.failed, [e2.id]);
  assert.equal(queue.listScheduledStories({ configPath: qp }).find((s) => s.id === e2.id).last_error, "Meta said no");

  // Power OFF pauses execution; the story stays pending (late, not dropped).
  const e3 = queue.enqueueScheduledStory(
    { file: "https://example.com/s3.jpg", media_kind: "image", publish_at: future(-1000) },
    { configPath: qp },
  );
  const cfg = readCfg(qp); cfg.bridge_enabled = false;
  writeFileSync(qp, JSON.stringify(cfg));
  r = await queue.runDueScheduledStories(postFn, { configPath: qp });
  assert.equal(r.skipped_reason, "bridge_off");
  assert.equal(queue.listScheduledStories({ configPath: qp }).find((s) => s.id === e3.id).status, "pending");
  assert.equal(queue.scheduledStorySummary({ configPath: qp }).overdue, 1);

  // Cancel pending works once.
  assert.ok(queue.cancelScheduledStory(e3.id, { configPath: qp }));
  assert.equal(queue.cancelScheduledStory(e3.id, { configPath: qp }), null);

  // Stale publishing claim -> failed with check-Instagram wording, no repost.
  const cfg2 = readCfg(qp); delete cfg2.bridge_enabled;
  cfg2.scheduled_stories.push({
    id: "story_stale", file: "https://example.com/x.jpg", media_kind: "image", caption: "",
    publish_at: future(-60_000), status: "publishing", created_at: future(-3600_000),
    attempts: 1, claim_id: "abc", claimed_at: future(-3600_000),
  });
  writeFileSync(qp, JSON.stringify(cfg2));
  const before = posted;
  r = await queue.runDueScheduledStories(postFn, { configPath: qp });
  assert.equal(posted, before, "stale claim is never auto-reposted");
  const stale = queue.listScheduledStories({ configPath: qp }).find((s) => s.id === "story_stale");
  assert.equal(stale.status, "failed");
  assert.match(stale.last_error, /check Instagram/);
});

test("wake helper spawns the bridge when a story is due, never while OFF", async () => {
  async function wakeCase(bridgeEnabled) {
    const dir = mkdtempSync(join(tmpdir(), "ig-bridge-wake-story-"));
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      ...(bridgeEnabled ? {} : { bridge_enabled: false }),
      scheduled_stories: [{
        id: "story_due", file: "https://example.com/s.jpg", media_kind: "image", caption: "",
        publish_at: future(-1000), status: "pending", created_at: future(-60_000), attempts: 0,
      }],
    }));
    let spawns = 0;
    const server = startWakeHelper({
      port: 0, dir, storyCheckMs: 20, log: () => {},
      spawnBridge: () => { spawns += 1; return { exitCode: null, on: () => {}, kill: () => {} }; },
    });
    await new Promise((res) => server.once("listening", res));
    await new Promise((res) => setTimeout(res, 150));
    await new Promise((res) => server.close(res));
    return spawns;
  }
  assert.ok(await wakeCase(true) >= 1, "due story wakes the bridge");
  assert.equal(await wakeCase(false), 0, "OFF: nothing spawned");
});

test("GUI: approval-mode route, post-story/feed routes, scheduled story queue + cancel, white redesign", async () => {
  const guiHome = mkdtempSync(join(tmpdir(), "ig-bridge-gui2-"));
  const guiCfg = join(guiHome, "config.json");
  writeFileSync(guiCfg, JSON.stringify({}));
  const storyPosts = [];
  const feedPosts = [];
  const gui = await startGui({
    openBrowser: false, idleMs: 60_000, log: () => {},
    configPath: guiCfg,
    uploadDir: join(guiHome, "uploads"),
    storyTickMs: 60_000,
    postStoryFn: async (args) => { storyPosts.push(args); return { ok: true, media_id: "s1" }; },
    postFeedFn: async (args) => { feedPosts.push(args); return { ok: true, media_id: "f1" }; },
    postReelFn: async () => ({ ok: true, media_id: "r1" }),
  });
  const base = `http://127.0.0.1:${gui.port}`;
  const call = async (path, body) => {
    const r = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Gui-Token": gui.token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, j: await r.json() };
  };
  const upload = async (name, bytes = "fake") => {
    const r = await fetch(`${base}/api/upload?name=${name}`, {
      method: "POST", headers: { "X-Gui-Token": gui.token }, body: Buffer.from(bytes),
    });
    return (await r.json()).uploadId;
  };
  try {
    // Approval-mode route: consent gate + persistence.
    let r = await call("/api/approval-mode");
    assert.equal(r.j.approval_mode, "ask");
    r = await call("/api/approval-mode", { mode: "auto" });
    assert.equal(r.status, 400);
    assert.equal(r.j.needs_consent, true);
    r = await call("/api/approval-mode", { mode: "auto", consent: true });
    assert.equal(r.j.ok, true);
    assert.ok(r.j.approval_auto_consent_at);
    assert.equal(readCfg(guiCfg).approval_mode, "auto");
    r = await call("/api/approval-mode", { mode: "draft" });
    assert.equal(r.j.approval_mode, "draft");
    const st = await call("/api/status");
    assert.equal(st.j.approval_mode, "draft");

    // Story post: confirm gate, then publishes via the core seam.
    const up1 = await upload("story.jpg");
    r = await call("/api/post-story", { uploadId: up1 });
    assert.equal(r.status, 400);
    assert.equal(r.j.needs_confirmation, true);
    assert.equal(storyPosts.length, 0);
    r = await call("/api/post-story", { confirm: true, uploadId: up1, caption: "ignored" });
    assert.equal(r.j.ok, true);
    assert.equal(storyPosts[0].media_kind, "image");
    assert.equal(storyPosts[0].user_approved, true, "dashboard confirm is the approval");

    // Feed post route.
    const up2 = await upload("feed.png");
    r = await call("/api/post-feed", { confirm: true, uploadId: up2, caption: "hi", hashtags: "#a" });
    assert.equal(r.j.ok, true);
    assert.equal(feedPosts[0].user_approved, true);

    // Scheduled story: queued locally, upload copied to scheduled-media.
    const up3 = await upload("later.jpg");
    r = await call("/api/post-story", { confirm: true, uploadId: up3, publish_at: future() });
    assert.equal(r.j.ok, true, JSON.stringify(r.j));
    assert.equal(r.j.mechanism, "local_queue");
    assert.match(r.j.note, /PC must be ON|computer must be on|must be ON/i);
    let list = await call("/api/scheduled-stories");
    assert.equal(list.j.summary.pending, 1);
    const queued = list.j.stories[0];
    assert.ok(existsSync(queued.file), "owned copy survives in scheduled-media");
    assert.match(queued.file, /scheduled-media/);
    r = await call("/api/scheduled-stories/cancel", { id: queued.id });
    assert.equal(r.j.ok, true);
    assert.ok(!existsSync(queued.file), "cancel deletes the owned copy");
    list = await call("/api/scheduled-stories");
    assert.equal(list.j.summary.pending, 0);

    // Scheduled reel goes through Meta mechanism (dry-run simulated here).
    const up4 = await upload("reel.mp4");
    r = await call("/api/post-reel", { confirm: true, uploadId: up4, caption: "hi", publish_at: future() });
    assert.equal(r.j.ok, true, JSON.stringify(r.j));
    assert.equal(r.j.simulated, "schedule_post");

    // White redesign: toggle, pill, sections in order, radio cards, tabs.
    const html = await (await fetch(gui.url)).text();
    assert.match(html, /--card:#ffffff/);
    assert.ok(!html.includes("#0f0f14"), "dark theme gone");
    assert.ok(html.includes('id="powerToggle"') && html.includes('role="switch"'), "big ON/OFF toggle");
    assert.ok(html.includes('id="statusPill"'), "status pill");
    const order = ["1. Connect Instagram", "2. Connect your AI", "3. Approval mode", "4. Post", "5. Transfer requests", "6. Settings"];
    const idx = order.map((h) => html.indexOf(h));
    assert.ok(idx.every((i) => i >= 0), `all sections present: ${order.filter((_, i) => idx[i] < 0)}`);
    assert.deepEqual([...idx].sort((a, b) => a - b), idx, "sections in the specified order");
    assert.ok(html.includes('name="defaultAccount"'), "default account radio picker");
    assert.ok(html.includes("copyAiPrompt"), "copy-paste prompt per AI client");
    assert.ok(html.includes("/api/ai-prompt"), "prompt route wired");
    for (const v of ["ask", "auto", "draft"]) {
      assert.ok(html.includes(`name="approvalMode" value="${v}"`), `approval radio ${v}`);
    }
    assert.match(html, /Ask every time/);
    assert.match(html, /Auto-approve/);
    assert.match(html, /Draft first/);
    assert.match(html, /not controlled by the bridge/);
    assert.ok(html.includes('role="tablist"') && html.includes('id="tab-story"') && html.includes('id="tab-feed"'), "post tabs");
    assert.ok(html.includes('type="datetime-local"') && html.includes('id="publishAt"'), "schedule datetime");
    assert.ok(html.includes("/api/post-story") && html.includes("/api/post-feed"), "story/feed wiring");
    assert.ok(html.includes("/api/approval-mode"), "approval wiring");
    assert.ok(html.includes("/api/scheduled-stories"), "scheduled stories wiring");
    assert.ok(html.includes('id="transferPending"'), "transfer approve/deny card");
    assert.match(html, /Always-on \(auto-start\)/);
    assert.match(html, /Desktop-icon manual mode/);
    assert.ok(html.includes('id="keepSettings">'), "keep-settings checkbox unchecked by default");
    assert.ok(!/id="keepSettings"[^>]*checked/.test(html));
    assert.match(html, /overflow-x:hidden/);
    assert.match(html, /aria-label="Post type"/);
  } finally {
    await gui.close();
  }
});

test("GUI ticker publishes a due scheduled story and deletes the owned copy", async () => {
  const guiHome = mkdtempSync(join(tmpdir(), "ig-bridge-gui3-"));
  const guiCfg = join(guiHome, "config.json");
  const mediaFile = join(guiHome, "owned.jpg");
  writeFileSync(mediaFile, "fake");
  writeFileSync(guiCfg, JSON.stringify({
    scheduled_stories: [{
      id: "story_gui_due", file: mediaFile, media_kind: "image", caption: "",
      account: "tester", publish_at: future(-1000), status: "pending",
      created_at: future(-60_000), attempts: 0, owned_file: true,
    }],
  }));
  const gui = await startGui({
    openBrowser: false, idleMs: 60_000, log: () => {},
    configPath: guiCfg, uploadDir: join(guiHome, "uploads"), storyTickMs: 50,
    postStoryFn: async () => ({ ok: true, media_id: "gui1" }),
  });
  try {
    const deadline = Date.now() + 5000;
    let entry;
    while (Date.now() < deadline) {
      entry = queue.listScheduledStories({ configPath: guiCfg })[0];
      if (entry.status === "published") break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.equal(entry.status, "published");
    assert.equal(entry.media_id, "gui1");
    assert.ok(!existsSync(mediaFile), "owned copy deleted after publish");
  } finally {
    await gui.close();
  }
});
