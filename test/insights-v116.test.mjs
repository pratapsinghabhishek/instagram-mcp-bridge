import test from "node:test"; import assert from "node:assert";
process.env.IG_DRY_RUN = "false";
const { accountInsights, mediaInsights } = await import("../dist/instagram.js");
const { redactSecretsInString } = await import("../dist/sanitize.js");
const acct = { id: "a1", username: "x", ig_user_id: "123", ig_access_token: "tok" };
let urls = [];
globalThis.fetch = async (url) => {
  urls.push(String(url));
  const body = String(url).includes("fields=") ? { username: "x", followers_count: 13 }
    : { data: [{ name: "reach", period: "day", values: [{ value: 1 }] }] };
  return { ok: true, status: 200, json: async () => body };
};
test("account insights: saves (not saved), total_value period=day, follower_count period=day", async () => {
  urls = [];
  await accountInsights(acct, "days_28", ["reach", "views", "saved", "follower_count"]);
  const q = urls.map((u) => new URL(u).searchParams);
  const totals = q.find((p) => p.get("metric_type") === "total_value");
  assert.ok(totals, urls.join("\n"));
  assert.equal(totals.get("period"), "day");
  assert.ok(totals.get("metric").split(",").includes("saves"));
  assert.ok(!totals.get("metric").split(",").includes("saved"));
  const fc = q.find((p) => (p.get("metric") || "").includes("follower_count"));
  assert.equal(fc.get("period"), "day");
  const reach = q.find((p) => p.get("metric") === "reach");
  assert.equal(reach.get("period"), "days_28");
});
test("media insights: saves normalized to saved", async () => {
  urls = [];
  await mediaInsights(acct, "999", ["views", "saves"]);
  assert.ok(new URL(urls[0]).searchParams.get("metric").split(",").includes("saved"));
});
test("home paths redacted for AI output", () => {
  assert.ok(!redactSecretsInString("C:\\Users\\someone\\AppData\\x", true).includes("someone"));
  assert.ok(!redactSecretsInString("/Users/someone/Library/x", true).includes("someone"));
  assert.ok(!redactSecretsInString("/home/someone/.config/x", true).includes("someone"));
});
test("no credentials field / user_approved re-call wording in tool source", async () => {
  const fs = await import("node:fs");
  const tools = fs.readFileSync(new URL("../src/tools.ts", import.meta.url), "utf8");
  assert.ok(!tools.includes("credentials: credentialsStatus()"));
  assert.ok(!tools.includes("only re-call with user_approved:true"));
  assert.ok(tools.includes('"saves"]') || tools.includes('"saves"]'));
  assert.ok(!tools.includes('"saved", "follower_count"'));
});
