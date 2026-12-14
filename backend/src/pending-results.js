/**
 * pending-results.js — short-lived in-memory handoff for one-click
 * connect results (polling delivery).
 *
 * Why this exists: the callback page delivering the token by POSTing
 * from the user's browser to their 127.0.0.1 listener is blocked by
 * Private Network Access in some browsers (live twice 2026-12-13,
 * Edge default browser, despite PNA headers). So the bridge now ALSO
 * polls this backend over HTTPS with its delivery token and picks the
 * result up itself — no browser-to-loopback request involved.
 *
 * Security trade-off, stated plainly: the Instagram token now rests
 * in this process's memory for the seconds between the Meta callback
 * and the bridge's next poll (hard cap: TTL below). It is:
 *   - keyed by SHA-256(deliveryToken) — the raw delivery token is
 *     never stored, and guessing a key needs the 256-bit token;
 *   - one-time: retrieval deletes the entry before responding;
 *   - never written to disk/DB, never logged;
 *   - gone on restart (single Render instance; a restart mid-connect
 *     just means the user clicks Connect again).
 * In-memory beats encrypted-at-rest here: there is no disk copy to
 * protect, and a key beside the ciphertext in the same process would
 * add ceremony, not safety. The privacy wording must stay honest:
 * the token passes through the server briefly, is not stored
 * long-term, and is saved only on the user's PC.
 */
import { hashToken, hashEquals } from "./security.js";

export const PENDING_RESULT_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 1000;

export class PendingResults {
  constructor({ ttlMs = PENDING_RESULT_TTL_MS, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.map = new Map(); // hash(deliveryToken) -> { payload, expiresAt }
  }

  #sweep() {
    const t = this.now();
    for (const [k, v] of this.map) if (v.expiresAt <= t) this.map.delete(k);
  }

  /** Store a connect outcome ({status:"ready",result} | {status:"error",...}). */
  put(deliveryToken, payload, pickupHash = null) {
    this.#sweep();
    if (this.map.size >= MAX_ENTRIES) {
      // Evict oldest (Map keeps insertion order) — a flood of connects
      // must not grow memory without bound.
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(hashToken(deliveryToken), { payload, pickupHash, expiresAt: this.now() + this.ttlMs });
  }

  /** One-time retrieval: returns the payload and deletes it, or null. */
  take(deliveryToken, pickupCode = "") {
    const key = hashToken(deliveryToken);
    const entry = this.map.get(key);
    if (!entry) return null;
    // Pickup code never travelled in any URL (only its hash did at
    // /start): a leaked/crafted delivery_token alone cannot steal
    // the result. Wrong code does NOT consume the entry.
    if (entry.pickupHash && !hashEquals(hashToken(String(pickupCode || "")), entry.pickupHash)) return null;
    this.map.delete(key);
    if (entry.expiresAt <= this.now()) return null;
    return entry.payload;
  }

  /** Delete without returning (direct-POST fast path already delivered). */
  discard(deliveryToken, pickupCode = "") {
    const key = hashToken(deliveryToken);
    const entry = this.map.get(key);
    if (!entry) return false;
    if (entry.pickupHash && !hashEquals(hashToken(String(pickupCode || "")), entry.pickupHash)) return false;
    return this.map.delete(key);
  }

  get size() {
    this.#sweep();
    return this.map.size;
  }
}
