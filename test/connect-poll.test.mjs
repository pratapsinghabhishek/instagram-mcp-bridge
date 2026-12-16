/** connect-poll.test.mjs — bridge picks the connect result up by polling
 * the backend (the browser loopback POST is PNA-blocked in some browsers).
 * Fake backend only; no real network beyond 127.0.0.1. */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startConnect } from "../dist/connect.js";

function fakeBackend() {
  const state = { polls: 0, discards: 0, readyAfter: 2, outcome: null };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      const data = body ? JSON.parse(body) : {};
      if (req.url === "/oauth/instagram/result") {
        assert.ok(data.delivery_token, "delivery token travels in body");
        if (data.discard) { state.discards++; return json(200, { status: "discarded" }); }
        state.polls++;
        if (state.polls <= state.readyAfter || !state.outcome) return json(200, { status: "pending" });
        const out = state.outcome; state.outcome = null; // one-time server-side
        return json(200, out);
      }
      if (req.url === "/media/ticket") return json(201, { upload_ticket: "ticket-1", refresh_token: "refresh-1" });
      return json(404, {});
    });
  });
  return { server, state };
}

test("polling delivery saves the account without any browser POST", async () => {
  const { server: backend, state } = fakeBackend();
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "bridge-poll-"));
  const configPath = join(dir, "config.json");
  const envPath = join(dir, ".env");
  state.outcome = { status: "ready", result: { igUserId: "999888777", igUsername: "stud.playz", accessToken: "FAKE_TOKEN", expiresAt: Date.now() + 86400000 } };
  const connected = new Promise((resolve) => {
    const listener = startConnect({
      backend: `http://127.0.0.1:${backend.address().port}`,
      port: 0, envPath, configPath, stay: true, openBrowser: false,
      pollIntervalMs: 30, log: () => {},
      onConnected: (info) => resolve({ info, listener }),
      onError: (m) => resolve({ error: m, listener }),
    });
    // No polling until the user types the server code from the
    // callback page (Option A) — then pickup proceeds.
    setTimeout(() => {
      assert.equal(state.polls, 0, "no result polling before code entry");
      assert.equal(listener.submitPickupCode("ABCD-EFGH"), true);
    }, 80);
  });
  const { info, error, listener } = await connected;
  assert.equal(error, undefined);
  assert.equal(info.username, "stud.playz");
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(cfg.accounts[0].ig_user_id, "999888777");
  assert.ok(existsSync(envPath));
  assert.ok(!readFileSync(envPath, "utf8").includes("FAKE_TOKEN"), "token never in .env");
  listener.close(); backend.close();
});

test("polling delivery surfaces a backend error outcome", async () => {
  const { server: backend, state } = fakeBackend();
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "bridge-poll-err-"));
  state.readyAfter = 0;
  state.outcome = { status: "error", error: "meta_exchange_failed", message: "No Instagram account found. Try again." };
  const failed = new Promise((resolve) => {
    const listener = startConnect({
      backend: `http://127.0.0.1:${backend.address().port}`,
      port: 0, envPath: join(dir, ".env"), configPath: join(dir, "config.json"),
      stay: true, openBrowser: false, pollIntervalMs: 30, log: () => {},
      onConnected: () => resolve({ connected: true, listener }),
      onError: (m) => resolve({ message: m, listener }),
    });
    listener.submitPickupCode("ABCD-EFGH");
  });
  const { message, connected, listener } = await failed;
  assert.equal(connected, undefined);
  assert.match(message, /No Instagram account/);
  listener.close(); backend.close();
});
