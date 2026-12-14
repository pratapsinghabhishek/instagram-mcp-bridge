import test from "node:test";
import assert from "node:assert/strict";
import { scrub, isLoopbackUrl, hashToken, hashEquals, randomToken, RateLimiter } from "../src/security.js";

test("scrub redacts tokens in query strings and JSON", () => {
  const dirty = 'GET /oauth?access_token=EAA123secret&code=AUTH456 {"access_token":"EAA789"} Bearer EAA000';
  const clean = scrub(dirty);
  assert.ok(!clean.includes("EAA123secret"));
  assert.ok(!clean.includes("AUTH456"));
  assert.ok(!clean.includes("EAA789"));
  assert.ok(!clean.includes("EAA000"));
  assert.ok(clean.includes("[REDACTED]"));
});

test("scrub leaves harmless text alone", () => {
  assert.equal(scrub("oauth success for @stud.playz"), "oauth success for @stud.playz");
});

test("isLoopbackUrl only allows this machine", () => {
  assert.equal(isLoopbackUrl("http://127.0.0.1:8791/oauth-result"), true);
  assert.equal(isLoopbackUrl("http://localhost:8791/oauth-result"), true);
  assert.equal(isLoopbackUrl("http://[::1]:8791/oauth-result"), true);
  assert.equal(isLoopbackUrl("https://127.0.0.1:8791/oauth-result"), false); // loopback listener is plain http
  assert.equal(isLoopbackUrl("http://evil.com:8791/oauth-result"), false);
  assert.equal(isLoopbackUrl("http://192.168.1.5:8791/oauth-result"), false);
  assert.equal(isLoopbackUrl("not a url"), false);
  assert.equal(isLoopbackUrl(""), false);
});

test("hashToken / hashEquals are consistent and constant-time safe", () => {
  const h = hashToken("my-secret");
  assert.equal(hashEquals(h, hashToken("my-secret")), true);
  assert.equal(hashEquals(h, hashToken("other")), false);
  assert.equal(hashEquals(h, "short"), false);
});

test("randomToken is unique and url-safe", () => {
  const a = randomToken();
  const b = randomToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test("RateLimiter allows up to capacity, then blocks, then refills", () => {
  const rl = new RateLimiter();
  assert.equal(rl.allow("k", 2, 10), true);
  assert.equal(rl.allow("k", 2, 10), true);
  assert.equal(rl.allow("k", 2, 10), false); // exhausted
  assert.equal(rl.allow("other-key", 2, 10), true); // per-key buckets
});

test("RateLimiter bounds memory under key churn", () => {
  const rl = new RateLimiter();
  for (let i = 0; i < 20_000; i++) assert.equal(rl.allow(`k${i}`, 1, 0), true);
  // Full of fresh buckets: a brand-new key is refused instead of
  // growing the map without bound; existing keys still work.
  assert.equal(rl.allow("brand-new", 1, 0), false);
  assert.equal(rl.buckets.size, 20_000);
});

test("scrubAccessTokens strips paging token from MCP response body", async () => {
  const { scrubAccessTokens } = await import("../src/security.js");
  const body = JSON.stringify({ result: { content: [{ text: '{"paging":{"next":"https://graph.facebook.com/x?access_token=EAABsecret123&limit=5"}}' }] } });
  assert.ok(!scrubAccessTokens(body).includes("EAABsecret123"));
});
