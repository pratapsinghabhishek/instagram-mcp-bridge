/**
 * token-store.test.mjs — OS credential store paths with a FAKE runner.
 * No real keychain/DPAPI/secret-tool is touched; the fake simulates
 * each OS CLI so store->verify->retrieve and failure-fallback logic
 * are proven before the Windows/Mac real-machine tests.
 * Run after `npm run build`: node --test test/token-store.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { storeToken, retrieveToken, storedTokenFromEntry, tokenStoreKind, _setRunnerForTests } from "../dist/token-store.js";

const FAKE = "EAA_FAKE_TOKEN_for_tests_only";

test("kind per platform", () => {
  assert.equal(tokenStoreKind("win32"), "dpapi");
  assert.equal(tokenStoreKind("darwin"), "keychain");
  assert.equal(tokenStoreKind("linux"), "secret-service");
  assert.equal(tokenStoreKind("freebsd"), null);
});

test("linux secret-service: store verifies by read-back, token via stdin", () => {
  if (process.platform !== "linux") return;
  let saved = null;
  _setRunnerForTests((file, argv, input) => {
    assert.equal(file, "secret-tool");
    if (argv[0] === "store") { saved = input; return ""; }
    if (argv[0] === "lookup") return saved + "\n";
    throw new Error("unexpected");
  });
  const stored = storeToken("stud-playz", FAKE);
  assert.deepEqual(stored, { kind: "secret-service", storedValue: "secret-service:stud-playz" });
  assert.equal(retrieveToken(stored), FAKE);
  _setRunnerForTests(null);
});

test("store failure returns null (caller keeps plain text, nothing lost)", () => {
  _setRunnerForTests(() => { throw Object.assign(new Error("not found"), { code: "ENOENT" }); });
  assert.equal(storeToken("stud-playz", FAKE), null);
  _setRunnerForTests(null);
});

test("read-back mismatch returns null (plain text must be kept)", () => {
  if (process.platform !== "linux") return;
  _setRunnerForTests((file, argv) => (argv[0] === "lookup" ? "something-else\n" : ""));
  assert.equal(storeToken("stud-playz", FAKE), null);
  _setRunnerForTests(null);
});

test("BRIDGE_TOKEN_STORE=off disables storing", () => {
  process.env.BRIDGE_TOKEN_STORE = "off";
  try {
    _setRunnerForTests(() => { throw new Error("must not be called"); });
    assert.equal(storeToken("stud-playz", FAKE), null);
  } finally {
    delete process.env.BRIDGE_TOKEN_STORE;
    _setRunnerForTests(null);
  }
});

test("storedTokenFromEntry parses dpapi + refs, ignores plain text", () => {
  assert.deepEqual(storedTokenFromEntry({ ig_access_token_dpapi: "Q0lQSEVS" }), { kind: "dpapi", storedValue: "Q0lQSEVS" });
  assert.deepEqual(storedTokenFromEntry({ token_ref: "keychain:stud-playz" }), { kind: "keychain", storedValue: "keychain:stud-playz" });
  assert.equal(storedTokenFromEntry({ ig_access_token: FAKE }), null);
  assert.equal(storedTokenFromEntry({}), null);
});
