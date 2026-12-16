/** pending-results.test.js — polling delivery store + pickup route. */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

process.env.META_APP_ID = "TEST_APP_ID";
process.env.META_APP_SECRET = "TEST_APP_SECRET";

const { PendingResults } = await import("../src/pending-results.js");
const { createApp } = await import("../src/server.js");

test("pending store: one-time take, wrong token gets nothing, TTL expires", () => {
  let now = 1000;
  const store = new PendingResults({ ttlMs: 60000, now: () => now });
  store.put("delivery-abc", { status: "ready", result: { accessToken: "TOK" } });
  assert.equal(store.take("wrong-token"), null);
  assert.equal(store.size, 1); // wrong guess did not consume it
  assert.deepEqual(store.take("delivery-abc"), { status: "ready", result: { accessToken: "TOK" } });
  assert.equal(store.take("delivery-abc"), null); // one-time
  store.put("delivery-def", { status: "error", error: "x" });
  now += 61000;
  assert.equal(store.take("delivery-def"), null); // expired
  assert.equal(store.size, 0);
});

test("pending store: discard deletes without returning", () => {
  const store = new PendingResults();
  store.put("t1", { status: "ready", result: {} });
  assert.equal(store.discard("t1"), true);
  assert.equal(store.take("t1"), null);
});

test("result pickup route: pending -> ready once -> pending again; token in body only", async () => {
  const pendingResults = new PendingResults();
  const { handler } = createApp({ db: null, storage: null, pendingResults, logger: () => {} });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const poll = (body) => fetch(`${base}/oauth/instagram/result`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }).then((r) => r.json());
  try {
    assert.deepEqual(await poll({ delivery_token: "tok-1" }), { status: "pending" });
    pendingResults.put("tok-1", { status: "ready", result: { igUserId: "123", accessToken: "TOK" } });
    assert.deepEqual(await poll({ delivery_token: "other" }), { status: "pending" });
    const got = await poll({ delivery_token: "tok-1" });
    assert.equal(got.status, "ready");
    assert.equal(got.result.accessToken, "TOK");
    assert.deepEqual(await poll({ delivery_token: "tok-1" }), { status: "pending" }); // deleted
    pendingResults.put("tok-2", { status: "error", error: "meta_exchange_failed", message: "nope" });
    assert.deepEqual(await poll({ delivery_token: "tok-2", discard: true }), { status: "discarded" });
    assert.deepEqual(await poll({ delivery_token: "tok-2" }), { status: "pending" });
    const bad = await fetch(`${base}/oauth/instagram/result`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
    });
    assert.equal(bad.status, 400);
  } finally {
    server.close();
  }
});

test("attacker link cannot steal token: delivery_token without pickup_code gets nothing", async () => {
  const { createHash } = await import("node:crypto");
  const pickupHash = createHash("sha256").update("REALPICKUPCODE").digest("hex"); // hash of normalized server code
  const pendingResults = new PendingResults();
  pendingResults.put("leaked-delivery", { status: "ready", result: { accessToken: "TOK" } }, pickupHash);
  assert.equal(pendingResults.take("leaked-delivery"), null);
  assert.equal(pendingResults.take("leaked-delivery", "wrong"), null);
  assert.equal(pendingResults.size, 1); // not consumed by attacker
  assert.equal(pendingResults.discard("leaked-delivery", "wrong"), false);
  // Entry is case/dash-insensitive (user types ABCD-EFGH style).
  assert.deepEqual(pendingResults.take("leaked-delivery", "real-pickup-code"),
    { status: "ready", result: { accessToken: "TOK" } });
});

test("pickup attempts capped: 10 wrong guesses destroy the entry", async () => {
  const { createHash } = await import("node:crypto");
  const { makePickupCode, normalizePickupCode } = await import("../src/pending-results.js");
  const code = makePickupCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const store = new PendingResults();
  store.put("tok", { status: "ready", result: { accessToken: "TOK" } },
    createHash("sha256").update(normalizePickupCode(code)).digest("hex"));
  for (let i = 0; i < 10; i++) assert.equal(store.take("tok", "AAAA-AAAA"), null);
  assert.equal(store.take("tok", code), null); // destroyed after cap
  assert.equal(store.size, 0);
});
