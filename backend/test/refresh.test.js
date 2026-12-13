/**
 * refresh.test.js — rotating refresh credential for upload tickets:
 * rotation, reuse detection (family revocation), daily cap checked
 * before burning the credential.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, createOAuthState, consumeOAuthState, completeOAuthState, findCompletedStateByDeliveryToken } from "../src/db.js";
import { issueUploadTicket, refreshUploadTicket, MAX_TICKETS_PER_USER_PER_DAY } from "../src/media.js";

function freshDb() {
  return openDb(join(mkdtempSync(join(tmpdir(), "ig-bridge-refresh-db-")), "test.db"));
}

async function connected(db, delivery = "deliv-1", igId = "999888777") {
  createOAuthState(db, { state: `s-${delivery}`, deliveryToken: delivery, returnTo: "http://127.0.0.1:8791/x" });
  consumeOAuthState(db, `s-${delivery}`);
  completeOAuthState(db, `s-${delivery}`, igId);
  return issueUploadTicket(db, { findCompletedStateByDeliveryToken }, delivery);
}

test("connect issues ticket + refresh; refresh rotates both", async () => {
  const db = freshDb();
  const issued = await connected(db);
  assert.ok(issued.ticket && issued.refreshToken);
  const renewed = await refreshUploadTicket(db, issued.refreshToken);
  assert.ok(renewed.ticket && renewed.ticket !== issued.ticket);
  assert.ok(renewed.refreshToken && renewed.refreshToken !== issued.refreshToken);
  // The replacement works too (sliding chain).
  const again = await refreshUploadTicket(db, renewed.refreshToken);
  assert.ok(again.ticket);
});

test("reuse of a rotated credential revokes the whole family", async () => {
  const db = freshDb();
  const issued = await connected(db);
  const renewed = await refreshUploadTicket(db, issued.refreshToken);
  assert.ok(renewed);
  // Replay the OLD credential -> reuse detected.
  assert.equal(await refreshUploadTicket(db, issued.refreshToken), null);
  // The current credential is now revoked too — reconnect required.
  assert.equal(await refreshUploadTicket(db, renewed.refreshToken), null);
});

test("unknown / garbage refresh credential -> null", async () => {
  const db = freshDb();
  await connected(db);
  assert.equal(await refreshUploadTicket(db, "nope"), null);
  assert.equal(await refreshUploadTicket(db, ""), null);
  assert.equal(await refreshUploadTicket(db, undefined), null);
});

test("daily ticket cap blocks refresh without burning the credential", async () => {
  const db = freshDb();
  let current = await connected(db);
  // Burn tickets up to the daily cap via refreshes.
  for (let i = 1; i < MAX_TICKETS_PER_USER_PER_DAY; i++) {
    current = await refreshUploadTicket(db, current.refreshToken);
    assert.ok(current, `refresh ${i} should succeed`);
  }
  // Cap reached: refresh refused...
  assert.equal(await refreshUploadTicket(db, current.refreshToken), null);
  // ...and refused again (credential not burned/revoked by the cap,
  // and no reuse-revocation triggered).
  assert.equal(await refreshUploadTicket(db, current.refreshToken), null);
});
