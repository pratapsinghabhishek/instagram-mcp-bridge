import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.BRIDGE_HOME = mkdtempSync(join(tmpdir(), "ig-bridge-chatgpt-"));
process.env.BRIDGE_TOKEN_STORE = "off";
const { executeMcpRequest } = await import("../dist/relay.js");

test("ChatGPT-style initialize + tools/list carries titles, full annotations, oauth2 securitySchemes", async () => {
  const init = await executeMcpRequest(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ChatGPT", version: "1.0" } } }));
  assert.equal(init.status, 200);
  const r = await executeMcpRequest(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));
  assert.equal(r.status, 200);
  const tools = JSON.parse(r.body).result.tools;
  assert.equal(tools.length, 14);
  for (const t of tools) {
    assert.ok(t.title, t.name);
    assert.equal(typeof t.annotations.readOnlyHint, "boolean", t.name);
    assert.equal(typeof t.annotations.destructiveHint, "boolean", t.name);
    assert.equal(typeof t.annotations.idempotentHint, "boolean", t.name);
    assert.equal(t.annotations.openWorldHint, false, t.name);
    assert.deepEqual(t._meta.securitySchemes, [{ type: "oauth2", scopes: ["mcp"] }], t.name);
    assert.equal(t.inputSchema.type, "object", t.name);
  }
  const read = tools.find((t) => t.name === "list_accounts");
  assert.equal(read.annotations.readOnlyHint, true);
  assert.equal(read.annotations.destructiveHint, false);
});
