/**
 * security.js — small security primitives. Zero dependencies.
 *
 * Rules enforced here:
 *  - Tokens / secrets are never logged: every log line goes through scrub().
 *  - OAuth CSRF state is a 256-bit random value, single-use, 10-min expiry
 *    (enforced in db.js).
 *  - The OAuth return channel must be a loopback URL (the user's own PC).
 *    A hosted backend can never be tricked into sending a token to an
 *    attacker's server — return_to must be http://127.0.0.1|localhost|::1.
 *  - Rate limits are in-memory per-IP token buckets. They reset on restart,
 *    which is fine for a single free-tier instance; use Redis if ever scaled
 *    past one instance (documented in README, not built).
 */
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

/** 32 random bytes, base64url — used for OAuth state, delivery tokens, tickets. */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

/** SHA-256 hex of a secret value. Only hashes are stored / compared. */
export function hashToken(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

/** Constant-time comparison of two hex hashes (avoids timing leaks). */
export function hashEquals(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Scrub secrets out of anything about to be logged.
 * Strips access_token / code / client_secret / delivery_token / ticket
 * values in both query-string and JSON shapes, and long base64url blobs
 * that look like tokens. When in doubt it over-redacts — a missing log
 * line is better than a leaked token.
 */
export function scrub(text) {
  let out = String(text ?? "");
  out = out.replace(/((?:access_token|refresh_token|fb_exchange_token|code|code_verifier|client_secret|relay_secret|delivery_token|upload_ticket|delete_token|ticket)[\"'=: ]+)([^"'\s&,}]+)/gi, "$1[REDACTED]");
  out = out.replace(/EAA[A-Za-z0-9_-]{20,}/g, "[REDACTED]");
  out = out.replace(/(Authorization:\s*Bearer\s+)\S+/gi, "$1[REDACTED]");
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
  return out;
}

/** True when `raw` is an http(s) URL whose host is this machine only. */
export function isLoopbackUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false; // loopback listener is plain http
    const host = u.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** Security headers for every response. The OAuth callback page must never be framed. */
export function securityHeaders() {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };
}

/**
 * In-memory per-key token-bucket rate limiter.
 * `limits` is { key: { capacity, refillPerSecond } } checked per route.
 * Returns true when the call is allowed, false when it must get a 429.
 */
export class RateLimiter {
  constructor() {
    this.buckets = new Map(); // key -> { tokens, lastMs }
    this.lastPruneMs = 0;
  }

  allow(key, capacity, refillPerSecond) {
    const now = Date.now();
    let b = this.buckets.get(key);
    if (!b) {
      // Bound memory under IP/key churn: past the cap, prune idle
      // buckets (at most once a minute so the scan itself cannot be
      // turned into a CPU amplifier) and refuse NEW keys while full.
      // Existing keys keep working; a refused new key gets a 429.
      if (this.buckets.size >= 20_000) {
        if (now - this.lastPruneMs > 60_000) {
          this.lastPruneMs = now;
          this.prune();
        }
        if (this.buckets.size >= 20_000) return false;
      }
      b = { tokens: capacity, lastMs: now };
      this.buckets.set(key, b);
    }
    const elapsed = (now - b.lastMs) / 1000;
    b.tokens = Math.min(capacity, b.tokens + elapsed * refillPerSecond);
    b.lastMs = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /** Drop buckets idle for over an hour so the map cannot grow forever. */
  prune() {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [k, b] of this.buckets) if (b.lastMs < cutoff) this.buckets.delete(k);
  }
}

/** Defense-in-depth: strip Meta access_token values + paging URLs from
 * a bridge MCP response before it reaches a web AI (old bridges leaked
 * the token inside paging.next URLs). Targeted: only access_token. */
export function scrubAccessTokens(text) {
  return String(text ?? "")
    .replace(/((?:access_token|ig_access_token)=)[^&\s"'\\]+/gi, "$1[REDACTED]")
    .replace(/(\\?"(?:access_token|ig_access_token)\\?"\s*:\s*\\?")[^"\\]+/gi, "$1[REDACTED]");
}
