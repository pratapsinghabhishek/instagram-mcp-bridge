/**
 * temp-upload.test.mjs — local file -> temp public URL against a
 * local fake backend (no real backend, no Instagram).
 * Run after `npm run build`: node --test test/temp-upload.test.mjs
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let server, base, seen;
before(async () => {
  seen = { uploads: [], deletes: [] };
  server = createServer((req, res) => {
    if (req.method === "PUT" && req.url === "/media/upload") {
      let bytes = 0;
      req.on("data", (c) => (bytes += c.length));
      req.on("end", () => {
        seen.uploads.push({ ticket: req.headers["x-upload-ticket"], bytes });
        if (req.headers["x-upload-ticket"] !== "fake-ticket") {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "invalid_upload_ticket", message: "expired" }));
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ media_id: "abc.mp4", public_url: `${base}/media/abc.mp4`, delete_token: "del-1" }));
      });
    } else if (req.method === "DELETE") {
      seen.deletes.push({ url: req.url, token: req.headers["x-delete-token"] });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ deleted: true }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.BRIDGE_BACKEND_URL = base;
  process.env.MEDIA_UPLOAD_TICKET = "fake-ticket";
});
after(() => server.close());

test("local file temp-uploads and deletes; URL passes through", async () => {
  const { resolveMediaUrlWithUpload, deleteTempUpload } = await import("../dist/temp-upload.js");
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-test-"));
  const file = join(dir, "reel.mp4");
  writeFileSync(file, Buffer.alloc(1024, 7));

  const r = await resolveMediaUrlWithUpload(file, "Video");
  assert.equal(r.error, undefined);
  assert.equal(r.upload.url, `${base}/media/abc.mp4`);
  assert.equal(r.upload.temporary, true);
  assert.equal(seen.uploads[0].bytes, 1024);

  await deleteTempUpload(r.upload);
  assert.deepEqual(seen.deletes, [{ url: "/media/abc.mp4", token: "del-1" }]);

  const direct = await resolveMediaUrlWithUpload("https://example.com/x.mp4", "Video");
  assert.equal(direct.upload.url, "https://example.com/x.mp4");
  assert.equal(direct.upload.temporary, false);
  assert.equal(seen.uploads.length, 1, "URL must not be re-uploaded");
});
