#!/usr/bin/env node
/**
 * uninstall-server.ts — serves the local uninstall page on localhost only.
 *
 * Run:  node dist/uninstall-server.js
 *       (the installer / tray app opens http://127.0.0.1:8790/uninstall.html?token=<one-time token>)
 *
 * Endpoints (all on 127.0.0.1, never on a public port):
 *   GET  /uninstall.html?token=...   Step 1 page
 *   GET  /api/status?token=...       { ok, valid } — is this token still valid?
 *   POST /api/request  { reason }    create a one-time token, return the page URL
 *                                     (used by the tray app; the MCP tool does the
 *                                     same thing via createUninstallRequest)
 *   POST /api/uninstall { token, keep_settings, feedback_reason, feedback_text,
 *                         clicked_final_button: true }
 *                                     ONLY this call removes anything, and only
 *                                     with a valid, unused, unexpired token.
 *                                     The token is single-use and expires in
 *                                     15 minutes. The page sends
 *                                     clicked_final_button: true only when the
 *                                     human clicks the final Uninstall button.
 *                                     An AI must never call this endpoint
 *                                     itself — it must ask the user to open
 *                                     the page and click.
 *
 * After a successful uninstall the server responds with
 * "Thank you for using us", then exits, so the installer can
 * remove the remaining install folder.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import {
  UNINSTALL_PORT,
  THANK_YOU_MESSAGE,
  createUninstallRequest,
  isValidUninstallToken,
  consumeUninstallToken,
  performCleanUninstall,
  uninstallPagePath,
} from "./uninstall.js";
import { getSharedRelay } from "./relay.js";

const PORT = UNINSTALL_PORT;

function send(res: ServerResponse, code: number, obj: unknown, type = "application/json"): void {
  const body = typeof obj === "string" ? obj : JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": type });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 1024 * 1024) { // uninstall requests are one small JSON object
        req.destroy();
        reject(new Error("body_too_big"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function query(url: string | undefined): URLSearchParams {
  return new URL(url || "/", `http://127.0.0.1:${PORT}`).searchParams;
}

const server = createServer(async (req, res) => {
  try {
    const url = req.url || "/";
    if (req.method === "GET" && (url === "/" || url.startsWith("/uninstall.html"))) {
      const html = readFileSync(uninstallPagePath(), "utf-8");
      return send(res, 200, html, "text/html; charset=utf-8");
    }
    if (req.method === "GET" && url.startsWith("/api/status")) {
      const token = query(url).get("token") || "";
      return send(res, 200, { ok: true, valid: isValidUninstallToken(token) });
    }
    if (req.method === "POST" && url === "/api/request") {
      const body = await readBody(req);
      const created = createUninstallRequest(typeof body.reason === "string" ? body.reason : undefined);
      return send(res, 200, { ok: true, uninstall_url: created.url, expires_at: created.expiresAt, note: "Ask the user to open this link and click through Step 1 and Step 2. Nothing is uninstalled until they click the final Uninstall button." });
    }
    if (req.method === "POST" && url === "/api/uninstall") {
      const body = await readBody(req);
      const token = typeof body.token === "string" ? body.token : "";
      // Human gate: the page only sends this flag from the final button click.
      if (body.clicked_final_button !== true) {
        return send(res, 400, { ok: false, error: "Uninstall needs the final Uninstall button click in the browser. The AI must not call this endpoint on its own." });
      }
      if (!consumeUninstallToken(token)) {
        return send(res, 400, { ok: false, error: "This uninstall link has expired or was already used. Ask your AI to start uninstall again for a fresh link. Nothing was removed." });
      }
      // Best-effort server-side revocation of web-AI access first.
      let relayDisable: "disabled" | "failed" | "not_enabled" = "not_enabled";
      try {
        const relay = getSharedRelay();
        if (relay.status().enabled) {
          const d = await relay.disable();
          relayDisable = d.warning ? "failed" : "disabled";
        }
      } catch { relayDisable = "failed"; }
      const result = await performCleanUninstall({
        relayDisable,
        keepSettings: body.keep_settings === true || body.delete_token === false,
        feedbackReason: typeof body.feedback_reason === "string" ? body.feedback_reason : "",
        feedbackText: typeof body.feedback_text === "string" ? body.feedback_text : "",
      });
      send(res, 200, { ok: result.ok, message: THANK_YOU_MESSAGE, removed: result.removed, kept: result.kept, errors: result.errors, feedback_recorded: result.feedbackRecorded });
      // Let the response flush, then exit so the installer can remove the folder.
      setTimeout(() => process.exit(0), 500);
      return;
    }
    return send(res, 404, { ok: false, error: "Use GET /uninstall.html, GET /api/status, POST /api/request, or POST /api/uninstall." });
  } catch (e) {
    return send(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.error(`[uninstall-server] Listening on http://127.0.0.1:${PORT}/uninstall.html — localhost only. Open it with a one-time token from request_uninstall.`);
});
