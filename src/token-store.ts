/**
 * token-store.ts — Instagram token encryption at rest via the OS
 * credential store. No new dependency: only OS CLIs via execFileSync
 * (argv arrays, never a shell).
 *
 *   Windows: DPAPI (ProtectedData, CurrentUser scope) via Windows
 *            PowerShell. The token goes in on stdin, base64 ciphertext
 *            comes out on stdout, and ONLY the ciphertext is kept in
 *            config.json (field `ig_access_token_dpapi`). DPAPI ties
 *            the ciphertext to this Windows user account on this PC —
 *            copying config.json to another PC/user cannot decrypt it.
 *   macOS:   Keychain via `security add-generic-password -U`
 *            (service "instagram-mcp-bridge", account = account id).
 *            config.json keeps only `token_ref: "keychain:<id>"`.
 *            NOTE: the token is passed as an argv value, so it is
 *            briefly visible in the process list to other programs
 *            running as the same user. That is the documented
 *            `security` CLI interface; the alternative (interactive
 *            mode) mangles quoting. Flagged for the Mac real-machine
 *            test to confirm acceptable.
 *   Linux:   Secret Service via `secret-tool` (token on stdin).
 *            config.json keeps only `token_ref: "secret-service:<id>"`.
 *
 * SAFETY RULES (this code touches the user's only credential):
 *   - Store, then READ BACK and compare. Only a verified round-trip
 *     lets the caller remove the plain-text token from config.json.
 *   - Any failure (tool missing, locked keychain, timeout, mismatch)
 *     returns null and the caller keeps the current plain-text
 *     storage untouched — fallback is the old behaviour, never a
 *     lost token.
 *   - BRIDGE_TOKEN_STORE=off disables everything (plain text, as v1).
 *   - Tokens are never logged, never put in an error message.
 */
import { execFileSync } from "node:child_process";

export type TokenStoreKind = "dpapi" | "keychain" | "secret-service";

export interface StoredToken {
  kind: TokenStoreKind;
  /** Value to persist in config.json: DPAPI ciphertext, or a ref for keychain/secret-service. */
  storedValue: string;
}

type Runner = (file: string, argv: string[], input: string) => string;

let runner: Runner = (file, argv, input) =>
  execFileSync(file, argv, { input, encoding: "utf-8", timeout: 15_000, windowsHide: true });

/** Test seam only — lets unit tests fake the OS CLIs. Never used in production paths. */
export function _setRunnerForTests(fn: Runner | null): void {
  runner =
    fn ??
    ((file, argv, input) =>
      execFileSync(file, argv, { input, encoding: "utf-8", timeout: 15_000, windowsHide: true }));
}

export function tokenStoreEnabled(): boolean {
  return (process.env.BRIDGE_TOKEN_STORE ?? "").toLowerCase() !== "off";
}

export function tokenStoreKind(platform: string = process.platform): TokenStoreKind | null {
  if (platform === "win32") return "dpapi";
  if (platform === "darwin") return "keychain";
  if (platform === "linux") return "secret-service";
  return null;
}

const SERVICE = "instagram-mcp-bridge";

/** Plain-English name + fix for this platform's credential store. */
export function describeTokenStore(platform: string = process.platform): string {
  const kind = tokenStoreKind(platform);
  if (!tokenStoreEnabled()) return "OS credential store is turned off (BRIDGE_TOKEN_STORE=off) — tokens stay in config.json (0600, owner-only).";
  if (kind === "dpapi") return "Windows DPAPI (tied to this Windows user account on this PC). If it cannot be read, sign in as the same Windows user, or reconnect Instagram once.";
  if (kind === "keychain") return "macOS Keychain. If it cannot be read, unlock your login keychain (Keychain Access app), or reconnect Instagram once. macOS may ask permission the first time — choose Always Allow.";
  if (kind === "secret-service") return "Linux Secret Service (secret-tool / GNOME Keyring or KWallet). If it is unavailable, install libsecret-tools and unlock your keyring, or reconnect Instagram once.";
  return "No OS credential store is supported on this platform — tokens stay in config.json (0600, owner-only).";
}

// PowerShell reads the secret from stdin (never argv), prints one line.
// Add-Type loads System.Security (DPAPI) in Windows PowerShell 5.1,
// which ships with every supported Windows. -EncodedCommand is NOT
// used: a plain -Command string keeps the script auditable in source.
const PS_PROTECT =
  "Add-Type -AssemblyName System.Security; " +
  "$plain = [Console]::In.ReadToEnd(); " +
  "$bytes = [Text.Encoding]::UTF8.GetBytes($plain); " +
  "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
  "[Console]::Out.Write([Convert]::ToBase64String($enc))";
const PS_UNPROTECT =
  "Add-Type -AssemblyName System.Security; " +
  "$b64 = [Console]::In.ReadToEnd().Trim(); " +
  "$enc = [Convert]::FromBase64String($b64); " +
  "$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
  "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))";

function ps(script: string, input: string): string {
  return runner("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], input);
}

/**
 * Store one account's token in the OS store and verify by reading it
 * back. Returns what to persist in config.json, or null on ANY
 * failure (caller then keeps plain text — nothing is lost).
 */
export function storeToken(accountId: string, token: string): StoredToken | null {
  if (!tokenStoreEnabled() || !token) return null;
  const kind = tokenStoreKind();
  if (!kind) return null;
  try {
    let storedValue: string;
    if (kind === "dpapi") {
      storedValue = ps(PS_PROTECT, token).trim();
      if (!storedValue || storedValue === token) return null;
    } else if (kind === "keychain") {
      runner("security", ["add-generic-password", "-U", "-s", SERVICE, "-a", accountId, "-w", token], "");
      storedValue = `keychain:${accountId}`;
    } else {
      runner("secret-tool", ["store", "--label=Instagram MCP Bridge token", "service", SERVICE, "account", accountId], token);
      storedValue = `secret-service:${accountId}`;
    }
    // Verify round-trip BEFORE the caller deletes the plain text.
    const back = retrieveToken({ kind, storedValue });
    if (back !== token) return null;
    return { kind, storedValue };
  } catch {
    return null;
  }
}

/** Read a token back from the OS store. Null on any failure. */
export function retrieveToken(stored: StoredToken): string | null {
  try {
    if (stored.kind === "dpapi") {
      const out = ps(PS_UNPROTECT, stored.storedValue);
      return out ? out : null;
    }
    if (stored.kind === "keychain") {
      const accountId = stored.storedValue.replace(/^keychain:/, "");
      const out = runner("security", ["find-generic-password", "-s", SERVICE, "-a", accountId, "-w"], "");
      // `security -w` prints the password plus a trailing newline.
      const token = out.replace(/\r?\n$/, "");
      return token ? token : null;
    }
    const accountId = stored.storedValue.replace(/^secret-service:/, "");
    const out = runner("secret-tool", ["lookup", "service", SERVICE, "account", accountId], "");
    const token = out.replace(/\r?\n$/, "");
    return token ? token : null;
  } catch {
    return null;
  }
}

/** Parse the config.json fields for one account into a StoredToken, if present. */
export function storedTokenFromEntry(entry: Record<string, unknown>): StoredToken | null {
  if (typeof entry.ig_access_token_dpapi === "string" && entry.ig_access_token_dpapi.trim()) {
    return { kind: "dpapi", storedValue: entry.ig_access_token_dpapi.trim() };
  }
  if (typeof entry.token_ref === "string") {
    if (entry.token_ref.startsWith("keychain:")) return { kind: "keychain", storedValue: entry.token_ref };
    if (entry.token_ref.startsWith("secret-service:")) return { kind: "secret-service", storedValue: entry.token_ref };
  }
  return null;
}

/**
 * Delete one stored token from the OS store (clean uninstall).
 * Keychain / Secret Service entries are removed via the OS CLI.
 * DPAPI has no store entry — the ciphertext lives in config.json,
 * so deleting the settings folder is the deletion; this is a no-op
 * success. Deliberately ignores BRIDGE_TOKEN_STORE=off: an entry
 * created earlier must still be removable during uninstall.
 * Returns false on failure (entry may remain — caller reports it).
 */
export function deleteStoredToken(stored: StoredToken): boolean {
  try {
    if (stored.kind === "dpapi") return true;
    if (stored.kind === "keychain") {
      const accountId = stored.storedValue.replace(/^keychain:/, "");
      if (!accountId) return false;
      runner("security", ["delete-generic-password", "-s", SERVICE, "-a", accountId], "");
      return true;
    }
    const accountId = stored.storedValue.replace(/^secret-service:/, "");
    if (!accountId) return false;
    runner("secret-tool", ["clear", "service", SERVICE, "account", accountId], "");
    return true;
  } catch {
    return false;
  }
}
