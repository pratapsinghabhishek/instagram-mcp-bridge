/**
 * audit-approval.test.mjs — Claude-audit items: per-client auto-approve
 * + daily cap + audit log, exact-bytes approval snapshots, story
 * Creator message, GUI pending-draft approve/deny + policy API.
 * Dry-run / fake post functions only — no real Instagram call.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const home = mkdtempSync(join(tmpdir(), "ig-bridge-audit-"));
const configPath = join(home, "config.json");
writeFileSync(configPath, JSON.stringify({
  accounts: [{ id: "tester", username: "tester.one", ig_user_id: "123", ig_access_token: "fake-token" }],
  default_account_id: "tester",
}));
process.env.BRIDGE_HOME = home;
process.env.IG_DRY_RUN = "true";
process.env.BRIDGE_TOKEN_STORE = "off";
process.env.BRIDGE_MEDIA_FOLDERS = tmpdir();

const approval = await import("../dist/approval.js");
const { registerTools, explainStoryPublishError } = await import("../dist/tools.js");
const { startGui } = await import("../dist/gui.js");

let currentClient = "Claude Code";
function captureTools() {
  const tools = new Map();
  registerTools(
    { tool: (name, description, schema, annotations, handler) => tools.set(name, { description, schema, annotations, handler }) },
    { poke: () => {}, client: () => currentClient },
  );
  return tools;
}
const payload = (r) => JSON.parse(r.content[0].text);
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

test("exact bytes: draft snapshots+hashes media; changed original/caption cannot alter the approved post", async () => {
  approval.setApprovalMode("ask", { configPath });
  const tools = captureTools();
  const file = join(tmpdir(), `ig-bridge-reel-${Date.now()}.mp4`);
  const original = Buffer.alloc(4096, 3);
  writeFileSync(file, original);
  const args = { file, caption: "exact caption", hashtags: ["facts"], comments_enabled: true };

  // user_approved without approval_id is NOT trusted in ask mode.
  let r = payload(await tools.get("post_reel").handler({ ...args, user_approved: true }));
  assert.equal(r.needs_approval, true);
  assert.ok(r.approval_id);
  assert.equal(r.media_sha256, sha(original));
  assert.match(r.exact_bytes_note, /snapshotted and hashed/);

  // Change the original file AND try a different caption: rejected.
  writeFileSync(file, Buffer.alloc(4096, 9));
  r = payload(await tools.get("post_reel").handler({
    ...args, caption: "tampered caption", user_approved: true, approval_id: r.approval_id,
  }));
  assert.equal(r.ok, false);
  assert.match(r.error, /only happen in the bridge app|Nothing was published/i);

  // Fresh draft of the changed file, then change it again: the
  // approved re-call publishes the snapshot (dry-run), not the edit.
  const draft = payload(await tools.get("post_reel").handler(args));
  assert.equal(draft.media_sha256, sha(Buffer.alloc(4096, 9)));
  writeFileSync(file, Buffer.alloc(4096, 1));
  r = payload(await tools.get("post_reel").handler({
    ...args, user_approved: true, approval_id: draft.approval_id,
  }));
  assert.equal(r.ok, false, "MCP re-call can never approve (GUI only)");
  assert.match(r.error, /only happen in the bridge app/);
  assert.ok(approval.listPendingApprovals(configPath).length >= 1, "draft stays pending for GUI approve");
});

test("auto-approve: per-client allowlist + daily cap + audit log", async () => {
  const tools = captureTools();
  assert.equal(approval.setApprovalMode("auto", { consent: true, configPath }).ok, true);
  const policy = approval.setApprovalPolicy(
    { clients: ["claude-code"], dailyCap: 2 }, { consent: true, configPath });
  assert.equal(policy.ok, true, JSON.stringify(policy));
  const args = { file: "https://example.com/r.mp4", caption: "auto", hashtags: [], comments_enabled: true };

  currentClient = "Codex";
  let r = payload(await tools.get("post_reel").handler(args));
  assert.equal(r.needs_approval, true, "non-allowlisted client falls back to asking");
  assert.match(JSON.stringify(r), /client_not_auto_allowed|not.*auto/i);

  currentClient = "Claude Code";
  r = payload(await tools.get("post_reel").handler(args));
  assert.equal(r.ok, true, JSON.stringify(r));
  r = payload(await tools.get("post_reel").handler(args));
  assert.equal(r.ok, true, JSON.stringify(r));
  r = payload(await tools.get("post_reel").handler(args));
  assert.equal(r.needs_approval, true, "daily cap reached falls back to asking");
  assert.match(JSON.stringify(r), /daily_cap|cap/i);

  // Auto-mode bypass regression (2026-12-16): user_approved:true from
  // an MCP client must NOT skip allowlist or cap.
  currentClient = "Codex";
  r = payload(await tools.get("post_reel").handler({ ...args, user_approved: true }));
  assert.equal(r.needs_approval, true, "non-allowlisted + user_approved still needs approval");
  currentClient = "Claude Code";
  r = payload(await tools.get("post_reel").handler({ ...args, user_approved: true }));
  assert.equal(r.needs_approval, true, "cap reached + user_approved still needs approval");

  const audit = approval.getApprovalAudit(configPath, 50);
  const decisions = audit.map((e) => e.decision);
  assert.ok(decisions.includes("auto_approved"));
  assert.ok(decisions.includes("needs_approval_client_not_auto_allowed"));
  assert.ok(decisions.includes("needs_approval_daily_cap_reached"));
  assert.ok(audit.every((e) => !("caption" in e) && !("file" in e)), "audit stores no captions/paths");
  const status = approval.approvalModeStatus(configPath);
  assert.deepEqual(status.auto_approve_clients, ["claude-code"]);
  assert.equal(status.auto_daily_cap, 2);
  assert.equal(status.auto_used_today, 2);
  approval.setApprovalMode("ask", { configPath });
  currentClient = "Claude Code";
});

test("story Creator-account failure gets a clear, hedged message", () => {
  const msg = explainStoryPublishError(new Error("(#10) Application does not have permission for this action"));
  assert.match(msg, /Creator accounts/);
  assert.match(msg, /Business/);
  assert.match(msg, /Nothing was published/);
});

test("GUI: pending draft approve publishes snapshot; deny publishes nothing; policy API saves", async () => {
  approval.setApprovalMode("ask", { configPath });
  const tools = captureTools();
  currentClient = "Claude.ai";
  const file = join(tmpdir(), `ig-bridge-webdraft-${Date.now()}.mp4`);
  const bytes = Buffer.alloc(2048, 5);
  writeFileSync(file, bytes);
  const draft = payload(await tools.get("post_reel").handler({
    file, caption: "web draft", hashtags: [], comments_enabled: true,
  }));
  assert.ok(draft.approval_id);
  const draft2 = payload(await tools.get("post_reel").handler({
    file, caption: "deny me", hashtags: [], comments_enabled: true,
  }));

  const seen = [];
  const gui = await startGui({
    port: 0, configPath, openBrowser: false, idleMs: 60_000, log: () => {}, oauthPort: 0, uploadDir: join(home, 'uploads'),
    postReelFn: async (a) => { seen.push({ ...a, fileSha: sha(readFileSync(a.file)) }); return { ok: true, posted: true, media_id: "m1" }; },
  });
  try {
    const base = `http://127.0.0.1:${gui.port}`;
    const tok = gui.token ?? gui.guiToken;
    const headers = { "Content-Type": "application/json", ...(tok ? { "X-Gui-Token": tok } : {}) };
    const call = async (path, body) => {
      const res = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: res.status, j: await res.json() };
    };
    let r = await call("/api/approval/deny", { approval_id: draft2.approval_id });
    assert.equal(r.j.ok, true, JSON.stringify(r.j));
    assert.equal(seen.length, 0, "deny publishes nothing");

    writeFileSync(file, Buffer.alloc(2048, 8)); // original changes after draft
    r = await call("/api/approval/approve", { approval_id: draft.approval_id });
    assert.equal(r.j.ok, true, JSON.stringify(r.j));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].fileSha, sha(bytes), "GUI approve publishes exact snapshot bytes");
    assert.equal(seen[0].caption, "web draft");

    r = await call("/api/approval-policy", { clients: ["lm-studio", "open-webui"], daily_cap: 5, consent: false });
    assert.equal(r.j.ok, true, JSON.stringify(r.j));
    assert.deepEqual(approval.approvalModeStatus(configPath).auto_approve_clients, ["lm-studio", "open-webui"]);
  } finally {
    await gui.close();
  }
  currentClient = "Claude Code";
});
