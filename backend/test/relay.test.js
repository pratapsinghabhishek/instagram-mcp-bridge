/**
 * relay.test.js — web relay + OAuth 2.1 end-to-end tests.
 * No real network: CIMD fetch and DNS are stubbed; everything else runs
 * against the real server on an ephemeral port with a temp SQLite DB.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { createApp, config } = await import("../src/server.js");
const { openDb } = await import("../src/db.js");
const { isPrivateIp, isValidRedirectUri } = await import("../src/relay.js");

const b64url = (n) => randomBytes(n).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(t, { relayOptions = {}, fetchFn = null, dnsLookup = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-relay-"));
  const dbPath = join(dir, "test.db");
  const db = openDb(dbPath);
  const logs = [];
  const { handler, relay } = createApp({
    db,
    storage: { init: async () => {} },
    fetchFn: fetchFn ?? (async () => { throw new Error("unexpected outbound fetch in test"); }),
    dnsLookup,
    logger: (level, msg, meta) => logs.push(`${level} ${msg} ${JSON.stringify(meta ?? {})}`),
    relayOptions: { pollTimeoutMs: 400, approvalPollHoldMs: 30, ...relayOptions },
  });
  const app = createServer(handler);
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const prevBase = config.publicBaseUrl;
  config.publicBaseUrl = base;
  t.after(() => {
    relay.close();
    app.closeAllConnections?.();
    app.close();
    db.close();
    config.publicBaseUrl = prevBase;
  });
  return { base, db, dbPath, logs, relay };
}

async function enroll(base, relayId = b64url(18), secret = b64url(32)) {
  const res = await fetch(`${base}/relay/enroll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relay_id: relayId, relay_secret: secret }),
  });
  return { res, relayId, secret, body: await res.json().catch(() => ({})) };
}

function bridgePost(base, path, secret, body) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
}

async function poll(base, relayId, secret) {
  const res = await bridgePost(base, "/relay/poll", secret, { relay_id: relayId });
  assert.equal(res.status, 200);
  return (await res.json()).items;
}

function pkce() {
  const verifier = b64url(48);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function register(base, relayId, overrides = {}) {
  const res = await fetch(`${base}/u/${relayId}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test AI",
      redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/test123"],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
      application_type: "web",
      ...overrides,
    }),
  });
  return { res, body: await res.json().catch(() => ({})) };
}

/** Start an authorize request; returns the waiting-page details. */
async function startAuthorize(base, relayId, { clientId, redirectUri, scope = "mcp offline_access", state = "state-xyz" }) {
  const { verifier, challenge } = pkce();
  const issuer = `${base}/u/${relayId}`;
  const authUrl = new URL(`${issuer}/oauth/authorize`);
  authUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    scope,
    resource: `${issuer}/mcp`,
  }).toString();
  const pageRes = await fetch(authUrl);
  const page = await pageRes.text();
  assert.equal(pageRes.status, 200, page);
  assert.match(page, /Approve this connection in the Instagram Bridge app on your PC/);
  const requestId = page.match(/request_id=([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(requestId, "waiting page carries a status request_id");
  const shownCode = page.match(/class="code">([A-Z2-9-]+)</)?.[1];
  return { verifier, issuer, requestId, shownCode };
}

/** Drive authorize -> bridge approval -> token. Returns tokens + details. */
async function connect(base, relayId, secret, { clientId, redirectUri, scope = "mcp offline_access", clientSecret = null, decision = "approve", state = "state-xyz" }) {
  const { verifier, issuer, requestId, shownCode } =
    await startAuthorize(base, relayId, { clientId, redirectUri, scope, state });

  const items = await poll(base, relayId, secret);
  const approval = items.find((i) => i.kind === "approval");
  assert.ok(approval, `approval item delivered by poll, got ${JSON.stringify(items)}`);
  assert.equal(approval.code, shownCode);
  assert.equal(approval.scope, scope);
  assert.ok(approval.expires_at);

  let status = await (await fetch(`${issuer}/oauth/authorize/status?request_id=${requestId}`)).json();
  assert.equal(status.status, "pending");

  const decisionRes = await bridgePost(base, "/relay/approval", secret, {
    relay_id: relayId, id: approval.id, decision,
  });
  assert.equal(decisionRes.status, 200);

  status = await (await fetch(`${issuer}/oauth/authorize/status?request_id=${requestId}`)).json();
  if (decision === "deny") return { status, approval, verifier };
  assert.equal(status.status, "approved");
  const redirect = new URL(status.redirect_to);
  assert.equal(redirect.searchParams.get("state"), state);
  assert.equal(redirect.searchParams.get("iss"), issuer); // RFC 9207
  const code = redirect.searchParams.get("code");
  assert.ok(code);

  const tokenParams = {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    client_id: clientId,
    resource: `${issuer}/mcp`,
  };
  if (clientSecret) tokenParams.client_secret = clientSecret;
  const tokenRes = await fetch(`${issuer}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(tokenParams).toString(),
  });
  const tokens = await tokenRes.json();
  assert.equal(tokenRes.status, 200, JSON.stringify(tokens));
  return { tokens, code, verifier, approval, status, tokenParams };
}

/** One MCP call answered by a simulated bridge poll/respond cycle. */
async function mcpCall(base, relayId, secret, accessToken, rpcBody = { jsonrpc: "2.0", id: 7, method: "tools/list" }) {
  const pollPromise = poll(base, relayId, secret);
  const mcpPromise = fetch(`${base}/u/${relayId}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(rpcBody),
  });
  const items = await pollPromise;
  const item = items.find((i) => i.kind === "mcp");
  assert.ok(item, `mcp item delivered by poll, got ${JSON.stringify(items)}`);
  assert.equal(JSON.parse(item.body).method, rpcBody.method);
  assert.equal(item.headers["mcp-protocol-version"], "2025-06-18");
  assert.match(item.headers.accept, /text\/event-stream/);
  const respondRes = await bridgePost(base, "/relay/respond", secret, {
    relay_id: relayId,
    id: item.id,
    status: 200,
    headers: { "content-type": "application/json", "mcp-session-id": "sess-1", "content-length": "9999" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcBody.id, result: { tools: [{ name: "post_reel" }] } }),
  });
  assert.equal(respondRes.status, 200);
  const mcpRes = await mcpPromise;
  return { res: mcpRes, body: await mcpRes.json(), item, items };
}

test("enroll: validation, idempotent re-enroll, wrong secret 401, empty poll, secret never stored/logged", async (t) => {
  const { base, dbPath, logs } = await boot(t);
  const relayId = b64url(18);
  const secret = b64url(32);

  let res = await fetch(`${base}/relay/enroll`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relay_id: "bad id!", relay_secret: secret }),
  });
  assert.equal(res.status, 400);
  res = await fetch(`${base}/relay/enroll`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relay_id: relayId, relay_secret: "short" }),
  });
  assert.equal(res.status, 400);

  const first = await enroll(base, relayId, secret);
  assert.equal(first.res.status, 200);
  assert.deepEqual(first.body, { ok: true, mcp_url: `${base}/u/${relayId}/mcp` });

  const again = await enroll(base, relayId, secret);
  assert.equal(again.res.status, 200);
  assert.equal(again.body.mcp_url, first.body.mcp_url);

  const wrong = await enroll(base, relayId, b64url(32));
  assert.equal(wrong.res.status, 401);

  // Bridge auth: wrong secret and unknown relay both 401.
  res = await bridgePost(base, "/relay/poll", b64url(32), { relay_id: relayId });
  assert.equal(res.status, 401);
  res = await bridgePost(base, "/relay/poll", secret, { relay_id: b64url(18) });
  assert.equal(res.status, 401);

  // Empty long-poll times out with no items.
  assert.deepEqual(await poll(base, relayId, secret), []);

  const dbBytes = readFileSync(dbPath).toString("latin1");
  assert.ok(!dbBytes.includes(secret), "relay secret leaked into DB");
  assert.ok(!logs.join("\n").includes(secret), "relay secret leaked into logs");
});

test("discovery metadata (both well-known shapes) + MCP unauth 401 + 405", async (t) => {
  const { base } = await boot(t);
  const { relayId } = await enroll(base);
  const issuer = `${base}/u/${relayId}`;

  const prm1 = await (await fetch(`${issuer}/.well-known/oauth-protected-resource`)).json();
  const prm2 = await (await fetch(`${base}/.well-known/oauth-protected-resource/u/${relayId}/mcp`)).json();
  assert.deepEqual(prm1, prm2);
  assert.equal(prm1.resource, `${issuer}/mcp`);
  assert.deepEqual(prm1.authorization_servers, [issuer]);
  assert.deepEqual(prm1.scopes_supported, ["mcp", "offline_access"]);
  assert.deepEqual(prm1.bearer_methods_supported, ["header"]);

  const as1 = await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json();
  const as2 = await (await fetch(`${base}/.well-known/oauth-authorization-server/u/${relayId}`)).json();
  assert.deepEqual(as1, as2);
  assert.equal(as1.issuer, issuer);
  assert.equal(as1.authorization_endpoint, `${issuer}/oauth/authorize`);
  assert.equal(as1.token_endpoint, `${issuer}/oauth/token`);
  assert.equal(as1.registration_endpoint, `${issuer}/oauth/register`);
  assert.deepEqual(as1.response_types_supported, ["code"]);
  assert.deepEqual(as1.grant_types_supported, ["authorization_code", "refresh_token"]);
  assert.deepEqual(as1.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(as1.token_endpoint_auth_methods_supported, ["none", "client_secret_post", "private_key_jwt"]);
  assert.equal(as1.client_id_metadata_document_supported, true);
  assert.equal(as1.authorization_response_iss_parameter_supported, true);

  for (const id of [relayId, b64url(18)]) {
    const res = await fetch(`${base}/u/${id}/mcp`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(res.status, 401);
    const www = res.headers.get("www-authenticate");
    assert.match(www, new RegExp(`resource_metadata="${base}/u/${id}/\\.well-known/oauth-protected-resource"`));
    assert.match(www, /scope="mcp"/);
    assert.equal((await res.json()).error.code, -32001);
  }

  for (const method of ["GET", "DELETE"]) {
    const res = await fetch(`${issuer}/mcp`, { method });
    assert.equal(res.status, 405);
    await res.text();
  }
});

test("full flow: DCR -> authorize -> approve via poll -> PKCE token -> MCP -> refresh rotation/reuse -> revoke", async (t) => {
  const { base, logs } = await boot(t);
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/test123";

  const { res: regRes, body: reg } = await register(base, relayId);
  assert.equal(regRes.status, 201);
  assert.ok(reg.client_id);
  assert.equal(reg.client_secret, undefined); // public client
  assert.equal(reg.application_type, "web");
  assert.deepEqual(reg.redirect_uris, [redirectUri]);

  // Wrong redirect_uri is refused before any approval is created.
  const { challenge } = pkce();
  let res = await fetch(`${base}/u/${relayId}/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: "https://evil.example.com/cb",
    code_challenge: challenge, code_challenge_method: "S256",
  })}`);
  assert.equal(res.status, 400);
  await res.text();
  // PKCE is mandatory.
  res = await fetch(`${base}/u/${relayId}/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: redirectUri,
  })}`);
  assert.equal(res.status, 400);
  await res.text();

  const { tokens, code, tokenParams } = await connect(base, relayId, secret, {
    clientId: reg.client_id, redirectUri,
  });
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 86400);
  assert.equal(tokens.scope, "mcp offline_access");
  assert.ok(tokens.access_token && tokens.refresh_token);

  // Code is single-use.
  res = await fetch(`${base}/u/${relayId}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(tokenParams).toString(),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "invalid_grant");
  assert.ok(code);

  // MCP roundtrip through poll/respond.
  const { res: mcpRes, body: mcpBody } = await mcpCall(base, relayId, secret, tokens.access_token);
  assert.equal(mcpRes.status, 200);
  assert.equal(mcpRes.headers.get("mcp-session-id"), "sess-1");
  assert.equal(mcpBody.result.tools[0].name, "post_reel");

  // Clients list for the bridge UI.
  res = await bridgePost(base, "/relay/clients", secret, { relay_id: relayId });
  const { clients } = await res.json();
  assert.equal(clients.length, 1);
  assert.equal(clients[0].client_name, "Test AI");
  assert.ok(clients[0].created_at);

  // Refresh rotation: old refresh works once, reuse revokes the family.
  const refresh = (refreshToken) => fetch(`${base}/u/${relayId}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: reg.client_id }).toString(),
  });
  const rotatedRes = await refresh(tokens.refresh_token);
  assert.equal(rotatedRes.status, 200);
  const rotated = await rotatedRes.json();
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);

  const reuseRes = await refresh(tokens.refresh_token);
  assert.equal(reuseRes.status, 400);
  // Family revoked: the rotated pair is dead too.
  assert.equal((await refresh(rotated.refresh_token)).status, 400);
  res = await fetch(`${base}/u/${relayId}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rotated.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(res.status, 401);
  await res.text();

  // Reconnect, then revoke from the bridge: token dies, list empties.
  const second = await connect(base, relayId, secret, { clientId: reg.client_id, redirectUri });
  res = await bridgePost(base, "/relay/clients/revoke", secret, { relay_id: relayId, client_record_id: clients[0].id });
  assert.equal(res.status, 200);
  res = await fetch(`${base}/u/${relayId}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${second.tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(res.status, 401);
  await res.text();
  const after = await (await bridgePost(base, "/relay/clients", secret, { relay_id: relayId })).json();
  assert.deepEqual(after.clients, []);
  // The revoked client's refresh token is dead too.
  assert.equal((await refresh(second.tokens.refresh_token)).status, 400);

  // Revoke kept the registration: the SAME client_id reconnects through
  // a fresh approval, with no re-registration and no "Unknown client".
  const third = await connect(base, relayId, secret, { clientId: reg.client_id, redirectUri });
  const reconnected = await (await bridgePost(base, "/relay/clients", secret, { relay_id: relayId })).json();
  assert.equal(reconnected.clients.length, 1);
  assert.equal(reconnected.clients[0].id, clients[0].id);
  const { res: mcpRes2 } = await mcpCall(base, relayId, secret, third.tokens.access_token);
  assert.equal(mcpRes2.status, 200);

  // A merely-registered (never approved) client is not "connected".
  await register(base, relayId, { client_name: "Never Approved" });
  const listed = await (await bridgePost(base, "/relay/clients", secret, { relay_id: relayId })).json();
  assert.equal(listed.clients.length, 1);

  const allLogs = logs.join("\n");
  assert.ok(!allLogs.includes(tokens.access_token) && !allLogs.includes(tokens.refresh_token), "tokens leaked into logs");
});

test("long OAuth state (Gemini web) survives authorize -> approval -> token; absurd state refused", async (t) => {
  const { base } = await boot(t);
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/test123";
  const { body: reg } = await register(base, relayId);
  // Gemini web sends a state far beyond the old 512-char cap (live
  // 2026-12-16: "The state value is too long."). It is opaque: accept
  // and echo it back byte-for-byte through the whole flow.
  const longState = `gemini-${"Ab1-_".repeat(400)}`; // 2007 chars
  const { tokens, status } = await connect(base, relayId, secret, {
    clientId: reg.client_id, redirectUri, state: longState,
  });
  assert.ok(tokens.access_token);
  assert.equal(new URL(status.redirect_to).searchParams.get("state"), longState);
  // The bound still exists, just higher.
  const { challenge } = pkce();
  const res = await fetch(`${base}/u/${relayId}/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256",
    state: "x".repeat(4097),
  })}`);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /state value is too long/);
});

test("deny and expire paths surface via authorize status", async (t) => {
  const { base, relay } = await boot(t);
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://client.example.com/callback";
  const { body: reg } = await register(base, relayId, { redirect_uris: [redirectUri] });

  const denied = await connect(base, relayId, secret, { clientId: reg.client_id, redirectUri, decision: "deny" });
  assert.equal(denied.status.status, "denied");
  const denyUrl = new URL(denied.status.redirect_to);
  assert.equal(denyUrl.searchParams.get("error"), "access_denied");
  assert.equal(denyUrl.searchParams.get("iss"), `${base}/u/${relayId}`);
  assert.equal(denyUrl.searchParams.get("state"), "state-xyz");

  // Expiry: create an approval, age it past its TTL, status reports expired.
  const { challenge } = pkce();
  const page = await (await fetch(`${base}/u/${relayId}/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", state: "s2",
  })}`)).text();
  const requestId = page.match(/request_id=([A-Za-z0-9_-]+)/)[1];
  relay._state.approvals.get(requestId).expiresAt = Date.now() - 1;
  const status = await (await fetch(`${base}/u/${relayId}/oauth/authorize/status?request_id=${requestId}`)).json();
  assert.equal(status.status, "expired");
  assert.equal(new URL(status.redirect_to).searchParams.get("error"), "access_denied");
});

test("approval re-surfaces on every poll (concurrent + later pollers) until decided", async (t) => {
  // Long poll timeout: both concurrent pollers must be woken by the new
  // approval, not left holding until the timeout (single-delivery would
  // strand the approval in whichever process — GUI or headless — won).
  const { base } = await boot(t, { relayOptions: { pollTimeoutMs: 3000 } });
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://client.example.com/callback";
  const { body: reg } = await register(base, relayId, { redirect_uris: [redirectUri] });

  const pollA = poll(base, relayId, secret); // e.g. headless --relay
  const pollB = poll(base, relayId, secret); // e.g. GUI
  await sleep(75); // both polls are held waiters before the approval exists
  const startedAt = Date.now();
  const first = await startAuthorize(base, relayId, { clientId: reg.client_id, redirectUri });
  const [itemsA, itemsB] = await Promise.all([pollA, pollB]);
  assert.ok(Date.now() - startedAt < 1500, "both pollers woken promptly by the approval");
  const approvalsOf = (items) => items.filter((i) => i.kind === "approval");
  assert.equal(approvalsOf(itemsA).length, 1);
  assert.equal(approvalsOf(itemsB).length, 1);
  const approval = approvalsOf(itemsA)[0];
  assert.equal(approvalsOf(itemsB)[0].id, approval.id);
  assert.equal(approval.code, first.shownCode);

  // Later polls keep re-surfacing the same undecided approval, exactly
  // once per response (the bridge de-dupes by id).
  for (let i = 0; i < 2; i++) {
    const items = await poll(base, relayId, secret);
    assert.equal(approvalsOf(items).length, 1);
    assert.equal(approvalsOf(items)[0].id, approval.id);
    assert.equal(approvalsOf(items)[0].code, approval.code);
  }

  // An invalid decision does not decide (or lose) the approval.
  let res = await bridgePost(base, "/relay/approval", secret, {
    relay_id: relayId, id: approval.id, decision: "maybe",
  });
  assert.equal(res.status, 400);
  await res.text();
  assert.equal(approvalsOf(await poll(base, relayId, secret))[0]?.id, approval.id);

  // Once approved it stops re-surfacing; a new approval surfaces alone.
  res = await bridgePost(base, "/relay/approval", secret, {
    relay_id: relayId, id: approval.id, decision: "approve",
  });
  assert.equal(res.status, 200);
  await res.text();
  await startAuthorize(base, relayId, { clientId: reg.client_id, redirectUri });
  const items = await poll(base, relayId, secret);
  assert.equal(approvalsOf(items).length, 1);
  assert.notEqual(approvalsOf(items)[0].id, approval.id);

  // Two simultaneously pending approvals both re-surface on each poll.
  await startAuthorize(base, relayId, { clientId: reg.client_id, redirectUri });
  const both = approvalsOf(await poll(base, relayId, secret));
  assert.equal(both.length, 2);
  assert.ok(both.some((a) => a.id === approvalsOf(items)[0].id));
});

test("MCP items are delivered once while a pending approval keeps re-surfacing", async (t) => {
  // Longer approval hold so the poll in mcpCall is still held when the
  // MCP item is enqueued and wakes it (instead of returning approval-only
  // first, which is also correct but races this assertion).
  const { base } = await boot(t, { relayOptions: { approvalPollHoldMs: 250 } });
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://client.example.com/callback";
  const { body: reg } = await register(base, relayId, { redirect_uris: [redirectUri] });
  const { tokens } = await connect(base, relayId, secret, { clientId: reg.client_id, redirectUri });

  // A second, still-undecided approval is pending during the MCP call.
  await startAuthorize(base, relayId, { clientId: reg.client_id, redirectUri });
  const { items, item } = await mcpCall(base, relayId, secret, tokens.access_token);
  assert.equal(items.filter((i) => i.kind === "mcp").length, 1);
  const pending = items.filter((i) => i.kind === "approval");
  assert.equal(pending.length, 1);

  // Subsequent polls re-surface the approval but never the MCP item.
  for (let i = 0; i < 2; i++) {
    const later = await poll(base, relayId, secret);
    assert.equal(later.filter((x) => x.kind === "mcp").length, 0, "MCP item re-delivered");
    assert.ok(!later.some((x) => x.id === item.id));
    assert.equal(later.filter((x) => x.kind === "approval")[0]?.id, pending[0].id);
  }

  // Denied: the approval stops re-surfacing too.
  const res = await bridgePost(base, "/relay/approval", secret, {
    relay_id: relayId, id: pending[0].id, decision: "deny",
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.deepEqual(await poll(base, relayId, secret), []);
});

test("expired approval is not re-surfaced on poll", async (t) => {
  const { base, relay } = await boot(t);
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://client.example.com/callback";
  const { body: reg } = await register(base, relayId, { redirect_uris: [redirectUri] });

  const { requestId } = await startAuthorize(base, relayId, { clientId: reg.client_id, redirectUri });
  const items = await poll(base, relayId, secret);
  assert.equal(items.filter((i) => i.kind === "approval").length, 1);

  relay._state.approvals.get(requestId).expiresAt = Date.now() - 1;
  assert.deepEqual(await poll(base, relayId, secret), []);
  const status = await (await fetch(`${base}/u/${relayId}/oauth/authorize/status?request_id=${requestId}`)).json();
  assert.equal(status.status, "expired");
});

test("offline bridge fast-503, MCP timeout 504, body cap 413", async (t) => {
  const { base } = await boot(t, { relayOptions: { offlineMs: 250, mcpTimeoutMs: 350 } });
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://client.example.com/callback";
  const { body: reg } = await register(base, relayId, { redirect_uris: [redirectUri] });
  const { tokens } = await connect(base, relayId, secret, { clientId: reg.client_id, redirectUri });

  // Oversized MCP body is rejected before queueing.
  let res = await fetch(`${base}/u/${relayId}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: "x".repeat(2 * 1024 * 1024 + 1),
  });
  assert.equal(res.status, 413);
  await res.text();

  // Bridge stops polling -> fast 503 with the exact contract message.
  await sleep(400);
  res = await fetch(`${base}/u/${relayId}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
  });
  assert.equal(res.status, 503);
  const offline = await res.json();
  assert.equal(offline.id, 9);
  assert.match(offline.error.message, /bridge offline, open the app on your PC/);

  // Bridge polls (online) but never responds -> 504 after the MCP timeout.
  const pollPromise = poll(base, relayId, secret);
  res = await fetch(`${base}/u/${relayId}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
  });
  assert.equal(res.status, 504);
  await res.text();
  const items = await pollPromise;
  assert.equal(items[0].kind, "mcp");
});

test("wrong-relay token rejected; disable wipes relay, clients and tokens", async (t) => {
  const { base } = await boot(t);
  const a = await enroll(base);
  const b = await enroll(base);
  const redirectUri = "https://client.example.com/callback";
  const { body: reg } = await register(base, a.relayId, { redirect_uris: [redirectUri] });
  const { tokens } = await connect(base, a.relayId, a.secret, { clientId: reg.client_id, redirectUri });

  // A's token on B's MCP URL: same 401 as no token.
  let res = await fetch(`${base}/u/${b.relayId}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(res.status, 401);
  await res.text();
  // A's refresh token on B's token endpoint: invalid_grant.
  res = await fetch(`${base}/u/${b.relayId}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: reg.client_id }).toString(),
  });
  assert.equal(res.status, 400);
  await res.text();

  // Disable A: poll auth dies, token dies, re-enroll starts clean.
  res = await bridgePost(base, "/relay/disable", a.secret, { relay_id: a.relayId });
  assert.equal(res.status, 200);
  res = await bridgePost(base, "/relay/poll", a.secret, { relay_id: a.relayId });
  assert.equal(res.status, 401);
  await res.text();
  res = await fetch(`${base}/u/${a.relayId}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(res.status, 401);
  await res.text();
  const reEnrolled = await enroll(base, a.relayId, a.secret);
  assert.equal(reEnrolled.res.status, 200);
  const { clients } = await (await bridgePost(base, "/relay/clients", a.secret, { relay_id: a.relayId })).json();
  assert.deepEqual(clients, []);
});

test("CIMD: stubbed metadata document connects end-to-end; SSRF targets blocked", async (t) => {
  const clientId = "https://ai.example.com/oauth/client.json";
  const redirectUri = "https://ai.example.com/callback";
  const doc = {
    client_id: clientId,
    client_name: "Example AI",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "none",
  };
  let dnsAnswer = [{ address: "93.184.216.34", family: 4 }];
  const fetchFn = async (url) => {
    if (url === clientId) {
      return new Response(JSON.stringify(doc), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "https://redir.example.com/client.json") {
      return new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/latest/meta-data" } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const { base } = await boot(t, { fetchFn, dnsLookup: async () => dnsAnswer });
  const { relayId, secret } = await enroll(base);

  const { tokens } = await connect(base, relayId, secret, { clientId, redirectUri });
  const { res, body } = await mcpCall(base, relayId, secret, tokens.access_token);
  assert.equal(res.status, 200);
  assert.equal(body.result.tools[0].name, "post_reel");
  const { clients } = await (await bridgePost(base, "/relay/clients", secret, { relay_id: relayId })).json();
  assert.equal(clients.length, 1);
  assert.equal(clients[0].client_name, "Example AI");

  const { challenge } = pkce();
  const authorize = (cid) => fetch(`${base}/u/${relayId}/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: cid, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256",
  })}`);

  // DNS resolving to a link-local metadata address is blocked.
  dnsAnswer = [{ address: "169.254.169.254", family: 4 }];
  let res2 = await authorize("https://sneaky.example.com/client.json");
  assert.equal(res2.status, 400);
  await res2.text();
  // Private IP literal client_id is blocked without any fetch.
  res2 = await authorize("https://127.0.0.1/client.json");
  assert.equal(res2.status, 400);
  await res2.text();
  // Redirect from a public URL to a private address is blocked.
  dnsAnswer = [{ address: "93.184.216.34", family: 4 }];
  res2 = await authorize("https://redir.example.com/client.json");
  assert.equal(res2.status, 400);
  await res2.text();
});

test("confidential DCR client: secret required at token endpoint; redirect URI rules", async (t) => {
  const { base } = await boot(t);
  const { relayId, secret } = await enroll(base);

  let { res, body } = await register(base, relayId, { redirect_uris: ["http://evil.example.com/cb"] });
  assert.equal(res.status, 400);
  assert.equal(body.error, "invalid_client_metadata");
  ({ res, body } = await register(base, relayId, { redirect_uris: ["http://localhost:8765/cb"] }));
  assert.equal(res.status, 201);

  const redirectUri = "https://client.example.com/callback";
  ({ res, body } = await register(base, relayId, {
    redirect_uris: [redirectUri], token_endpoint_auth_method: "client_secret_post",
  }));
  assert.equal(res.status, 201);
  assert.ok(body.client_secret, "confidential client receives a secret once");

  // Approve, then try token exchange without the secret.
  const { verifier, challenge } = pkce();
  const page = await (await fetch(`${base}/u/${relayId}/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: body.client_id, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", state: "s",
  })}`)).text();
  const requestId = page.match(/request_id=([A-Za-z0-9_-]+)/)[1];
  const approval = (await poll(base, relayId, secret)).find((i) => i.kind === "approval");
  await bridgePost(base, "/relay/approval", secret, { relay_id: relayId, id: approval.id, decision: "approve" });
  const status = await (await fetch(`${base}/u/${relayId}/oauth/authorize/status?request_id=${requestId}`)).json();
  const code = new URL(status.redirect_to).searchParams.get("code");
  const exchange = (extra) => fetch(`${base}/u/${relayId}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, code_verifier: verifier,
      redirect_uri: redirectUri, client_id: body.client_id, ...extra,
    }).toString(),
  });
  res = await exchange({});
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, "invalid_client");
  res = await exchange({ client_secret: body.client_secret });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).access_token);
});

test("SSRF / redirect helpers", () => {
  for (const ip of ["127.0.0.1", "10.0.0.5", "172.16.1.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "224.0.0.1",
    // Embedding forms + ranges that must not slip through:
    "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1",
    "2002:7f00:1::1", "2001::1", "fec0::1", "100.64.0.1", "100.127.255.255", "192.88.99.1", "not-an-ip", ""]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ["93.184.216.34", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946", "::ffff:5db8:d822", "64:ff9b::5db8:d822", "100.128.0.1"]) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
  assert.equal(isValidRedirectUri("https://oauth-redirect.googleusercontent.com/r/abc"), true);
  assert.equal(isValidRedirectUri("http://127.0.0.1:8765/cb"), true);
  assert.equal(isValidRedirectUri("http://evil.example.com/cb"), false);
  assert.equal(isValidRedirectUri("https://user:pass@example.com/cb"), false);
  assert.equal(isValidRedirectUri("https://example.com/cb#frag"), false);
});

test("refresh token only with offline_access scope + refresh grant", async (t) => {
  const { base } = await boot(t);
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://client.example.com/callback";

  // Scope "mcp" only: no 90-day refresh credential is issued.
  const a = await register(base, relayId, { redirect_uris: [redirectUri] });
  const plain = await connect(base, relayId, secret, { clientId: a.body.client_id, redirectUri, scope: "mcp" });
  assert.ok(plain.tokens.access_token);
  assert.equal(plain.tokens.refresh_token, undefined);

  // offline_access requested but the client never registered the
  // refresh_token grant: still no refresh token.
  const b = await register(base, relayId, { redirect_uris: [redirectUri], grant_types: ["authorization_code"] });
  const noGrant = await connect(base, relayId, secret, { clientId: b.body.client_id, redirectUri });
  assert.ok(noGrant.tokens.access_token);
  assert.equal(noGrant.tokens.refresh_token, undefined);
});

test("pending-approval cap + authorize status has no CORS", async (t) => {
  const { base } = await boot(t, { relayOptions: { maxPendingApprovalsPerRelay: 2 } });
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://client.example.com/callback";
  const { body: reg } = await register(base, relayId, { redirect_uris: [redirectUri] });
  const first = await startAuthorize(base, relayId, { clientId: reg.client_id, redirectUri });
  await startAuthorize(base, relayId, { clientId: reg.client_id, redirectUri });
  const { challenge } = pkce();
  const third = await fetch(`${base}/u/${relayId}/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256",
  })}`);
  assert.equal(third.status, 429);
  await third.text();
  // The status reply can carry a code: same-origin only, no CORS grant.
  const statusRes = await fetch(`${base}/u/${relayId}/oauth/authorize/status?request_id=${first.requestId}`);
  assert.equal(statusRes.headers.get("access-control-allow-origin"), null);
  await statusRes.json();
});

test("poll waiter cap per relay", async (t) => {
  const { base } = await boot(t, { relayOptions: { maxPollWaitersPerRelay: 1, pollTimeoutMs: 1500 } });
  const { relayId, secret } = await enroll(base);
  const held = bridgePost(base, "/relay/poll", secret, { relay_id: relayId });
  await sleep(150); // let the first poll park as a waiter
  const second = await bridgePost(base, "/relay/poll", secret, { relay_id: relayId });
  assert.equal(second.status, 429);
  await second.json();
  const heldRes = await held;
  assert.equal(heldRes.status, 200);
  await heldRes.json();
});

test("DCR cap prunes inactive registrations instead of dead-ending", async (t) => {
  const { base } = await boot(t, { relayOptions: { maxClientsPerRelay: 2 } });
  const { relayId, secret } = await enroll(base);
  const redirectUri = "https://client.example.com/callback";
  const a = await register(base, relayId, { redirect_uris: [redirectUri], client_name: "A" });
  const b = await register(base, relayId, { redirect_uris: [redirectUri], client_name: "B" });
  assert.equal(a.res.status, 201);
  assert.equal(b.res.status, 201);
  // Cap is full of never-approved registrations: a third registration
  // prunes the oldest inactive one (A) instead of failing forever.
  const c = await register(base, relayId, { redirect_uris: [redirectUri], client_name: "C" });
  assert.equal(c.res.status, 201, JSON.stringify(c.body));
  const { challenge } = pkce();
  const authorize = (cid) => fetch(`${base}/u/${relayId}/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id: cid, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256",
  })}`);
  const goneRes = await authorize(a.body.client_id);
  assert.equal(goneRes.status, 400); // A was pruned
  await goneRes.text();
  const keptRes = await authorize(b.body.client_id);
  assert.equal(keptRes.status, 200); // B kept
  await keptRes.text();
});

test("spoofed X-Forwarded-For cannot rotate past rate limits (trust proxy)", async (t) => {
  const { base } = await boot(t);
  config.trustProxy = true;
  t.after(() => { config.trustProxy = false; });
  // Enroll bucket is 60/hour per IP. Rotating the client-supplied first
  // XFF entry while the proxy-appended last entry stays the same must
  // still hit the limit.
  let lastStatus = 0;
  for (let i = 0; i < 61; i++) {
    const res = await fetch(`${base}/relay/enroll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": `1.2.3.${i}, 9.9.9.9` },
      body: JSON.stringify({ relay_id: b64url(18), relay_secret: b64url(32) }),
    });
    lastStatus = res.status;
    await res.json().catch(() => ({}));
    if (i < 60) assert.equal(res.status, 200, `enroll ${i}`);
  }
  assert.equal(lastStatus, 429);
});

test("CIMD private_key_jwt (ChatGPT-shaped doc): assertion verified, replay/wrong-aud rejected, refresh re-verified", async (t) => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key-1", use: "sig", alg: "RS256" };
  const clientId = "https://chatgpt.example.com/oauth/AbC123/client.json";
  const redirectUri = "https://chatgpt.example.com/connector/oauth/AbC123";
  const jwksUri = "https://chatgpt.example.com/oauth/jwks.json";
  // Exactly ChatGPT's published shape: singular private_key_jwt preference,
  // plural list also offering "none", RS256 + jwks_uri.
  const doc = {
    client_id: clientId,
    client_name: "ChatGPT",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    token_endpoint_auth_signing_alg: "RS256",
    jwks_uri: jwksUri,
  };
  const fetchFn = async (url) => {
    if (url === clientId) return new Response(JSON.stringify(doc), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url === jwksUri) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "Content-Type": "application/json" } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const { base } = await boot(t, { fetchFn, dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }] });
  const { relayId, secret } = await enroll(base);
  const issuer = `${base}/u/${relayId}`;

  // AS metadata advertises the method + alg so ChatGPT selects it.
  const asMeta = await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json();
  assert.ok(asMeta.token_endpoint_auth_methods_supported.includes("private_key_jwt"));
  assert.deepEqual(asMeta.token_endpoint_auth_signing_alg_values_supported, ["RS256", "ES256"]);

  const assertion = ({ aud = `${issuer}/oauth/token`, jti = b64url(12), expOffset = 300 } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const input = `${enc({ alg: "RS256", kid: "test-key-1", typ: "JWT" })}.${enc({
      iss: clientId, sub: clientId, aud, iat: now, exp: now + expOffset, jti,
    })}`;
    const sig = sign("sha256", Buffer.from(input), privateKey).toString("base64url");
    return `${input}.${sig}`;
  };
  const assertionParams = (jwt) => ({
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: jwt,
  });

  // Authorize + approve (this used to 400 with the reported error).
  const { verifier, requestId } = await startAuthorize(base, relayId, { clientId, redirectUri });
  const approval = (await poll(base, relayId, secret)).find((i) => i.kind === "approval");
  await bridgePost(base, "/relay/approval", secret, { relay_id: relayId, id: approval.id, decision: "approve" });
  const status = await (await fetch(`${issuer}/oauth/authorize/status?request_id=${requestId}`)).json();
  const code = new URL(status.redirect_to).searchParams.get("code");
  const exchange = (extra) => fetch(`${issuer}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, code_verifier: verifier,
      redirect_uri: redirectUri, client_id: clientId, ...extra,
    }).toString(),
  });

  let res = await exchange({}); // no assertion: must fail, code not consumed
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, "invalid_client");
  res = await exchange(assertionParams(assertion({ aud: "https://evil.example.com/token" })));
  assert.equal(res.status, 401);
  await res.text();
  const goodJwt = assertion();
  res = await exchange(assertionParams(goodJwt));
  assert.equal(res.status, 200);
  const tokens = await res.json();
  assert.ok(tokens.access_token && tokens.refresh_token);

  // Refresh: replaying the same assertion (same jti) is rejected;
  // a fresh assertion rotates successfully.
  const refresh = (extra) => fetch(`${issuer}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, ...extra,
    }).toString(),
  });
  res = await refresh(assertionParams(goodJwt));
  assert.equal(res.status, 401);
  await res.text();
  res = await refresh(assertionParams(assertion()));
  assert.equal(res.status, 200);
  assert.ok((await res.json()).access_token);
});

test("CIMD plural methods with only none usable: falls back to none; ES256 inline jwks works", async (t) => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  // Doc A: singular private_key_jwt but plural offers none and no keys
  // are published -> none (PKCE) is the only usable method.
  const clientA = "https://a.example.com/client.json";
  const redirectA = "https://a.example.com/cb";
  const docA = {
    client_id: clientA, client_name: "A", redirect_uris: [redirectA],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  };
  // Doc B: ES256 with inline jwks.
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "ec-1", use: "sig", alg: "ES256" };
  const clientB = "https://b.example.com/client.json";
  const redirectB = "https://b.example.com/cb";
  const docB = {
    client_id: clientB, client_name: "B", redirect_uris: [redirectB],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    jwks: { keys: [jwk] },
  };
  const docs = { [clientA]: docA, [clientB]: docB };
  const fetchFn = async (url) => {
    if (docs[url]) return new Response(JSON.stringify(docs[url]), { status: 200, headers: { "Content-Type": "application/json" } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const { base } = await boot(t, { fetchFn, dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }] });
  const { relayId, secret } = await enroll(base);

  const a = await connect(base, relayId, secret, { clientId: clientA, redirectUri: redirectA });
  assert.ok(a.tokens.access_token);

  const issuer = `${base}/u/${relayId}`;
  const { verifier, requestId } = await startAuthorize(base, relayId, { clientId: clientB, redirectUri: redirectB });
  const approval = (await poll(base, relayId, secret)).find((i) => i.kind === "approval");
  await bridgePost(base, "/relay/approval", secret, { relay_id: relayId, id: approval.id, decision: "approve" });
  const status = await (await fetch(`${issuer}/oauth/authorize/status?request_id=${requestId}`)).json();
  const code = new URL(status.redirect_to).searchParams.get("code");
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const input = `${enc({ alg: "ES256", kid: "ec-1", typ: "JWT" })}.${enc({
    iss: clientB, sub: clientB, aud: issuer, iat: now, exp: now + 300, jti: b64url(12),
  })}`;
  const sig = sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  const res = await fetch(`${issuer}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, code_verifier: verifier,
      redirect_uri: redirectB, // client_id omitted: assertion iss identifies the client
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: `${input}.${sig}`,
    }).toString(),
  });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).access_token);
});
