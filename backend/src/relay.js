/**
 * relay.js — web relay + OAuth 2.1 for web AI clients (Claude / ChatGPT /
 * Gemini connect to a per-user MCP URL on this backend).
 *
 * How it works: the bridge on the user's PC dials OUT and long-polls
 * POST /relay/poll. A web AI calls POST /u/<relay_id>/mcp with an OAuth
 * access token; the request is queued, handed to the bridge on its next
 * poll, executed locally (where the Instagram token lives — it NEVER
 * reaches this server), and the bridge returns the result via
 * POST /relay/respond. OAuth authorization is approved by the user in the
 * bridge app on their PC (approval item over the same poll channel), so
 * this backend needs no user accounts or passwords of its own.
 *
 * Delivery semantics differ by item kind: MCP items are delivered exactly
 * once (drained from the queue by whichever poller gets them — executing
 * one twice would repeat side effects), while an undecided, unexpired
 * approval item is re-surfaced on EVERY poll response until it is decided
 * or expires. The GUI and a headless `--relay` process may poll
 * simultaneously with the same credentials, and there is no per-poller
 * identity to deliver to, so single delivery could strand an approval in
 * the headless process where the user never sees it. The bridge de-dupes
 * approvals by id, so re-surfacing is harmless there.
 *
 * OAuth 2.1 surface (per relay, issuer = <base>/u/<relay_id>):
 *   - Protected Resource Metadata (RFC 9728), both at
 *     /u/<id>/.well-known/oauth-protected-resource and path-suffixed
 *     /.well-known/oauth-protected-resource/u/<id>/mcp
 *   - Authorization Server Metadata (RFC 8414), both at
 *     /u/<id>/.well-known/oauth-authorization-server and path-inserted
 *     /.well-known/oauth-authorization-server/u/<id>
 *   - Dynamic Client Registration (RFC 7591) + Client ID Metadata
 *     Documents (CIMD, https client_id URL, SSRF-guarded fetch)
 *   - Authorization code + PKCE S256 (required), RFC 9207 `iss` on the
 *     redirect, resource/audience = the exact per-user MCP URL
 *   - Opaque access tokens (24h) + rotating refresh tokens (90d, reuse
 *     revokes the family). Only SHA-256 hashes are stored (DB-backed, so
 *     restarts do not force reconnects).
 *
 * In-memory only (single Render instance): MCP request queues, pending
 * approvals, last-poll times, CIMD cache. A restart loses a pending MCP
 * request — the web AI client simply retries; approvals in flight expire
 * and the user retries the connect. Tokens/clients/relays survive.
 *
 * Known limits, stated plainly:
 *   - CIMD SSRF guard resolves DNS and blocks private/loopback/link-local
 *     answers, then fetches by hostname; a DNS-rebinding attacker could in
 *     theory answer differently on the second resolution (TOCTOU). Pinning
 *     the resolved IP would need a custom TLS dispatcher; the fetch is
 *     https-only, port 443 only, redirect-checked, 5s/64KB capped.
 *   - CIMD clients may use "none" (PKCE) or "private_key_jwt"
 *     (RFC 7523 client_assertion, RS256/ES256, keys from the metadata
 *     document's jwks_uri/inline jwks). ChatGPT's CIMD declares
 *     private_key_jwt as its singular preference while also listing
 *     "none" in token_endpoint_auth_methods_supported; we verify the
 *     assertion for real rather than relying on it falling back.
 */
import { createHash, createPublicKey, randomInt, verify as cryptoVerify, constants as cryptoConstants } from "node:crypto";
import { lookup as dnsLookupCb } from "node:dns";
import { promisify } from "node:util";
import {
  getRelay, createRelay as dbCreateRelay, touchRelayEnroll, deleteRelay,
  createRelayClient, getRelayClientByClientId, getRelayClientByRecordId, listRelayClients,
  countRelayClients, touchRelayClient, revokeRelayClient, pruneInactiveRelayClients,
  createRelayCode, getRelayCode, consumeRelayCode,
  createRelayToken, getRelayToken, revokeRelayToken, revokeRelayTokenFamily,
} from "./dbAdapter.js";
import { randomToken, hashToken, hashEquals, securityHeaders, scrubAccessTokens } from "./security.js";

export const RELAY_DEFAULTS = {
  pollTimeoutMs: 25_000, // long-poll hold
  // When a poll would return only re-surfaced approvals (no queued MCP
  // item), hold it this long before answering. The bridge re-polls
  // immediately after a successful response, so answering instantly for
  // the approval's whole TTL would hot-loop both bridge processes into
  // the poll rate limit; a short hold still surfaces the approval to a
  // newly started GUI within ~2s and caps re-surface polls at 0.5/s per
  // poller. New MCP items and new approvals wake the hold immediately.
  approvalPollHoldMs: 2_000,
  mcpTimeoutMs: 90_000, // wait for the bridge to answer an MCP request
  offlineMs: 60_000, // no poll in this long => bridge offline (fast 503)
  approvalTtlMs: 5 * 60_000,
  codeTtlMs: 5 * 60_000,
  accessTokenTtlMs: 24 * 60 * 60_000,
  refreshTokenTtlMs: 90 * 24 * 60 * 60_000,
  queueCap: 20, // queued + in-flight MCP requests per relay
  maxPendingMcpGlobal: 500, // across all relays (single instance memory)
  maxPollWaitersPerRelay: 8, // GUI + headless + reconnect overlap
  maxPollWaitersGlobal: 1000,
  maxPendingApprovalsPerRelay: 10, // approval-card spam / fatigue guard
  maxPendingApprovalsGlobal: 1000,
  maxClientsPerRelay: 100,
  cimdTimeoutMs: 5_000,
  cimdMaxBytes: 64 * 1024,
  cimdCacheMs: 60 * 60_000,
  cimdMaxConcurrent: 20, // outbound metadata fetches in flight
  jwksCacheMs: 60 * 60_000,
  assertionMaxLifetimeSec: 3600, // client_assertion exp-iat ceiling
  assertionClockSkewSec: 60,
};

const RELAY_ID_RE = /^[A-Za-z0-9_-]{12,128}$/;
const RELAY_SECRET_RE = /^[A-Za-z0-9_-]{24,256}$/;
const SCOPES_SUPPORTED = ["mcp", "offline_access"];
const DUMMY_HASH = hashToken("relay-dummy-secret-for-constant-time-compare");
const defaultDnsLookup = promisify(dnsLookupCb);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function cleanClientName(raw) {
  const name = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
  return name || "MCP Client";
}

/** Short human code shown in the browser and in the bridge app. */
function shortCode() {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L confusion
  let out = "";
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += "-";
    out += alphabet[randomInt(alphabet.length)];
  }
  return out;
}

/** Redirect URIs: https anywhere, http only on loopback. No fragment/userinfo. */
export function isValidRedirectUri(raw) {
  try {
    const u = new URL(raw);
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:") {
      const h = u.hostname.toLowerCase();
      return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

/** True for private / loopback / link-local / reserved IPs (v4 + v6).
 *  Anything unparseable counts as private (fail closed). Handles the
 *  embedding forms a URL/DNS answer can hide a v4 address in:
 *  v4-mapped (::ffff:7f00:1 as well as ::ffff:127.0.0.1), NAT64
 *  (64:ff9b::/96, 64:ff9b:1::/48), 6to4 (2002::/16); Teredo
 *  (2001::/32) is blocked wholesale. */
export function isPrivateIp(ip) {
  const s = String(ip ?? "").toLowerCase().trim().replace(/^\[|\]$/g, "");
  if (s.includes(":")) {
    // Expand to 8 hextets, decoding an embedded dotted-quad tail.
    let v6 = s;
    const v4tail = v6.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
    if (v4tail) {
      const o = v4tail[2].split(".").map(Number);
      if (o.some((n) => n > 255)) return true;
      v6 = `${v4tail[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
    }
    const halves = v6.split("::");
    if (halves.length > 2) return true;
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    if (halves.length === 1 && head.length !== 8) return true;
    if (head.length + tail.length > 8) return true;
    const groups = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
      .map((g) => parseInt(g || "0", 16));
    if (groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return true;
    const [a, b, c, d, e, f, g, h] = groups;
    const embeddedV4 = () => isPrivateIp(`${g >> 8}.${g & 255}.${h >> 8}.${h & 255}`);
    if (groups.every((x) => x === 0)) return true; // :: unspecified
    if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) return true; // ::1
    if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return embeddedV4(); // v4-mapped
    if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return embeddedV4(); // NAT64 well-known
    if (a === 0x64 && b === 0xff9b && c === 1) return true; // NAT64 local-use /48
    if (a === 0x2002) return isPrivateIp(`${b >> 8}.${b & 255}.${c >> 8}.${c & 255}`); // 6to4
    if (a === 0x2001 && b === 0) return true; // Teredo
    if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((a & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
    if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((a & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (a === 0x100 && b === 0 && c === 0 && d === 0) return true; // 100::/64 discard
    if (a === 0x2001 && b === 0xdb8) return true; // documentation
    if (a === 0x2001 && (b & 0xfff0) === 0x20) return true; // ORCHIDv2 2001:20::/28
    return false;
  }
  const parts = s.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88) return true; // 192.88.99.0/24 6to4 relay (deprecated)
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true; // benchmarking + TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function isIpLiteral(host) {
  return /^[0-9.]+$/.test(host) || host.includes(":");
}

function parseScope(raw) {
  if (raw == null || raw === "") return { scope: "mcp" };
  const parts = String(raw).split(/\s+/).filter(Boolean);
  if (parts.some((p) => !SCOPES_SUPPORTED.includes(p))) return { error: "invalid_scope" };
  const granted = ["mcp"];
  if (parts.includes("offline_access")) granted.push("offline_access");
  return { scope: granted.join(" ") };
}

function bearerToken(req) {
  const h = String(req.headers.authorization || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

// ---------------------------------------------------------------------------
// Relay factory
// ---------------------------------------------------------------------------

export function createRelayHandler({
  db,
  logger = () => {},
  fetchFn = fetch,
  dnsLookup = null,
  limiter = null,
  clientIp = () => "unknown",
  baseUrlFor = null,
  options = {},
} = {}) {
  const opt = { ...RELAY_DEFAULTS, ...options };
  const lookup = dnsLookup ?? ((host) => defaultDnsLookup(host, { all: true, verbatim: true }));

  // In-memory state (see header: single instance, restart-safe by design).
  const relayState = new Map(); // relayId -> { queue, waiters, lastPollAt, pending }
  const approvals = new Map(); // requestId -> approval
  const approvalsById = new Map(); // approval id (bridge side) -> approval
  const cimdCache = new Map(); // url -> { doc, expiresAt }
  const jwksCache = new Map(); // jwks_uri -> { keys, expiresAt }
  const assertionJtis = new Map(); // sha256(client_id + jti) -> exp epoch ms (replay cache)
  let pollWaiterCount = 0;
  let pendingMcpCount = 0;
  let cimdInFlight = 0;

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [requestId, a] of approvals) {
      if (a.expiresAt <= now && a.status !== "pending") {
        approvals.delete(requestId);
        approvalsById.delete(a.id);
      } else if (a.status === "pending" && a.expiresAt <= now) {
        a.status = "expired";
        a.redirectTo = errorRedirect(a, "access_denied", "The approval request expired.");
      }
    }
    for (const [url, entry] of cimdCache) if (entry.expiresAt <= now) cimdCache.delete(url);
    for (const [url, entry] of jwksCache) if (entry.expiresAt <= now) jwksCache.delete(url);
    for (const [key, exp] of assertionJtis) if (exp <= now) assertionJtis.delete(key);
    // Drop idle per-relay state so enrolled-but-gone relays cannot grow
    // the map forever on a single long-lived instance.
    for (const [relayId, state] of relayState) {
      if (state.waiters.length === 0 && state.pending.size === 0 &&
          state.queue.length === 0 && now - state.lastPollAt > 60 * 60_000) {
        relayState.delete(relayId);
      }
    }
  }, 60_000);
  cleanupTimer.unref?.();

  function stateFor(relayId) {
    let s = relayState.get(relayId);
    if (!s) {
      s = { queue: [], waiters: [], lastPollAt: 0, pending: new Map() };
      relayState.set(relayId, s);
    }
    return s;
  }

  function baseFor(req) {
    if (baseUrlFor) {
      const b = baseUrlFor(req);
      if (b) return String(b).replace(/\/$/, "");
    }
    // Host is client-supplied; only a plain hostname[:port] may enter
    // issuer/resource URLs (anything else falls back to localhost and
    // simply will not match a real client's resource). Production sets
    // PUBLIC_BASE_URL, which wins above and skips this entirely.
    const rawHost = String(req.headers.host || "localhost");
    const host = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:\d{1,5})?$/.test(rawHost) ? rawHost : "localhost";
    const isLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
    return `${isLoopback ? "http" : "https"}://${host}`;
  }
  const issuerFor = (req, relayId) => `${baseFor(req)}/u/${relayId}`;
  const resourceFor = (req, relayId) => `${issuerFor(req, relayId)}/mcp`;

  // --- response helpers -----------------------------------------------------
  function sendJson(res, status, obj, extraHeaders = {}) {
    if (res.writableEnded) return;
    res.writeHead(status, { ...securityHeaders(), "Content-Type": "application/json", ...extraHeaders });
    res.end(JSON.stringify(obj));
  }
  function sendHtml(res, status, html) {
    if (res.writableEnded) return;
    res.writeHead(status, { ...securityHeaders(), "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  }
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    "Access-Control-Max-Age": "86400",
  };

  function rateOk(req, res, rule, capacity, refill, extraKey = "") {
    if (!limiter) return true;
    const key = `relay:${rule}:${clientIp(req)}:${extraKey}`;
    if (!limiter.allow(key, capacity, refill)) {
      sendJson(res, 429, { error: "rate_limited", message: "Too many requests — wait a bit and try again." }, { "Retry-After": "60" });
      return false;
    }
    return true;
  }

  /**
   * Per-IP bucket checked BEFORE bridge authentication (and before the
   * body is read) on every /relay/* endpoint. The per-relay buckets
   * below only run after auth, so without this an unauthenticated
   * flood could force a DB lookup — or an 8MB respond-body read — per
   * request at line rate. Generous enough for GUI + headless polling,
   * responds and client-list refreshes from one IP.
   */
  const bridgeRateOk = (req, res) => rateOk(req, res, "bridge", 300, 10);

  /** Read a raw body with a hard cap. Rejects { code: "body_too_big" }. */
  function readRaw(req, maxBytes) {
    return new Promise((resolvePromise, rejectPromise) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      req.on("data", (c) => {
        if (settled) return;
        size += c.length;
        if (size > maxBytes) {
          settled = true;
          req.pause();
          const err = new Error("body_too_big");
          err.code = "body_too_big";
          rejectPromise(err);
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (!settled) { settled = true; resolvePromise(Buffer.concat(chunks)); }
      });
      req.on("error", (err) => {
        if (!settled) { settled = true; rejectPromise(err); }
      });
    });
  }

  /** JSON body or null (after sending 400/413). Empty body reads as {}. */
  async function readJson(req, res, maxBytes = 64 * 1024) {
    let raw;
    try {
      raw = await readRaw(req, maxBytes);
    } catch (err) {
      if (err.code === "body_too_big") {
        sendJson(res, 413, { error: "body_too_big", message: "Request body is too large." });
        res.on("finish", () => req.destroy());
      } else {
        sendJson(res, 400, { error: "invalid_json", message: "Could not read the request body." });
      }
      return null;
    }
    if (raw.length === 0) return {};
    try {
      const value = JSON.parse(raw.toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
      return value;
    } catch {
      sendJson(res, 400, { error: "invalid_json", message: "Send a JSON object body." });
      return null;
    }
  }

  // --- queue / poll plumbing -------------------------------------------------
  // The queue holds MCP items only, and draining is single-delivery: the
  // first poller to drain an item is the only one that ever sees it.
  // Approvals never enter the queue; they are synthesized from the
  // approvals map on every poll response (see header).
  function drainQueue(state) {
    const now = Date.now();
    const items = [];
    state.queue = state.queue.filter((entry) => {
      if (entry.expiresAt <= now) return false; // stale: drop silently
      items.push(entry.payload);
      return false;
    });
    return items;
  }

  function enqueue(relayId, payload, expiresAt) {
    const state = stateFor(relayId);
    state.queue.push({ payload, expiresAt });
    // Wake exactly one waiter: an MCP item must be executed once, even
    // when the GUI and headless processes are both polling.
    const waiter = state.waiters.shift();
    if (waiter) waiter.resolve(drainQueue(state));
  }

  /** Approval items to attach to a poll response for this relay, right now. */
  function pendingApprovalItems(relayId) {
    const now = Date.now();
    const items = [];
    for (const a of approvalsById.values()) {
      if (a.relayId !== relayId || a.status !== "pending" || a.expiresAt <= now) continue;
      items.push({
        kind: "approval",
        id: a.id,
        client_name: a.clientName,
        scope: a.scope,
        code: a.code,
        expires_at: new Date(a.expiresAt).toISOString(),
      });
    }
    return items;
  }

  /**
   * A new approval was created: wake every held poll so all pollers (GUI
   * and headless alike) surface it at once, instead of whichever single
   * waiter an enqueue would have picked. Queued MCP items, if any somehow
   * coexist with waiters, still go to exactly one of them.
   */
  function wakeAllWaiters(relayId) {
    const state = relayState.get(relayId);
    if (!state || state.waiters.length === 0) return;
    const waiters = state.waiters.splice(0);
    waiters.forEach((waiter, i) => waiter.resolve(i === 0 ? drainQueue(state) : []));
  }

  function removeQueued(relayId, predicate) {
    const state = relayState.get(relayId);
    if (state) state.queue = state.queue.filter((e) => !predicate(e.payload));
  }

  // --- bridge authentication --------------------------------------------------
  async function authenticateBridge(req, res, body) {
    const relayId = typeof body?.relay_id === "string" ? body.relay_id : "";
    const secret = bearerToken(req);
    if (!RELAY_ID_RE.test(relayId) || !secret) {
      sendJson(res, 401, { ok: false, error: "unauthorized", message: "Bridge authentication failed." });
      return null;
    }
    const row = await getRelay(db, relayId);
    // Constant-time compare; dummy hash for unknown relays so the timing
    // shape does not reveal whether the relay exists.
    const ok = hashEquals(hashToken(secret), row?.secret_hash ?? DUMMY_HASH) && Boolean(row);
    if (!ok) {
      sendJson(res, 401, { ok: false, error: "unauthorized", message: "Bridge authentication failed." });
      return null;
    }
    return relayId;
  }

  // --- bridge endpoints -------------------------------------------------------
  async function handleEnroll(req, res) {
    if (!rateOk(req, res, "enroll", 60, 60 / 3600)) return;
    const body = await readJson(req, res);
    if (!body) return;
    const relayId = typeof body.relay_id === "string" ? body.relay_id : "";
    const secret = typeof body.relay_secret === "string" ? body.relay_secret : "";
    if (!RELAY_ID_RE.test(relayId) || !RELAY_SECRET_RE.test(secret)) {
      return sendJson(res, 400, {
        ok: false, error: "invalid_relay_credentials",
        message: "relay_id and relay_secret must be base64url random values generated by the bridge.",
      });
    }
    const secretHash = hashToken(secret);
    const created = await dbCreateRelay(db, { relayId, secretHash });
    if (!created) {
      const row = await getRelay(db, relayId);
      if (!row || !hashEquals(secretHash, row.secret_hash)) {
        return sendJson(res, 401, { ok: false, error: "unauthorized", message: "This relay id is already enrolled with a different secret." });
      }
      await touchRelayEnroll(db, relayId); // idempotent re-enroll
    }
    logger("INFO", "relay enrolled", { relay: relayId.slice(0, 6), created });
    return sendJson(res, 200, { ok: true, mcp_url: resourceFor(req, relayId) });
  }

  async function handlePoll(req, res) {
    if (!bridgeRateOk(req, res)) return;
    const body = await readJson(req, res);
    if (!body) return;
    const relayId = await authenticateBridge(req, res, body);
    if (!relayId) return;
    if (!rateOk(req, res, "poll", 240, 5, relayId)) return;
    const state = stateFor(relayId);
    state.lastPollAt = Date.now();
    const items = drainQueue(state);
    if (items.length > 0) {
      return sendJson(res, 200, { items: [...items, ...pendingApprovalItems(relayId)] });
    }
    // Long-poll: hold until an MCP item is enqueued, a new approval wakes
    // every waiter, or the hold passes. With an approval already pending
    // the hold is short (approvalPollHoldMs) so re-surfacing it on every
    // response cannot hot-loop the bridge; the approval is still attached
    // to this response when the hold ends.
    // Bound held long-polls per relay and globally: each waiter is a
    // socket + timer on a single small instance, and enroll is free,
    // so an uncapped poll could exhaust connections. A 429 makes the
    // bridge back off instead of hot-looping.
    if (state.waiters.length >= opt.maxPollWaitersPerRelay || pollWaiterCount >= opt.maxPollWaitersGlobal) {
      return sendJson(res, 429, { ok: false, error: "too_many_pollers", message: "Too many bridge polls are already waiting. Try again in a moment." }, { "Retry-After": "5" });
    }
    const holdMs = pendingApprovalItems(relayId).length > 0
      ? Math.min(opt.pollTimeoutMs, opt.approvalPollHoldMs)
      : opt.pollTimeoutMs;
    const result = await new Promise((resolvePromise) => {
      let settled = false;
      const waiter = { resolve: null };
      const timer = setTimeout(() => {
        state.waiters = state.waiters.filter((w) => w !== waiter);
        done([]);
      }, holdMs);
      timer.unref?.();
      const done = (value) => {
        if (settled) return;
        settled = true;
        pollWaiterCount--;
        clearTimeout(timer);
        resolvePromise(value);
      };
      waiter.resolve = done;
      pollWaiterCount++;
      state.waiters.push(waiter);
      res.on("close", () => {
        state.waiters = state.waiters.filter((w) => w !== waiter);
        done([]);
      });
    });
    state.lastPollAt = Date.now();
    // Approvals are computed at send time, not arrival time: one decided
    // or expired during the hold is not re-surfaced, and one created
    // during the hold (which also wakes this waiter) is included.
    return sendJson(res, 200, { items: [...result, ...pendingApprovalItems(relayId)] });
  }

  async function handleRespond(req, res) {
    if (!bridgeRateOk(req, res)) return;
    // Authenticated bridge channel carrying MCP responses: cap is larger
    // than the generic 64KB (tool results can be big) but still bounded.
    const body = await readJson(req, res, 8 * 1024 * 1024);
    if (!body) return;
    const relayId = await authenticateBridge(req, res, body);
    if (!relayId) return;
    if (!rateOk(req, res, "respond", 300, 10, relayId)) return;
    const state = relayState.get(relayId);
    const pending = state?.pending.get(String(body.id ?? ""));
    if (!pending) {
      return sendJson(res, 404, { ok: false, error: "unknown_request", message: "No pending MCP request with that id (it may have timed out)." });
    }
    state.pending.delete(String(body.id));
    pendingMcpCount--;
    pending.resolve({
      status: Number.isInteger(body.status) ? body.status : 200,
      headers: body.headers && typeof body.headers === "object" ? body.headers : {},
      body: typeof body.body === "string" ? body.body : "",
    });
    return sendJson(res, 200, { ok: true });
  }

  function errorRedirect(approval, error, description) {
    const u = new URL(approval.redirectUri);
    u.searchParams.set("error", error);
    if (description) u.searchParams.set("error_description", description);
    if (approval.state != null) u.searchParams.set("state", approval.state);
    u.searchParams.set("iss", approval.issuer); // RFC 9207
    return u.toString();
  }

  async function handleApprovalDecision(req, res) {
    if (!bridgeRateOk(req, res)) return;
    const body = await readJson(req, res);
    if (!body) return;
    const relayId = await authenticateBridge(req, res, body);
    if (!relayId) return;
    if (!rateOk(req, res, "approval", 60, 60 / 3600, relayId)) return;
    const approval = approvalsById.get(String(body.id ?? ""));
    if (!approval || approval.relayId !== relayId) {
      return sendJson(res, 404, { ok: false, error: "unknown_approval", message: "No pending approval with that id." });
    }
    if (approval.status !== "pending" || approval.expiresAt <= Date.now()) {
      if (approval.status === "pending") {
        approval.status = "expired";
        approval.redirectTo = errorRedirect(approval, "access_denied", "The approval request expired.");
      }
      return sendJson(res, 409, { ok: false, error: "approval_not_pending", message: "This approval was already decided or has expired." });
    }
    if (body.decision === "deny") {
      approval.status = "denied";
      approval.redirectTo = errorRedirect(approval, "access_denied", "The user denied this connection in the Instagram Bridge app.");
      logger("INFO", "relay approval denied", { relay: relayId.slice(0, 6), client: approval.clientName });
      return sendJson(res, 200, { ok: true });
    }
    if (body.decision !== "approve") {
      return sendJson(res, 400, { ok: false, error: "invalid_decision", message: "decision must be \"approve\" or \"deny\"." });
    }
    const code = randomToken(32);
    await createRelayCode(db, {
      codeHash: hashToken(code),
      relayId,
      clientRecordId: approval.clientRecordId,
      clientId: approval.clientId,
      clientName: approval.clientName,
      redirectUri: approval.redirectUri,
      codeChallenge: approval.codeChallenge,
      scope: approval.scope,
      resource: approval.resource,
      expiresAt: Date.now() + opt.codeTtlMs,
    });
    const u = new URL(approval.redirectUri);
    u.searchParams.set("code", code);
    if (approval.state != null) u.searchParams.set("state", approval.state);
    u.searchParams.set("iss", approval.issuer); // RFC 9207
    approval.status = "approved";
    approval.redirectTo = u.toString();
    logger("INFO", "relay approval approved", { relay: relayId.slice(0, 6), client: approval.clientName });
    return sendJson(res, 200, { ok: true });
  }

  async function handleClients(req, res) {
    if (!bridgeRateOk(req, res)) return;
    const body = await readJson(req, res);
    if (!body) return;
    const relayId = await authenticateBridge(req, res, body);
    if (!relayId) return;
    if (!rateOk(req, res, "clients", 120, 120 / 3600, relayId)) return;
    const rows = await listRelayClients(db, relayId);
    return sendJson(res, 200, {
      clients: rows.map((r) => ({
        id: r.id,
        client_name: r.client_name,
        scope: r.scope,
        created_at: new Date(r.created_at).toISOString(),
        last_used_at: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
      })),
    });
  }

  async function handleClientRevoke(req, res) {
    if (!bridgeRateOk(req, res)) return;
    const body = await readJson(req, res);
    if (!body) return;
    const relayId = await authenticateBridge(req, res, body);
    if (!relayId) return;
    if (!rateOk(req, res, "clients-revoke", 60, 60 / 3600, relayId)) return;
    const recordId = typeof body.client_record_id === "string" ? body.client_record_id : "";
    // Tokens/codes die now; the registration stays so reconnecting the
    // same web AI re-runs approval instead of "Unknown client".
    const revoked = recordId ? await revokeRelayClient(db, relayId, recordId) : false;
    if (!revoked) {
      return sendJson(res, 404, { ok: false, error: "unknown_client", message: "No connected client with that id." });
    }
    // Any approval still waiting for this client is denied immediately.
    for (const a of approvals.values()) {
      if (a.relayId === relayId && a.clientRecordId === recordId && a.status === "pending") {
        a.status = "denied";
        a.redirectTo = errorRedirect(a, "access_denied", "This client was revoked in the Instagram Bridge app.");
      }
    }
    logger("INFO", "relay client revoked", { relay: relayId.slice(0, 6) });
    return sendJson(res, 200, { ok: true });
  }

  async function handleDisable(req, res) {
    if (!bridgeRateOk(req, res)) return;
    const body = await readJson(req, res);
    if (!body) return;
    const relayId = await authenticateBridge(req, res, body);
    if (!relayId) return;
    if (!rateOk(req, res, "disable", 30, 30 / 3600, relayId)) return;
    await deleteRelay(db, relayId);
    const state = relayState.get(relayId);
    if (state) {
      for (const pending of state.pending.values()) pending.resolve({ offline: true });
      pendingMcpCount -= state.pending.size;
      state.pending.clear();
      for (const waiter of state.waiters.splice(0)) waiter.resolve([]);
      relayState.delete(relayId);
    }
    for (const [requestId, a] of approvals) {
      if (a.relayId === relayId) {
        if (a.status === "pending") {
          a.status = "denied";
          a.redirectTo = errorRedirect(a, "access_denied", "Web access was disabled in the Instagram Bridge app.");
        }
        approvalsById.delete(a.id);
        // Keep the status record until expiry so the browser page can
        // show the denial instead of hanging.
        void requestId;
      }
    }
    logger("INFO", "relay disabled", { relay: relayId.slice(0, 6) });
    return sendJson(res, 200, { ok: true });
  }

  // --- CIMD (Client ID Metadata Documents) ------------------------------------
  async function assertPublicHttpsUrl(raw) {
    let u;
    try { u = new URL(raw); } catch { throw new Error("invalid_client_id_url"); }
    if (u.protocol !== "https:" || u.username || u.password || u.hash) throw new Error("invalid_client_id_url");
    if (u.port && u.port !== "443") throw new Error("invalid_client_id_url");
    const host = u.hostname.toLowerCase().replace(/\.$/, ""); // trailing-dot form
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
      throw new Error("blocked_host");
    }
    if (isIpLiteral(host)) {
      if (isPrivateIp(host.replace(/^\[|\]$/g, ""))) throw new Error("blocked_host");
    } else {
      const answers = await lookup(host);
      const list = Array.isArray(answers) ? answers : [answers];
      if (list.length === 0) throw new Error("dns_failed");
      for (const a of list) {
        const addr = typeof a === "string" ? a : a.address;
        if (!addr || isPrivateIp(addr)) throw new Error("blocked_host");
      }
    }
    return u;
  }

  async function fetchCimdDocument(clientIdUrl) {
    const cached = cimdCache.get(clientIdUrl);
    if (cached && cached.expiresAt > Date.now()) return cached.doc;
    if (cimdInFlight >= opt.cimdMaxConcurrent) throw new Error("cimd_busy");
    cimdInFlight++;
    try {
      return await fetchCimdDocumentUncached(clientIdUrl);
    } finally {
      cimdInFlight--;
    }
  }

  /** SSRF-guarded GET of a public https JSON document (CIMD / JWKS). */
  async function fetchPublicJson(startUrl) {
    let current = await assertPublicHttpsUrl(startUrl);
    let doc = null;
    for (let hop = 0; hop <= 3; hop++) {
      const controller = new AbortController();
      // One deadline covering headers AND body read.
      const timer = setTimeout(() => controller.abort(), opt.cimdTimeoutMs);
      timer.unref?.();
      const resp = await fetchFn(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const location = resp.headers?.get?.("location");
        if (!location || hop === 3) throw new Error("fetch_redirect");
        // Every redirect target is re-validated (https, port, DNS) —
        // a public URL must not bounce us onto a private address.
        clearTimeout(timer);
        current = await assertPublicHttpsUrl(new URL(location, current).toString());
        continue;
      }
      if (resp.status !== 200) throw new Error("fetch_failed");
      let text;
      if (resp.body && typeof resp.body.getReader === "function") {
        const reader = resp.body.getReader();
        const chunks = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > opt.cimdMaxBytes) { await reader.cancel().catch(() => {}); throw new Error("fetch_too_big"); }
          chunks.push(Buffer.from(value));
        }
        text = Buffer.concat(chunks).toString("utf8");
      } else {
        text = await resp.text();
        if (Buffer.byteLength(text, "utf8") > opt.cimdMaxBytes) throw new Error("fetch_too_big");
      }
      clearTimeout(timer);
      try { doc = JSON.parse(text); } catch { throw new Error("fetch_invalid_json"); }
      break;
    }
    if (!doc || typeof doc !== "object") throw new Error("fetch_invalid");
    return doc;
  }

  async function fetchCimdDocumentUncached(clientIdUrl) {
    const doc = await fetchPublicJson(clientIdUrl);
    // The document must claim exactly the URL it was fetched from.
    if (doc.client_id !== clientIdUrl) throw new Error("cimd_client_id_mismatch");
    if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0 || doc.redirect_uris.length > 20 ||
        doc.redirect_uris.some((r) => typeof r !== "string" || r.length > 2048 || !isValidRedirectUri(r))) {
      throw new Error("cimd_invalid_redirect_uris");
    }
    if (doc.grant_types != null &&
        (!Array.isArray(doc.grant_types) || !doc.grant_types.includes("authorization_code"))) {
      throw new Error("cimd_unsupported_grant");
    }
    if (doc.response_types != null &&
        (!Array.isArray(doc.response_types) || !doc.response_types.includes("code"))) {
      throw new Error("cimd_unsupported_response_type");
    }
    // Token-endpoint auth: ChatGPT's CIMD declares the legacy singular
    // token_endpoint_auth_method="private_key_jwt" AND the plural
    // token_endpoint_auth_methods_supported=["none","private_key_jwt"]
    // (SEP-3149 transition); it picks from the intersection with our AS
    // metadata, preferring the singular when supported. We support both,
    // so prefer private_key_jwt when the client publishes keys for it,
    // else "none" when listed. client_secret_* via CIMD is never
    // supported (no shared secret can exist for a metadata client).
    const declaredMethods = Array.isArray(doc.token_endpoint_auth_methods_supported)
      ? doc.token_endpoint_auth_methods_supported.filter((m) => typeof m === "string")
      : [typeof doc.token_endpoint_auth_method === "string" ? doc.token_endpoint_auth_method : "none"];
    const signingAlg = typeof doc.token_endpoint_auth_signing_alg === "string"
      ? doc.token_endpoint_auth_signing_alg : null;
    let jwksUri = null;
    if (typeof doc.jwks_uri === "string" && doc.jwks_uri.length <= 2048) {
      try {
        const u = new URL(doc.jwks_uri);
        if (u.protocol === "https:" && !u.username && !u.password && !u.hash &&
            (!u.port || u.port === "443")) jwksUri = doc.jwks_uri;
      } catch { /* invalid jwks_uri: treated as absent */ }
    }
    const inlineJwks = doc.jwks && typeof doc.jwks === "object" && Array.isArray(doc.jwks.keys)
      ? doc.jwks.keys.slice(0, 20) : null;
    let authMethod = null;
    if (declaredMethods.includes("private_key_jwt") && (jwksUri || (inlineJwks && inlineJwks.length > 0)) &&
        (!signingAlg || ["RS256", "ES256"].includes(signingAlg))) {
      authMethod = "private_key_jwt";
    } else if (declaredMethods.includes("none")) {
      authMethod = "none";
    }
    if (!authMethod) throw new Error("cimd_unsupported_auth_method");
    const parsed = {
      clientId: clientIdUrl,
      clientName: cleanClientName(doc.client_name),
      redirectUris: doc.redirect_uris,
      grantTypes: Array.isArray(doc.grant_types) ? doc.grant_types.filter((g) => ["authorization_code", "refresh_token"].includes(g)) : ["authorization_code", "refresh_token"],
      applicationType: doc.application_type === "native" ? "native" : "web",
      authMethod,
      jwksUri: authMethod === "private_key_jwt" ? jwksUri : null,
      jwks: authMethod === "private_key_jwt" ? inlineJwks : null,
      signingAlg,
    };
    if (cimdCache.size >= 200) cimdCache.clear();
    cimdCache.set(clientIdUrl, { doc: parsed, expiresAt: Date.now() + opt.cimdCacheMs });
    return parsed;
  }

  /**
   * Resolve an OAuth client for a relay: DCR record, or CIMD document when
   * client_id is an https URL. Returns { record|null, clientId, clientName,
   * redirectUris, authMethod } or throws { oauthError }.
   */
  async function resolveClient(relayId, clientId) {
    if (typeof clientId !== "string" || !clientId || clientId.length > 2048) {
      throw { oauthError: "invalid_client", description: "client_id is required." };
    }
    if (clientId.startsWith("https://")) {
      let doc;
      try {
        doc = await fetchCimdDocument(clientId);
      } catch (err) {
        if (err?.message === "cimd_unsupported_auth_method") {
          throw { oauthError: "invalid_client", description: "This client's metadata requires a token endpoint auth method that is not supported here (metadata-document clients may use \"none\" or \"private_key_jwt\" with RS256/ES256 keys)." };
        }
        throw { oauthError: "invalid_client", description: "Could not fetch a valid client metadata document for this client_id." };
      }
      const record = await getRelayClientByClientId(db, relayId, clientId);
      return { record, clientId, clientName: doc.clientName, redirectUris: doc.redirectUris, grantTypes: doc.grantTypes, applicationType: doc.applicationType, authMethod: doc.authMethod, jwksUri: doc.jwksUri, jwks: doc.jwks, signingAlg: doc.signingAlg };
    }
    const record = await getRelayClientByClientId(db, relayId, clientId);
    if (!record) throw { oauthError: "invalid_client", description: "Unknown client. Register first, or use a client metadata URL." };
    let redirectUris = [];
    try { redirectUris = JSON.parse(record.redirect_uris); } catch { redirectUris = []; }
    let grantTypes = ["authorization_code", "refresh_token"];
    try { grantTypes = JSON.parse(record.grant_types); } catch { /* keep default */ }
    return {
      record,
      clientId,
      clientName: record.client_name,
      redirectUris,
      grantTypes: Array.isArray(grantTypes) ? grantTypes : ["authorization_code"],
      authMethod: record.token_endpoint_auth_method || "none",
    };
  }

  // --- discovery metadata ------------------------------------------------------
  function protectedResourceMetadata(req, relayId) {
    return {
      resource: resourceFor(req, relayId),
      authorization_servers: [issuerFor(req, relayId)],
      scopes_supported: [...SCOPES_SUPPORTED],
      bearer_methods_supported: ["header"],
    };
  }

  function authorizationServerMetadata(req, relayId) {
    const issuer = issuerFor(req, relayId);
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "private_key_jwt"],
      token_endpoint_auth_signing_alg_values_supported: ["RS256", "ES256"],
      scopes_supported: [...SCOPES_SUPPORTED],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true, // RFC 9207
    };
  }

  // --- dynamic client registration ---------------------------------------------
  async function handleRegister(req, res, relayId) {
    if (!rateOk(req, res, "register", 20, 20 / 3600, relayId)) return;
    const body = await readJson(req, res);
    if (!body) return;
    const bad = (description) => sendJson(res, 400, { error: "invalid_client_metadata", error_description: description }, corsHeaders);
    if (!(await getRelay(db, relayId))) {
      return sendJson(res, 401, { error: "invalid_client", error_description: "Unknown relay." }, corsHeaders);
    }
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10 ||
        redirectUris.some((r) => typeof r !== "string" || r.length > 2048 || !isValidRedirectUri(r))) {
      return bad("redirect_uris must be a non-empty array of https URLs (http only for localhost).");
    }
    let grantTypes = ["authorization_code", "refresh_token"];
    if (body.grant_types != null) {
      if (!Array.isArray(body.grant_types) || body.grant_types.length === 0 ||
          body.grant_types.some((g) => !["authorization_code", "refresh_token"].includes(g)) ||
          !body.grant_types.includes("authorization_code")) {
        return bad("grant_types must include authorization_code and may include refresh_token.");
      }
      grantTypes = [...new Set(body.grant_types)];
    }
    if (body.response_types != null &&
        (!Array.isArray(body.response_types) || body.response_types.some((r) => r !== "code"))) {
      return bad("Only the code response type is supported.");
    }
    const requestedAuthMethod = body.token_endpoint_auth_method ?? "none";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(requestedAuthMethod)) {
      // private_key_jwt is advertised for CIMD clients (keys come from
      // their metadata document); DCR has nowhere to store a jwks_uri.
      return bad("token_endpoint_auth_method must be \"none\" or \"client_secret_post\" for dynamic registration (private_key_jwt is available to client-metadata-document clients).");
    }
    // client_secret_basic is accepted for interop (the secret may be
    // presented via Basic or form body at the token endpoint); it is
    // stored as a confidential client either way.
    const authMethod = requestedAuthMethod === "none" ? "none" : "client_secret_post";
    let applicationType = null;
    if (body.application_type != null) {
      if (!["web", "native"].includes(body.application_type)) return bad("application_type must be \"web\" or \"native\".");
      applicationType = body.application_type;
    }
    const { scope, error: scopeError } = parseScope(body.scope);
    if (scopeError) return bad("Unsupported scope.");
    const clientCount = await countRelayClients(db, relayId);
    if (clientCount >= opt.maxClientsPerRelay) {
      // Revoked/never-approved registrations are kept for reconnect, so
      // make room by pruning only the oldest inactive ones needed;
      // only a cap full of genuinely connected clients is a hard stop.
      await pruneInactiveRelayClients(db, relayId, clientCount - opt.maxClientsPerRelay + 1);
      if ((await countRelayClients(db, relayId)) >= opt.maxClientsPerRelay) {
        return bad("Too many connected clients for this relay. Revoke one in the Instagram Bridge app first.");
      }
    }
    const clientId = randomToken(24);
    const clientSecret = authMethod === "client_secret_post" ? randomToken(32) : null;
    const clientName = cleanClientName(body.client_name);
    const record = await createRelayClient(db, {
      id: randomToken(24),
      relayId,
      clientId,
      clientName,
      clientSecretHash: clientSecret ? hashToken(clientSecret) : null,
      tokenEndpointAuthMethod: authMethod,
      redirectUris, // stored exactly, matched exactly (incl. provider URLs)
      grantTypes,
      applicationType,
      scope,
    });
    logger("INFO", "relay client registered", { relay: relayId.slice(0, 6), client: clientName });
    const out = {
      client_id: clientId,
      client_id_issued_at: Math.floor(record.created_at / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ["code"],
      token_endpoint_auth_method: requestedAuthMethod,
      scope,
    };
    if (applicationType) out.application_type = applicationType;
    if (clientSecret) out.client_secret = clientSecret;
    return sendJson(res, 201, out, corsHeaders);
  }

  // --- authorize (browser waiting page + approval in the bridge app) -----------
  function authorizeErrorPage(res, status, title, message) {
    return sendHtml(res, status, `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Instagram Bridge</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1115;color:#e8eaed;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;box-sizing:border-box}
.card{max-width:440px;width:100%;background:#171a21;border:1px solid #262b36;border-radius:16px;padding:32px}
h1{font-size:20px;margin:0 0 12px}p{color:#b7bdc9;line-height:1.55;margin:0}</style></head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body></html>`);
  }

  async function handleAuthorize(req, res, relayId, url) {
    if (!rateOk(req, res, "authorize", 30, 30 / 3600, relayId)) return;
    const q = url.searchParams;
    const invalid = (message) => authorizeErrorPage(res, 400, "This connection request is not valid", message);
    if (!(await getRelay(db, relayId))) {
      return invalid("This connection link is not valid. Check the MCP URL in your AI app and try again.");
    }
    if (q.get("response_type") !== "code") return invalid("Only response_type=code is supported.");
    const redirectUri = q.get("redirect_uri") || "";
    const codeChallenge = q.get("code_challenge") || "";
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || q.get("code_challenge_method") !== "S256") {
      return invalid("PKCE with the S256 method is required.");
    }
    const { scope, error: scopeError } = parseScope(q.get("scope"));
    if (scopeError) return invalid("The requested scope is not supported.");
    // State is opaque and echoed back verbatim; some clients (Gemini web,
    // live 2026-12-16) send states well over 512 chars, so cap generously
    // while still bounding memory/redirect-URL size.
    if ((q.get("state") || "").length > 4096) return invalid("The state value is too long.");
    const resource = resourceFor(req, relayId);
    const requestedResource = q.get("resource");
    if (requestedResource && requestedResource !== resource) {
      return invalid("The requested resource does not match this MCP server.");
    }
    let client;
    try {
      client = await resolveClient(relayId, q.get("client_id") || "");
    } catch (err) {
      return invalid(err.description || "Unknown client.");
    }
    if (!client.redirectUris.includes(redirectUri)) {
      return invalid("The redirect_uri does not match the one registered for this client.");
    }
    // Bound pending approvals: authorize is unauthenticated (anyone who
    // knows the Server URL + a registered client_id can start one), so
    // without a cap it is an approval-card spam / memory-fill vector.
    // The matching-code check still decides what the user approves.
    let pendingForRelay = 0;
    let pendingGlobal = 0;
    for (const a of approvalsById.values()) {
      if (a.status !== "pending" || a.expiresAt <= Date.now()) continue;
      pendingGlobal++;
      if (a.relayId === relayId) pendingForRelay++;
    }
    if (pendingForRelay >= opt.maxPendingApprovalsPerRelay || pendingGlobal >= opt.maxPendingApprovalsGlobal) {
      return authorizeErrorPage(res, 429, "Too many connection requests are waiting",
        "Several connection requests for this bridge are already waiting for approval. Approve or deny them in the Instagram Bridge app, or wait a few minutes and try again.");
    }
    const approval = {
      id: randomToken(24),
      requestId: randomToken(32),
      relayId,
      clientRecordId: client.record?.id ?? null,
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUri,
      codeChallenge,
      scope,
      resource,
      issuer: issuerFor(req, relayId),
      state: q.get("state"),
      code: shortCode(),
      status: "pending",
      expiresAt: Date.now() + opt.approvalTtlMs,
      redirectTo: null,
    };
    approvals.set(approval.requestId, approval);
    approvalsById.set(approval.id, approval);
    // Not queued: poll responses synthesize the item from the approvals
    // map until it is decided/expired. Wake all held polls (GUI +
    // headless) so every poller surfaces it immediately.
    wakeAllWaiters(relayId);
    logger("INFO", "relay approval requested", { relay: relayId.slice(0, 6), client: approval.clientName });
    const statusUrl = `/u/${relayId}/oauth/authorize/status?request_id=${encodeURIComponent(approval.requestId)}`;
    return sendHtml(res, 200, `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve this connection — Instagram Bridge</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1115;color:#e8eaed;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;box-sizing:border-box}
.card{max-width:440px;width:100%;background:#171a21;border:1px solid #262b36;border-radius:16px;padding:32px;text-align:center}
h1{font-size:20px;margin:0 0 12px}p{color:#b7bdc9;line-height:1.55}
.code{font-size:28px;letter-spacing:3px;font-weight:700;background:#0f1115;border:1px dashed #3a4152;border-radius:12px;padding:14px;margin:20px 0}
.spinner{width:26px;height:26px;border:3px solid #262b36;border-top-color:#e8eaed;border-radius:50%;margin:18px auto 0;animation:spin 0.9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}a{color:#8ab4f8}</style></head>
<body><main class="card">
<h1>Approve this connection in the Instagram Bridge app on your PC</h1>
<p><strong>${escapeHtml(approval.clientName)}</strong> wants to connect to your Instagram Bridge. Open the app on your PC and approve the request showing this code:</p>
<div class="code">${escapeHtml(approval.code)}</div>
<p id="status">Waiting for your approval… This request expires in 5 minutes. Only approve it if you started this connection yourself.</p>
<div class="spinner" id="spinner"></div>
</main>
<script>
(function () {
  var statusUrl = ${JSON.stringify(statusUrl).replace(/</g, "\\u003c")};
  var el = document.getElementById("status");
  var spinner = document.getElementById("spinner");
  function finish(message, redirectTo, auto) {
    spinner.style.display = "none";
    el.textContent = message;
    if (redirectTo && auto) { window.location.href = redirectTo; return; }
    if (redirectTo) {
      var a = document.createElement("a");
      a.href = redirectTo;
      a.textContent = " Return to the app.";
      el.appendChild(a);
    }
  }
  function poll() {
    fetch(statusUrl, { headers: { "Accept": "application/json" } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.status === "approved") return finish("Approved. Returning you to the app…", data.redirect_to, true);
        if (data.status === "denied") return finish("This connection was denied in the Instagram Bridge app.", data.redirect_to, true);
        if (data.status === "expired") return finish("This approval request has expired. Start the connection again from your AI app.", data.redirect_to, false);
        setTimeout(poll, 2000);
      })
      .catch(function () { setTimeout(poll, 3000); });
  }
  setTimeout(poll, 1500);
})();
</script></body></html>`);
  }

  function handleAuthorizeStatus(req, res, relayId, url) {
    if (!rateOk(req, res, "authorize-status", 600, 2, relayId)) return;
    const approval = approvals.get(url.searchParams.get("request_id") || "");
    if (!approval || approval.relayId !== relayId) {
      return sendJson(res, 200, { status: "expired" });
    }
    if (approval.status === "pending" && approval.expiresAt <= Date.now()) {
      approval.status = "expired";
      approval.redirectTo = errorRedirect(approval, "access_denied", "The approval request expired.");
    }
    const out = { status: approval.status };
    if (approval.redirectTo) out.redirect_to = approval.redirectTo;
    // No CORS headers on purpose: only the same-origin waiting page
    // polls this, and the reply can carry an authorization code.
    return sendJson(res, 200, out);
  }

  // --- token endpoint ------------------------------------------------------------
  async function readTokenParams(req, res) {
    let raw;
    try {
      raw = await readRaw(req, 64 * 1024);
    } catch (err) {
      if (err.code === "body_too_big") {
        sendJson(res, 413, { error: "body_too_big", error_description: "Request body is too large." }, corsHeaders);
        res.on("finish", () => req.destroy());
      } else {
        sendJson(res, 400, { error: "invalid_request", error_description: "Could not read the request body." }, corsHeaders);
      }
      return null;
    }
    const text = raw.toString("utf8");
    const contentType = String(req.headers["content-type"] || "");
    if (contentType.includes("application/json")) {
      try {
        const value = JSON.parse(text || "{}");
        if (!value || typeof value !== "object") throw new Error("bad");
        return value;
      } catch {
        sendJson(res, 400, { error: "invalid_request", error_description: "Send form-encoded or JSON parameters." }, corsHeaders);
        return null;
      }
    }
    return Object.fromEntries(new URLSearchParams(text));
  }

  function basicClientAuth(req) {
    const h = String(req.headers.authorization || "");
    const m = h.match(/^Basic\s+(.+)$/i);
    if (!m) return {};
    try {
      const decoded = Buffer.from(m[1], "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      if (idx < 0) return {};
      return {
        client_id: decodeURIComponent(decoded.slice(0, idx)),
        client_secret: decodeURIComponent(decoded.slice(idx + 1)),
      };
    } catch {
      return {};
    }
  }

  /** Verify confidential-client secret when the record requires one. */
  function clientAuthOk(record, params, req) {
    if (!record || record.token_endpoint_auth_method === "none" || !record.client_secret_hash) return true;
    const basic = basicClientAuth(req);
    const secret = typeof params.client_secret === "string" ? params.client_secret : basic.client_secret;
    if (!secret) return false;
    return hashEquals(hashToken(secret), record.client_secret_hash);
  }

  /** Fetch (cached, SSRF-guarded) the key set for a CIMD client. */
  async function clientKeys(client) {
    if (Array.isArray(client.jwks) && client.jwks.length > 0) return client.jwks;
    if (!client.jwksUri) return null;
    const cached = jwksCache.get(client.jwksUri);
    if (cached && cached.expiresAt > Date.now()) return cached.keys;
    if (cimdInFlight >= opt.cimdMaxConcurrent) return null;
    cimdInFlight++;
    try {
      const doc = await fetchPublicJson(client.jwksUri);
      if (!Array.isArray(doc.keys) || doc.keys.length === 0 || doc.keys.length > 20) return null;
      if (jwksCache.size >= 200) jwksCache.clear();
      jwksCache.set(client.jwksUri, { keys: doc.keys, expiresAt: Date.now() + opt.jwksCacheMs });
      return doc.keys;
    } catch {
      return null;
    } finally {
      cimdInFlight--;
    }
  }

  function decodeJwtPart(part) {
    try {
      const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch { return null; }
  }

  /** Unverified iss of a client_assertion, only to locate the client. */
  function assertionIssuer(params) {
    const jwt = typeof params.client_assertion === "string" ? params.client_assertion : "";
    const parts = jwt.split(".");
    if (parts.length !== 3) return null;
    const payload = decodeJwtPart(parts[1]);
    return typeof payload?.iss === "string" ? payload.iss : null;
  }

  /**
   * Verify an RFC 7523 private_key_jwt client_assertion against the
   * CIMD client's published keys. RS256/ES256 only; iss=sub=client_id;
   * aud must name this token endpoint or issuer; exp required and
   * short-lived; jti required and single-use (replay cache). The jti
   * is only burned after the signature verifies, so a forged assertion
   * cannot deny the real one.
   */
  async function verifyClientAssertion(client, params, { issuer, tokenEndpoint }) {
    if (params.client_assertion_type !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer") return false;
    const jwt = typeof params.client_assertion === "string" ? params.client_assertion : "";
    if (!jwt || jwt.length > 8192) return false;
    const parts = jwt.split(".");
    if (parts.length !== 3) return false;
    const header = decodeJwtPart(parts[0]);
    const payload = decodeJwtPart(parts[1]);
    if (!header || !payload) return false;
    if (!["RS256", "ES256"].includes(header.alg)) return false;
    if (client.signingAlg && header.alg !== client.signingAlg) return false;
    if (payload.iss !== client.clientId || payload.sub !== client.clientId) return false;
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(tokenEndpoint) && !audiences.includes(issuer)) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= nowSec - opt.assertionClockSkewSec) return false;
    if (payload.exp > nowSec + opt.assertionMaxLifetimeSec + opt.assertionClockSkewSec) return false;
    if (payload.iat != null) {
      if (typeof payload.iat !== "number" || payload.iat > nowSec + opt.assertionClockSkewSec) return false;
      if (payload.exp - payload.iat > opt.assertionMaxLifetimeSec) return false;
    }
    if (typeof payload.jti !== "string" || !payload.jti || payload.jti.length > 256) return false;
    const jtiKey = createHash("sha256").update(`${client.clientId}\n${payload.jti}`).digest("hex");
    if (assertionJtis.has(jtiKey)) return false; // replay
    const keys = await clientKeys(client);
    if (!keys) return false;
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    const signature = Buffer.from(parts[2], "base64url");
    let verified = false;
    for (const jwk of keys) {
      if (!jwk || typeof jwk !== "object") continue;
      if (header.kid != null && jwk.kid !== header.kid) continue;
      if (jwk.use != null && jwk.use !== "sig") continue;
      if (Array.isArray(jwk.key_ops) && !jwk.key_ops.includes("verify")) continue;
      if (jwk.alg != null && jwk.alg !== header.alg) continue;
      if (header.alg === "RS256" && jwk.kty !== "RSA") continue;
      if (header.alg === "ES256" && (jwk.kty !== "EC" || jwk.crv !== "P-256")) continue;
      try {
        const keyObject = createPublicKey({ key: jwk, format: "jwk" });
        if (header.alg === "RS256") {
          if ((keyObject.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue;
          verified = cryptoVerify("sha256", signingInput,
            { key: keyObject, padding: cryptoConstants.RSA_PKCS1_PADDING }, signature);
        } else {
          verified = cryptoVerify("sha256", signingInput,
            { key: keyObject, dsaEncoding: "ieee-p1363" }, signature);
        }
      } catch { verified = false; }
      if (verified) break;
    }
    if (!verified) return false;
    if (assertionJtis.size >= 10_000) {
      const now = Date.now();
      for (const [key, exp] of assertionJtis) if (exp <= now) assertionJtis.delete(key);
      if (assertionJtis.size >= 10_000) return false; // fail closed under flood
    }
    assertionJtis.set(jtiKey, payload.exp * 1000);
    return true;
  }

  /**
   * Issue an access token, plus a refresh token ONLY when the granted
   * scope includes offline_access and the client registered the
   * refresh_token grant. Issuing a 90-day refresh credential for a
   * plain "mcp" approval would silently outlive what the user saw on
   * the approval card.
   */
  async function issueTokens({ relayId, clientRecordId, clientId, scope, resource, familyId, allowRefresh = true }) {
    const accessToken = randomToken(32);
    const family = familyId ?? randomToken(24);
    await createRelayToken(db, {
      tokenHash: hashToken(accessToken), relayId, clientRecordId, clientId,
      kind: "access", familyId: family, scope, resource,
      expiresAt: Date.now() + opt.accessTokenTtlMs,
    });
    const out = {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(opt.accessTokenTtlMs / 1000),
      scope,
    };
    if (allowRefresh && scope.split(" ").includes("offline_access")) {
      const refreshToken = randomToken(32);
      await createRelayToken(db, {
        tokenHash: hashToken(refreshToken), relayId, clientRecordId, clientId,
        kind: "refresh", familyId: family, scope, resource,
        expiresAt: Date.now() + opt.refreshTokenTtlMs,
      });
      out.refresh_token = refreshToken;
    }
    await touchRelayClient(db, clientRecordId);
    return out;
  }

  function recordAllowsRefresh(record) {
    if (!record) return true; // CIMD first token; caller checks the doc
    try {
      const grants = JSON.parse(record.grant_types);
      return Array.isArray(grants) && grants.includes("refresh_token");
    } catch {
      return false;
    }
  }

  async function handleToken(req, res, relayId) {
    if (!rateOk(req, res, "token", 60, 1, relayId)) return;
    const params = await readTokenParams(req, res);
    if (!params) return;
    const fail = (status, error, description) =>
      sendJson(res, status, { error, error_description: description }, { ...corsHeaders, Pragma: "no-cache" });
    if (!(await getRelay(db, relayId))) return fail(401, "invalid_client", "Unknown relay.");
    const resource = resourceFor(req, relayId);
    if (params.resource && params.resource !== resource) {
      return fail(400, "invalid_target", "The requested resource does not match this MCP server.");
    }
    const basic = basicClientAuth(req);
    // private_key_jwt clients may omit client_id (the assertion's iss
    // identifies them, RFC 7523); it is only trusted after verification.
    const clientIdParam = typeof params.client_id === "string" ? params.client_id
      : (basic.client_id ?? assertionIssuer(params));

    if (params.grant_type === "authorization_code") {
      const code = typeof params.code === "string" ? params.code : "";
      const verifier = typeof params.code_verifier === "string" ? params.code_verifier : "";
      if (!code || !clientIdParam) return fail(400, "invalid_request", "code and client_id are required.");
      const row = await getRelayCode(db, hashToken(code));
      if (!row || row.relay_id !== relayId || row.client_id !== clientIdParam ||
          row.used_at || row.expires_at <= Date.now()) {
        return fail(400, "invalid_grant", "The authorization code is invalid, expired, or already used.");
      }
      if (params.redirect_uri !== row.redirect_uri) {
        return fail(400, "invalid_grant", "redirect_uri does not match the authorization request.");
      }
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) {
        return fail(400, "invalid_grant", "code_verifier is missing or malformed.");
      }
      const computed = createHash("sha256").update(verifier, "utf8").digest("base64url");
      if (!hashEquals(computed, row.code_challenge)) {
        return fail(400, "invalid_grant", "PKCE verification failed.");
      }
      // Client authentication + (for CIMD) a fresh metadata check that the
      // redirect URI is still registered to this client.
      let record = row.client_record_id
        ? await getRelayClientByClientId(db, relayId, row.client_id)
        : null;
      let cimdGrantTypes = null;
      let cimdAuthMethod = null;
      if (row.client_id.startsWith("https://")) {
        let client;
        try {
          client = await resolveClient(relayId, row.client_id);
        } catch {
          return fail(401, "invalid_client", "Could not verify the client metadata document.");
        }
        if (!client.redirectUris.includes(row.redirect_uri)) {
          return fail(400, "invalid_grant", "redirect_uri is no longer registered for this client.");
        }
        record = client.record;
        cimdGrantTypes = client.grantTypes;
        cimdAuthMethod = client.authMethod;
        if (client.authMethod === "private_key_jwt") {
          const issuer = issuerFor(req, relayId);
          const ok = await verifyClientAssertion(client, params,
            { issuer, tokenEndpoint: `${issuer}/oauth/token` });
          if (!ok) return fail(401, "invalid_client", "Client authentication failed.");
        }
      } else if (!clientAuthOk(record, params, req)) {
        return fail(401, "invalid_client", "Client authentication failed.");
      }
      if (!record && !row.client_id.startsWith("https://")) {
        return fail(400, "invalid_grant", "This client was revoked. Please reconnect.");
      }
      const consumed = await consumeRelayCode(db, hashToken(code));
      if (!consumed) return fail(400, "invalid_grant", "The authorization code was already used.");
      if (!record) {
        // First token for a CIMD client: persist a record so the bridge
        // can list/revoke it like any DCR client.
        try {
          record = await createRelayClient(db, {
            id: randomToken(24),
            relayId,
            clientId: row.client_id,
            clientName: row.client_name,
            clientSecretHash: null,
            tokenEndpointAuthMethod: cimdAuthMethod ?? "none",
            redirectUris: [row.redirect_uri],
            grantTypes: cimdGrantTypes ?? ["authorization_code", "refresh_token"],
            applicationType: "web",
            scope: row.scope,
          });
        } catch {
          record = await getRelayClientByClientId(db, relayId, row.client_id);
        }
        if (!record) return fail(500, "server_error", "Could not store the client record.");
      }
      const tokens = await issueTokens({
        relayId, clientRecordId: record.id, clientId: row.client_id,
        scope: row.scope, resource: row.resource,
        allowRefresh: cimdGrantTypes ? cimdGrantTypes.includes("refresh_token") : recordAllowsRefresh(record),
      });
      logger("INFO", "relay token issued", { relay: relayId.slice(0, 6), client: row.client_name });
      return sendJson(res, 200, tokens, { ...corsHeaders, Pragma: "no-cache" });
    }

    if (params.grant_type === "refresh_token") {
      const presented = typeof params.refresh_token === "string" ? params.refresh_token : "";
      if (!presented) return fail(400, "invalid_request", "refresh_token is required.");
      const row = await getRelayToken(db, hashToken(presented));
      if (!row || row.kind !== "refresh" || row.relay_id !== relayId) {
        return fail(400, "invalid_grant", "The refresh token is invalid.");
      }
      if (clientIdParam && clientIdParam !== row.client_id) {
        return fail(400, "invalid_grant", "client_id does not match the refresh token.");
      }
      if (row.revoked_at) {
        // Reuse of a rotated refresh token: treat as theft, revoke family.
        await revokeRelayTokenFamily(db, row.family_id);
        logger("WARN", "relay refresh reuse detected, family revoked", { relay: relayId.slice(0, 6) });
        return fail(400, "invalid_grant", "The refresh token was already used. Please reconnect.");
      }
      if (row.expires_at <= Date.now()) return fail(400, "invalid_grant", "The refresh token has expired. Please reconnect.");
      const record = await getRelayClientByClientId(db, relayId, row.client_id);
      if (!record) return fail(400, "invalid_grant", "This client was revoked. Please reconnect.");
      if (!recordAllowsRefresh(record)) return fail(400, "invalid_grant", "This client did not register the refresh_token grant. Please reconnect.");
      if (row.client_id.startsWith("https://")) {
        let client;
        try {
          client = await resolveClient(relayId, row.client_id);
        } catch {
          return fail(401, "invalid_client", "Could not verify the client metadata document.");
        }
        if (client.authMethod === "private_key_jwt") {
          const issuer = issuerFor(req, relayId);
          const ok = await verifyClientAssertion(client, params,
            { issuer, tokenEndpoint: `${issuer}/oauth/token` });
          if (!ok) return fail(401, "invalid_client", "Client authentication failed.");
        }
      } else if (!clientAuthOk(record, params, req)) {
        return fail(401, "invalid_client", "Client authentication failed.");
      }
      let scope = row.scope;
      if (params.scope) {
        const parsed = parseScope(params.scope);
        if (parsed.error || !parsed.scope.split(" ").every((s) => row.scope.split(" ").includes(s))) {
          return fail(400, "invalid_scope", "The requested scope exceeds the granted scope.");
        }
        scope = parsed.scope;
      }
      const rotated = await revokeRelayToken(db, hashToken(presented));
      if (!rotated) {
        await revokeRelayTokenFamily(db, row.family_id);
        return fail(400, "invalid_grant", "The refresh token was already used. Please reconnect.");
      }
      const tokens = await issueTokens({
        relayId, clientRecordId: record.id, clientId: row.client_id,
        scope, resource: row.resource, familyId: row.family_id,
        allowRefresh: true, // scope check inside issueTokens still applies
      });
      return sendJson(res, 200, tokens, { ...corsHeaders, Pragma: "no-cache" });
    }

    return fail(400, "unsupported_grant_type", "Only authorization_code and refresh_token grants are supported.");
  }

  // --- MCP endpoint ---------------------------------------------------------------
  function jsonRpcError(res, status, id, code, message, extraHeaders = {}) {
    return sendJson(res, status, { jsonrpc: "2.0", id: id ?? null, error: { code, message } }, extraHeaders);
  }

  async function handleMcp(req, res, relayId) {
    const resource = resourceFor(req, relayId);
    const unauthorized = () => jsonRpcError(res, 401, null, -32001, "Unauthorized: a valid OAuth access token for this MCP server is required.", {
      ...corsHeaders,
      "WWW-Authenticate": `Bearer resource_metadata="${baseFor(req)}/u/${relayId}/.well-known/oauth-protected-resource", scope="mcp"`,
    });
    if (!rateOk(req, res, "mcp", 300, 5, relayId)) return;
    const token = bearerToken(req);
    if (!token || token.length > 512) return unauthorized();
    const row = await getRelayToken(db, hashToken(token));
    // Same 401 shape for unknown relay, wrong-relay token, expired or
    // revoked token — no enumeration oracle.
    if (!row || row.kind !== "access" || row.relay_id !== relayId || row.revoked_at ||
        row.expires_at <= Date.now() || row.resource !== resource) {
      return unauthorized();
    }
    let raw;
    try {
      raw = await readRaw(req, 2 * 1024 * 1024);
    } catch (err) {
      if (err.code === "body_too_big") {
        jsonRpcError(res, 413, null, -32600, "Request body is too large (2MB limit).", corsHeaders);
        res.on("finish", () => req.destroy());
        return;
      }
      return jsonRpcError(res, 400, null, -32700, "Could not read the request body.", corsHeaders);
    }
    const bodyText = raw.toString("utf8");
    let rpcId = null;
    try { rpcId = JSON.parse(bodyText)?.id ?? null; } catch { /* bridge validates JSON */ }
    const state = stateFor(relayId);
    const bridgeOnline = state.waiters.length > 0 || (state.lastPollAt > 0 && Date.now() - state.lastPollAt <= opt.offlineMs);
    if (!bridgeOnline) {
      return jsonRpcError(res, 503, rpcId, -32000, "bridge offline, open the app on your PC", corsHeaders);
    }
    if (state.pending.size >= opt.queueCap || pendingMcpCount >= opt.maxPendingMcpGlobal) {
      return jsonRpcError(res, 503, rpcId, -32000, "Too many pending requests for this bridge. Try again in a moment.", corsHeaders);
    }
    const id = randomToken(24);
    const headers = {};
    for (const name of ["accept", "content-type", "mcp-protocol-version", "mcp-session-id"]) {
      if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
    }
    // Client identity for the bridge's per-client auto-approve
    // policy + audit log. Name comes from the OAuth client record
    // (registered/approved by the user), never from the request body.
    let clientRecord = null;
    if (row.client_record_id) {
      try { clientRecord = await getRelayClientByRecordId(db, row.client_record_id); }
      catch { clientRecord = null; }
    }
    const result = await new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (state.pending.delete(id)) pendingMcpCount--;
        removeQueued(relayId, (p) => p.kind === "mcp" && p.id === id);
        resolvePromise({ timeout: true });
      }, opt.mcpTimeoutMs);
      timer.unref?.();
      pendingMcpCount++;
      state.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolvePromise(value); },
      });
      res.on("close", () => {
        if (state.pending.delete(id)) {
          pendingMcpCount--;
          clearTimeout(timer);
          removeQueued(relayId, (p) => p.kind === "mcp" && p.id === id);
          resolvePromise({ clientGone: true });
        }
      });
      enqueue(relayId, {
        kind: "mcp", id, body: bodyText, headers,
        client_name: cleanClientName(clientRecord?.client_name) || "Web AI",
        client_record_id: row.client_record_id ?? null,
      }, Date.now() + opt.mcpTimeoutMs);
      Promise.resolve().then(() => touchRelayClient(db, row.client_record_id)).catch(() => {});
    });
    if (result.clientGone || res.writableEnded) return;
    if (result.timeout) {
      return jsonRpcError(res, 504, rpcId, -32000, "The bridge on your PC did not answer in time. Make sure the Instagram Bridge app is open, then try again.", corsHeaders);
    }
    if (result.offline) {
      return jsonRpcError(res, 503, rpcId, -32000, "bridge offline, open the app on your PC", corsHeaders);
    }
    const status = result.status >= 100 && result.status <= 599 ? result.status : 502;
    const outHeaders = { ...securityHeaders(), ...corsHeaders };
    const RESPOND_HEADER_ALLOWLIST = new Set([
      "content-type", "mcp-session-id", "mcp-protocol-version",
      "cache-control", "www-authenticate", "retry-after",
    ]);
    for (const [name, value] of Object.entries(result.headers)) {
      const lower = name.toLowerCase();
      if (!RESPOND_HEADER_ALLOWLIST.has(lower)) continue;
      if (typeof value === "string" && value.length <= 4096 && !/[\r\n]/.test(value)) outHeaders[lower] = value;
    }
    const ct = String(outHeaders["content-type"] || "").toLowerCase();
    if (!ct.startsWith("application/json") && !ct.startsWith("text/event-stream")) {
      outHeaders["content-type"] = "application/json";
    }
    res.writeHead(status, outHeaders);
    return res.end(scrubAccessTokens(result.body));
  }

  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch { return s; }
  }

  // --- router ---------------------------------------------------------------------
  /** Returns true when the request was handled by the relay. */
  async function handle(req, res, url) {
    const path = url.pathname;
    const method = req.method;

    if (path.startsWith("/relay/")) {
      if (method !== "POST") {
        sendJson(res, 405, { ok: false, error: "method_not_allowed", message: "Use POST." }, { Allow: "POST" });
        return true;
      }
      switch (path) {
        case "/relay/enroll": await handleEnroll(req, res); return true;
        case "/relay/poll": await handlePoll(req, res); return true;
        case "/relay/respond": await handleRespond(req, res); return true;
        case "/relay/approval": await handleApprovalDecision(req, res); return true;
        case "/relay/clients": await handleClients(req, res); return true;
        case "/relay/clients/revoke": await handleClientRevoke(req, res); return true;
        case "/relay/disable": await handleDisable(req, res); return true;
        default:
          sendJson(res, 404, { ok: false, error: "not_found", message: "No such route." });
          return true;
      }
    }

    // Path-suffixed Protected Resource Metadata (RFC 9728 §3.1):
    // /.well-known/oauth-protected-resource/u/<relay_id>/mcp
    let m = path.match(/^\/\.well-known\/oauth-protected-resource\/u\/([^/]+)\/mcp$/);
    if (m) {
      if (method === "OPTIONS") { res.writeHead(204, { ...securityHeaders(), ...corsHeaders }); res.end(); return true; }
      if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, OPTIONS" }); return true; }
      if (!RELAY_ID_RE.test(safeDecode(m[1]))) { sendJson(res, 404, { error: "not_found", message: "No such route." }, corsHeaders); return true; }
      if (!rateOk(req, res, "metadata", 300, 5)) return true;
      sendJson(res, 200, protectedResourceMetadata(req, safeDecode(m[1])), corsHeaders);
      return true;
    }
    // Path-inserted Authorization Server Metadata (RFC 8414 §3.1):
    // /.well-known/oauth-authorization-server/u/<relay_id>
    m = path.match(/^\/\.well-known\/(?:oauth-authorization-server|openid-configuration)\/u\/([^/]+)$/);
    if (m) {
      if (method === "OPTIONS") { res.writeHead(204, { ...securityHeaders(), ...corsHeaders }); res.end(); return true; }
      if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, OPTIONS" }); return true; }
      if (!RELAY_ID_RE.test(safeDecode(m[1]))) { sendJson(res, 404, { error: "not_found", message: "No such route." }, corsHeaders); return true; }
      if (!rateOk(req, res, "metadata", 300, 5)) return true;
      sendJson(res, 200, authorizationServerMetadata(req, safeDecode(m[1])), corsHeaders);
      return true;
    }
    if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-authorization-server") {
      // No single root resource/issuer exists — every user has their own
      // /u/<relay_id> issuer, discovered from their MCP URL. A root
      // document naming a placeholder resource would mislead clients.
      sendJson(res, 404, {
        error: "not_found",
        message: "Discovery is per user: use /.well-known/oauth-protected-resource/u/<relay_id>/mcp for your MCP URL.",
      }, corsHeaders);
      return true;
    }

    m = path.match(/^\/u\/([^/]+)(\/.*)?$/);
    if (!m) return false;
    const relayId = safeDecode(m[1]);
    const rest = m[2] || "";
    if (!RELAY_ID_RE.test(relayId)) {
      sendJson(res, 404, { error: "not_found", message: "No such route." }, corsHeaders);
      return true;
    }
    if (rest === "/mcp") {
      if (method === "OPTIONS") { res.writeHead(204, { ...securityHeaders(), ...corsHeaders }); res.end(); return true; }
      if (method !== "POST") {
        // Stateless relay: no server-initiated SSE stream, no sessions.
        jsonRpcError(res, 405, null, -32600, "Method not allowed. Use POST.", { ...corsHeaders, Allow: "POST, OPTIONS" });
        return true;
      }
      await handleMcp(req, res, relayId);
      return true;
    }
    switch (rest) {
      case "/.well-known/oauth-protected-resource":
        if (method === "OPTIONS") { res.writeHead(204, { ...securityHeaders(), ...corsHeaders }); res.end(); return true; }
        if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, OPTIONS" }); return true; }
        if (!rateOk(req, res, "metadata", 300, 5)) return true;
        sendJson(res, 200, protectedResourceMetadata(req, relayId), corsHeaders);
        return true;
      case "/.well-known/oauth-authorization-server":
      case "/.well-known/openid-configuration":
        if (method === "OPTIONS") { res.writeHead(204, { ...securityHeaders(), ...corsHeaders }); res.end(); return true; }
        if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, OPTIONS" }); return true; }
        if (!rateOk(req, res, "metadata", 300, 5)) return true;
        sendJson(res, 200, authorizationServerMetadata(req, relayId), corsHeaders);
        return true;
      case "/oauth/register":
        if (method === "OPTIONS") { res.writeHead(204, { ...securityHeaders(), ...corsHeaders }); res.end(); return true; }
        if (method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST, OPTIONS" }); return true; }
        await handleRegister(req, res, relayId);
        return true;
      case "/oauth/authorize":
        if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" }); return true; }
        await handleAuthorize(req, res, relayId, url);
        return true;
      case "/oauth/authorize/status":
        if (method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" }); return true; }
        handleAuthorizeStatus(req, res, relayId, url);
        return true;
      case "/oauth/token":
        if (method === "OPTIONS") { res.writeHead(204, { ...securityHeaders(), ...corsHeaders }); res.end(); return true; }
        if (method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST, OPTIONS" }); return true; }
        await handleToken(req, res, relayId);
        return true;
      default:
        sendJson(res, 404, { error: "not_found", message: "No such route." }, corsHeaders);
        return true;
    }
  }

  function close() {
    clearInterval(cleanupTimer);
    for (const state of relayState.values()) {
      for (const waiter of state.waiters.splice(0)) waiter.resolve([]);
      for (const pending of state.pending.values()) pending.resolve({ offline: true });
      pendingMcpCount -= state.pending.size;
      state.pending.clear();
    }
  }

  return { handle, close, _state: { relayState, approvals, approvalsById, cimdCache } };
}
