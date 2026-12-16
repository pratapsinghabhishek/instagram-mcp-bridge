/**
 * sanitize.ts — strip secrets from anything leaving the bridge.
 * Meta Graph responses embed the full access_token in paging URLs
 * (paging.next/previous). Those must NEVER reach an AI client, the
 * relay, the GUI, or logs. Applied recursively at every output
 * boundary: graph() responses, MCP tool results (ok/fail), GUI JSON.
 */
const DROP_KEYS = new Set([
  "paging", "access_token", "ig_access_token", "refresh_token",
  "client_secret", "app_secret", "fb_exchange_token", "input_token",
]);

export function redactSecretsInString(s: string, redactPaths = false): string {
  const base = redactPaths
    // Local username in home-folder paths must not reach an AI client.
    // (Not applied to the user's own GUI, which needs real local paths.)
    ? s.replace(/([A-Za-z]:\\Users\\)[^\\/\s"']+/g, "$1[user]")
       .replace(/(\/(?:Users|home)\/)[^\/\s"']+/g, "$1[user]")
    : s;
  return base
    .replace(/EAA[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .replace(/(Authorization\s*[:=]\s*(?:Bearer\s+)?)[^\s"',}]+/gi, "$1[REDACTED]")
    .replace(/((?:code|code_verifier|pickup_code|relay_secret|ticket|upload_ticket|delete_token)=)[^&\s"'\\]+/gi, "$1[REDACTED]")
    .replace(/((?:access_token|refresh_token|client_secret|fb_exchange_token|input_token)=)[^&\s"'\\]+/gi, "$1[REDACTED]")
    .replace(/("(?:access_token|ig_access_token|refresh_token|client_secret|app_secret)"\s*:\s*")[^"]+/gi, "$1[REDACTED]");
}

export function sanitizeForOutput<T>(value: T, seen = new WeakSet<object>(), redactPaths = false): T {
  if (typeof value === "string") return redactSecretsInString(value, redactPaths) as T;
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return undefined as T;
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((v) => sanitizeForOutput(v, seen, redactPaths)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (DROP_KEYS.has(k.toLowerCase())) continue;
    out[k] = sanitizeForOutput(v, seen, redactPaths);
  }
  return out as T;
}
