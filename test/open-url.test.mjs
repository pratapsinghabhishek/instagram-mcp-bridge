/**
 * open-url.test.mjs — live failure 2026-12-18: Windows auto-open used
 * `cmd /c start "" <url>`; Node does not quote `&`, so cmd truncated the
 * approval URL at the first `&`, dropping delivery_token and the backend
 * answered bad_delivery_token. Windows must use rundll32 (no shell).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOpenCommand } from "../dist/open-url.js";

const approval = "https://ig-bridge-backend.onrender.com/oauth/unified/start?return_to=http%3A%2F%2F127.0.0.1%3A8791%2Foauth-result&delivery_token=abc123";

test("windows: rundll32, full URL as one argv, no cmd shell", () => {
  const { file, argv } = buildOpenCommand("win32", approval);
  assert.equal(file, "rundll32");
  assert.deepEqual(argv, ["url.dll,FileProtocolHandler", approval]);
  assert.ok(argv[1].includes("&delivery_token=abc123"));
});

test("mac/linux unchanged", () => {
  assert.deepEqual(buildOpenCommand("darwin", approval), { file: "open", argv: [approval] });
  assert.deepEqual(buildOpenCommand("linux", approval), { file: "xdg-open", argv: [approval] });
});
