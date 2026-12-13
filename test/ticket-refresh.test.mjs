/**
 * ticket-refresh.test.mjs — expired upload ticket auto-renews via the
 * rotating refresh credential; .env is updated with the new pair.
 * Run after `npm run build`: node --test test/ticket-refresh.test.mjs
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let server, base, seen, home;
before(async () => {
  seen = { refreshCalls: 0, uploadTickets: [] };
  server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/media/ticket/refresh") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.refreshCalls += 1;
        assert.equal(JSON.parse(body).refresh_token, "refresh-1");
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ upload_ticket: "fresh-ticket", refresh_token: "refresh-2" }));
      });
    } else if (req.method === "PUT" && req.url === "/media/upload") {
      req.resume();
      req.on("end", () => {
        seen.uploadTickets.push(req.headers["x-upload-ticket"]);
        if (req.headers["x-upload-ticket"] !== "fresh-ticket") {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "invalid_upload_ticket" }));
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ media_id: "x.mp4", public_url: `${base}/media/x.mp4`, delete_token: "d1" }));
      });
    } else res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  home = mkdtempSync(join(tmpdir(), "ig-bridge-refresh-"));
  process.env.BRIDGE_HOME = home;
  process.env.BRIDGE_BACKEND_URL = base;
  process.env.MEDIA_UPLOAD_TICKET = "expired-ticket";
  process.env.MEDIA_REFRESH_TOKEN = "refresh-1";
});
after(() => server.close());

test("401 ticket -> refresh -> retry succeeds, .env rotated", async () => {
  const { resolveMediaUrlWithUpload } = await import("../dist/temp-upload.js");
  const file = join(home, "reel.mp4");
  writeFileSync(file, Buffer.alloc(512, 3));
  const r = await resolveMediaUrlWithUpload(file, "Video");
  assert.equal(r.error, undefined);
  assert.equal(r.upload.url, `${base}/media/x.mp4`);
  assert.deepEqual(seen.uploadTickets, ["expired-ticket", "fresh-ticket"]);
  assert.equal(seen.refreshCalls, 1);
  const env = readFileSync(join(home, ".env"), "utf8");
  assert.match(env, /MEDIA_UPLOAD_TICKET=fresh-ticket/);
  assert.match(env, /MEDIA_REFRESH_TOKEN=refresh-2/);
});
