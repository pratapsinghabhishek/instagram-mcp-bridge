import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, createOAuthState, consumeOAuthState, completeOAuthState, createUploadTicket } from "../src/db.js";
import { sniffType, issueUploadTicket, handleUpload, MAX_MEDIA_BYTES } from "../src/media.js";
import { LocalFilesystemStorage } from "../src/storage.js";

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-media-db-"));
  return openDb(join(dir, "test.db"));
}

async function freshStorage() {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-media-"));
  const s = new LocalFilesystemStorage({ dir: join(dir, "files"), publicBaseUrl: "https://bridge.example.com/media" });
  await s.init();
  return s;
}

/** A mock PUT request: a readable stream with headers, like Node's http gives. */
function mockUploadRequest({ ticket, body }) {
  const req = Readable.from([body]);
  req.headers = { "x-upload-ticket": ticket };
  req.url = "/media/upload";
  req.method = "PUT";
  return req;
}

function fakeMp4(size = 1024) {
  const buf = Buffer.alloc(size);
  buf.write("ftyp", 4, "latin1"); // mp4 magic at bytes 4..8
  buf.write("isom", 8, "latin1");
  return buf;
}

test("sniffType recognises mp4/mov/jpg/png/webp by magic bytes, not extension", () => {
  assert.equal(sniffType(fakeMp4()).ext, "mp4");
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(sniffType(jpg).ext, "jpg");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  assert.equal(sniffType(png).ext, "png");
  const webp = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("WEBP", "latin1")]);
  assert.equal(sniffType(webp).ext, "webp");
  assert.equal(sniffType(Buffer.from("hello world, not media")), null);
  assert.equal(sniffType(Buffer.alloc(0)), null);
});

test("MAX_MEDIA_BYTES is Instagram's 100 MB limit", () => {
  assert.equal(MAX_MEDIA_BYTES, 100 * 1024 * 1024);
});

async function ticketedSetup() {
  const db = freshDb();
  const storage = await freshStorage();
  createOAuthState(db, { state: "s1", deliveryToken: "deliv-1", returnTo: "http://127.0.0.1:8791/x" });
  consumeOAuthState(db, "s1");
  completeOAuthState(db, "s1", "999888777");
  const { findCompletedStateByDeliveryToken } = await import("../src/db.js");
  const issued = await issueUploadTicket(db, { findCompletedStateByDeliveryToken }, "deliv-1");
  assert.ok(issued);
  return { db, storage, ticket: issued.ticket };
}

test("upload: no ticket -> 401, bad ticket -> 401", async () => {
  const { db, storage } = await ticketedSetup();
  const noTicket = await handleUpload(mockUploadRequest({ ticket: undefined, body: fakeMp4() }), { db, storage, ttlMs: 3600_000 });
  assert.equal(noTicket.status, 401);
  const badTicket = await handleUpload(mockUploadRequest({ ticket: "nope", body: fakeMp4() }), { db, storage, ttlMs: 3600_000 });
  assert.equal(badTicket.status, 401);
});

test("upload: happy path stores the file and returns a public URL + delete token", async () => {
  const { db, storage, ticket } = await ticketedSetup();
  const out = await handleUpload(mockUploadRequest({ ticket, body: fakeMp4(2048) }), { db, storage, ttlMs: 3600_000 });
  assert.equal(out.status, 201);
  assert.match(out.json.media_id, /^[0-9a-f]+\.mp4$/);
  assert.equal(out.json.public_url, `https://bridge.example.com/media/${out.json.media_id}`);
  assert.equal(out.json.content_type, "video/mp4");
  assert.equal(out.json.bytes, 2048);
  assert.ok(out.json.delete_token);
  assert.ok(await storage.exists(out.json.media_id));
});

test("upload: wrong file type is rejected by contents, and costs no ticket use", async () => {
  const { db, storage, ticket } = await ticketedSetup();
  const out = await handleUpload(
    mockUploadRequest({ ticket, body: Buffer.from("this is a text file pretending to be a video........") }),
    { db, storage, ttlMs: 3600_000 },
  );
  assert.equal(out.status, 415);
  // Ticket still has all 5 uses — a rejected file costs nothing.
  const { getUploadTicket } = await import("../src/db.js");
  assert.equal(getUploadTicket(db, ticket).uploads_used, 0);
});

test("upload: empty file is rejected", async () => {
  const { db, storage, ticket } = await ticketedSetup();
  const out = await handleUpload(mockUploadRequest({ ticket, body: Buffer.alloc(0) }), { db, storage, ttlMs: 3600_000 });
  assert.equal(out.status, 400);
});

test("issueUploadTicket: unknown delivery token -> null", async () => {
  const db = freshDb();
  const { findCompletedStateByDeliveryToken } = await import("../src/db.js");
  assert.equal(await issueUploadTicket(db, { findCompletedStateByDeliveryToken }, "nope"), null);
});

test("issueUploadTicket: at most 5 tickets per user per day — the 6th is refused", async () => {
  const db = freshDb();
  createOAuthState(db, { state: "s1", deliveryToken: "deliv-cap", returnTo: "http://127.0.0.1:8791/x" });
  consumeOAuthState(db, "s1");
  completeOAuthState(db, "s1", "999888777");
  const { findCompletedStateByDeliveryToken } = await import("../src/db.js");
  const finder = { findCompletedStateByDeliveryToken };
  for (let i = 0; i < 5; i++) assert.ok(await issueUploadTicket(db, finder, "deliv-cap"), `ticket ${i + 1} should be issued`);
  assert.equal(await issueUploadTicket(db, finder, "deliv-cap"), null, "6th ticket must be refused — reconnect for a fresh delivery token");
});

test("LocalFilesystemStorage.save: EXDEV (tmpdir on another device) falls back to copy + unlink", async () => {
  const { writeFileSync, existsSync, readFileSync } = await import("node:fs");
  const storage = await freshStorage();
  const tmpPath = join(mkdtempSync(join(tmpdir(), "ig-bridge-upload-")), "upload.bin");
  writeFileSync(tmpPath, "cover-bytes");
  const exdevRename = async () => {
    const e = new Error("EXDEV: cross-device link not permitted");
    e.code = "EXDEV";
    throw e;
  };
  const { bytes } = await storage.save("abc123.png", tmpPath, "image/png", exdevRename);
  assert.equal(bytes, "cover-bytes".length);
  assert.equal(readFileSync(storage.pathFor("abc123.png"), "utf-8"), "cover-bytes");
  assert.equal(existsSync(tmpPath), false);
});
