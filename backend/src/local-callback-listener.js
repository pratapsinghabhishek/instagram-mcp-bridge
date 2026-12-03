#!/usr/bin/env node
/**
 * local-callback-listener.js — REFERENCE implementation for the installer.
 *
 * This is what the one-click installer runs on the USER'S OWN PC while the
 * user connects Instagram in the browser. It is NOT part of the hosted
 * backend — it listens on 127.0.0.1 only and exits after one successful
 * delivery (or --stay to keep listening).
 *
 * Flow:
 *   1. Installer starts this listener. It prints the backend OAuth start
 *      URL:  <BACKEND>/oauth/instagram/start?return_to=http://127.0.0.1:8791/oauth-result&delivery_token=<random>
 *      The delivery token is generated HERE — the installer knows it, the
 *      backend only ever sees its hash, and the callback page must present
 *      it back. That is what stops a random website from POSTing a fake
 *      token into the user's .env (the listener only accepts POSTs that
 *      carry the token it generated).
 *   2. User approves on Meta. The backend callback page POSTs the result
 *      from the user's browser to http://127.0.0.1:8791/oauth-result.
 *   3. This listener verifies the delivery token, writes IG_USER_ID and
 *      IG_ACCESS_TOKEN into the bridge's .env (preserving every other
 *      line), then asks the backend for an upload ticket
 *      (POST /media/ticket { delivery_token }) and stores that as
 *      MEDIA_UPLOAD_TICKET too — so the bridge can use temp uploads
 *      without ever sending the IG token to the backend again.
 *   4. Prints success and exits. The token lives in .env on this PC only.
 *
 * Usage:
 *   node src/local-callback-listener.js --backend https://ig-bridge.onrender.com
 *   node src/local-callback-listener.js --backend http://localhost:3000 --env ../.env --stay
 *
 * The real installer will embed equivalent logic; this file exists so the
 * whole loop can be tested end-to-end locally today.
 */
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const BACKEND = (arg("--backend", "http://localhost:3000") || "http://localhost:3000").replace(/\/$/, "");
const PORT = Number(arg("--port", "8791"));
const ENV_PATH = arg("--env", join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env"));
const STAY = args.includes("--stay");

const deliveryToken = randomBytes(32).toString("base64url");

function upsertEnv(path, values) {
  let lines = [];
  if (existsSync(path)) lines = readFileSync(path, "utf8").split("\n");
  const out = [];
  const seen = new Set();
  for (const line of lines) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (m && m[1] in values) {
      out.push(`${m[1]}=${values[m[1]]}`);
      seen.add(m[1]);
    } else {
      out.push(line);
    }
  }
  for (const [k, v] of Object.entries(values)) if (!seen.has(k)) out.push(`${k}=${v}`);
  // Token lives in this file — create it private (0600) so other users on
  // a shared machine cannot read it. writeFileSync without mode would
  // leave a new file at 0644 (fixed in the 2026-12-03 security audit).
  // mode only applies on creation, so also tighten an existing file.
  writeFileSync(path, out.join("\n").replace(/\n{3,}/g, "\n\n"), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch {}
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  if (req.method === "GET" && url.pathname === "/status") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ status: "listening", backend: BACKEND }));
  }
  if (req.method === "POST" && url.pathname === "/oauth-result") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      try {
        const data = JSON.parse(body);
        if (data.deliveryToken !== deliveryToken) {
          res.writeHead(403, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "bad_delivery_token" }));
        }
        if (!data.igUserId || !data.accessToken) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "missing_token" }));
        }
        upsertEnv(ENV_PATH, { IG_USER_ID: String(data.igUserId), IG_ACCESS_TOKEN: String(data.accessToken) });
        console.log(`Saved IG_USER_ID + IG_ACCESS_TOKEN to ${ENV_PATH} (token never printed).`);
        // Trade the delivery token for an upload ticket (24h, 5 uploads).
        try {
          const r = await fetch(`${BACKEND}/media/ticket`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ delivery_token: deliveryToken }),
          });
          if (r.ok) {
            const t = await r.json();
            upsertEnv(ENV_PATH, { MEDIA_UPLOAD_TICKET: t.upload_ticket });
            console.log("Saved MEDIA_UPLOAD_TICKET (24h, 5 uploads) to .env.");
          } else {
            console.log("Could not get an upload ticket (non-fatal) — temp uploads will need a reconnect.");
          }
        } catch {
          console.log("Backend unreachable for upload ticket (non-fatal).");
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ig_user_id: String(data.igUserId) }));
        console.log("Instagram connected. You can close the browser tab.");
        if (!STAY) {
          server.close(() => process.exit(0));
        }
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json", message: err.message }));
      }
    });
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Local OAuth listener on http://127.0.0.1:${PORT} (loopback only)`);
  console.log("Open this URL to connect Instagram:");
  const start = new URL(`${BACKEND}/oauth/instagram/start`);
  start.searchParams.set("return_to", `http://127.0.0.1:${PORT}/oauth-result`);
  start.searchParams.set("delivery_token", deliveryToken);
  console.log(start.toString());
});
