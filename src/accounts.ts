/**
 * accounts.ts — multi-account selection for the bridge.
 *
 * THE RULE (from Abhishek, 2026-12-05): the user picks WHICH Instagram
 * account a post goes to. The AI must NEVER post one video to all of a
 * person's accounts. The account the user picks once becomes the
 * default; to change it, the user just tells their AI and the AI
 * switches it — but only after the user says Yes (confirm gate, exactly
 * like set_startup_mode in startup.ts).
 *
 * Storage: `config.json` holds an `accounts` array of
 *   { id, username, ig_user_id, ig_access_token }
 * plus `default_account_id`. `id` is a short slug the user/AI types
 * (e.g. "stud-playz"); `username` is the display name shown to the
 * user. Tokens live ONLY here (or in .env for the legacy single
 * account) — no tool ever accepts a raw token as a parameter, and no
 * tool output ever contains a token or a full IG user id.
 *
 * Backward compatibility: if config.json has no `accounts` list, the
 * single .env account (IG_USER_ID / IG_ACCESS_TOKEN) is used as the
 * one default account, resolved in memory. .env is never rewritten.
 *
 * How a second account gets IN here: ONLY via the OAuth flow, which
 * delivers the token to the local installer on loopback (see
 * backend/src/local-callback-listener.js) — the listener APPENDS the
 * new account to the `accounts` list in config.json (migrating a
 * legacy single .env account first), so the user never edits a file.
 * There is deliberately no add-account tool here, because a token-
 * accepting tool would let tokens be pasted in chat.
 *
 * Token expiry: accounts added via OAuth carry `token_expires_at`
 * (epoch ms, from Meta's expires_in). list_accounts turns it into
 * days remaining and flags tokens expiring within 7 days, so the AI
 * can warn the user to reconnect in time. Legacy .env accounts have
 * no known expiry — reported as unknown, never a fake number.
 *
 * Fresh reads: config.json is read fresh on every call (like
 * startup.ts), so a default switch made by set_default_account is
 * visible to the very next tool call in the same running bridge.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";

export interface Account {
  /** Short slug, e.g. "stud-playz". Typed by the user / AI. */
  id: string;
  /** Display name, e.g. "stud.playz". Shown to the user. */
  username: string;
  ig_user_id: string;
  ig_access_token: string;
  /** Epoch ms when the long-lived token expires (from Meta's expires_in). Null/unknown for legacy .env accounts. */
  token_expires_at?: number | null;
}

/** What list_accounts returns per account — never a token, never a full IG user id. */
export interface PublicAccount {
  id: string;
  username: string;
  is_default: boolean;
  /** Whole days until the token expires, or null when unknown (legacy .env account). Negative = already expired. */
  token_expires_in_days: number | null;
  /** True when the expiry is known and within 7 days (or already past) — time to reconnect. */
  token_expires_soon: boolean;
}

/** Days remaining until a token expires, from the stored absolute expiry. */
export function tokenExpiryInfo(account: Account): { days: number | null; soon: boolean } {
  const at = account.token_expires_at;
  if (typeof at !== "number" || !Number.isFinite(at)) return { days: null, soon: false };
  const days = Math.floor((at - Date.now()) / 86_400_000);
  return { days, soon: days <= 7 };
}

export const LEGACY_ACCOUNT_ID = "default";

function configPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "config.json");
}

function readConfigJson(): Record<string, unknown> {
  const p = configPath();
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function isValidAccountEntry(e: unknown): e is Account {
  if (!e || typeof e !== "object") return false;
  const a = e as Record<string, unknown>;
  return (
    typeof a.id === "string" &&
    a.id.trim().length > 0 &&
    typeof a.ig_user_id === "string" &&
    a.ig_user_id.trim().length > 0 &&
    typeof a.ig_access_token === "string" &&
    a.ig_access_token.trim().length > 0
  );
}

/**
 * All accounts the bridge knows about, fresh from config.json.
 * - config.json `accounts` (non-empty, valid entries) wins.
 * - Otherwise the single legacy .env account (IG_USER_ID +
 *   IG_ACCESS_TOKEN), resolved in memory, id "default".
 * - Otherwise [] (nothing configured yet).
 */
export function getAccounts(): Account[] {
  const raw = readConfigJson().accounts;
  if (Array.isArray(raw)) {
    const list = raw.filter(isValidAccountEntry).map((a) => ({
      id: a.id.trim(),
      username: typeof a.username === "string" && a.username.trim() ? a.username.trim() : a.id.trim(),
      ig_user_id: a.ig_user_id.trim(),
      ig_access_token: a.ig_access_token,
      token_expires_at:
        typeof a.token_expires_at === "number" && Number.isFinite(a.token_expires_at) ? Math.floor(a.token_expires_at) : null,
    }));
    if (list.length > 0) return list;
  }
  if (config.igUserId && config.igAccessToken) {
    return [{ id: LEGACY_ACCOUNT_ID, username: LEGACY_ACCOUNT_ID, ig_user_id: config.igUserId, ig_access_token: config.igAccessToken, token_expires_at: null }];
  }
  return [];
}

/** The effective default account id: the saved one if it exists, else the only account, else null. */
export function getDefaultAccountId(): string | null {
  const accounts = getAccounts();
  if (accounts.length === 0) return null;
  const saved = readConfigJson().default_account_id;
  if (typeof saved === "string" && accounts.some((a) => a.id === saved)) return saved;
  if (accounts.length === 1) return accounts[0].id;
  return null;
}

/** Safe public view of the accounts — for list_accounts output. */
export function listAccountsPublic(): PublicAccount[] {
  const def = getDefaultAccountId();
  return getAccounts().map((a) => {
    const exp = tokenExpiryInfo(a);
    return { id: a.id, username: a.username, is_default: a.id === def, token_expires_in_days: exp.days, token_expires_soon: exp.soon };
  });
}

/** { id, username } only — the only account info that may appear in tool outputs. */
export function publicAccount(a: Account): { id: string; username: string } {
  return { id: a.id, username: a.username };
}

export interface AccountResolution {
  ok: boolean;
  account?: Account;
  is_default?: boolean;
  error?: string;
}

/**
 * Resolve which account a call should use.
 * - ref given: match by id (exact) or username (case-insensitive).
 *   Unknown ref → ok:false with a clear error, and NO Instagram call
 *   must be made (callers check this before any validation that could
 *   lead to a call).
 * - ref omitted: the default account. No default (several accounts,
 *   none picked yet) → ok:false asking the user to pick one.
 * - no accounts at all → ok:false explaining how to connect one.
 */
export function resolveAccount(ref?: string): AccountResolution {
  const accounts = getAccounts();
  if (accounts.length === 0) {
    return {
      ok: false,
      error:
        "No Instagram account is connected to this bridge yet. Connect one with the one-click Instagram login " +
        "(the installer website walks through it), or set IG_USER_ID and IG_ACCESS_TOKEN in .env for a single account. " +
        "No Instagram call was made.",
    };
  }
  if (ref !== undefined && ref.trim() !== "") {
    const wanted = ref.trim();
    const found =
      accounts.find((a) => a.id === wanted) ??
      accounts.find((a) => a.username.toLowerCase() === wanted.toLowerCase());
    if (!found) {
      const known = accounts.map((a) => `${a.id} (@${a.username})`).join(", ");
      return {
        ok: false,
        error:
          `Unknown account "${wanted}". The accounts on this bridge are: ${known}. ` +
          `Use list_accounts to see them, or set_default_account to change the default. No Instagram call was made.`,
      };
    }
    return { ok: true, account: found, is_default: found.id === getDefaultAccountId() };
  }
  const def = getDefaultAccountId();
  if (!def) {
    const known = accounts.map((a) => `${a.id} (@${a.username})`).join(", ");
    return {
      ok: false,
      error:
        `No default account is set and this bridge has ${accounts.length} accounts (${known}). ` +
        `Tell your AI which account should be the default — e.g. "make @${accounts[0].username} the default" — ` +
        `and confirm when asked. Or pass "account" on this call to pick one just this once. No Instagram call was made.`,
    };
  }
  const found = accounts.find((a) => a.id === def);
  if (!found) {
    return { ok: false, error: `The saved default account "${def}" is no longer on this bridge. Use list_accounts to see the available accounts. No Instagram call was made.` };
  }
  return { ok: true, account: found, is_default: true };
}

/** Persist the default, keeping every other key in config.json untouched. */
export function saveDefaultAccountId(id: string): void {
  const cfg = readConfigJson();
  cfg.default_account_id = id;
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}

/** True when ANY account on this bridge could make a live Instagram call. Used for the HTTP fail-closed check. */
export function hasAnyLiveCredentials(): boolean {
  return getAccounts().length > 0;
}

/** True when a live Instagram call is allowed for this account. */
export function canCallLiveFor(account: Account): boolean {
  return !config.dryRun && Boolean(account.ig_user_id && account.ig_access_token);
}

/**
 * True when ANY account on this bridge could make a live Instagram
 * call right now. Used for the HTTP fail-closed check in index.ts:
 * with multi-account, live credentials can live in config.json
 * accounts while .env is empty, so the old .env-only check would
 * wrongly let HTTP mode start without a secret token.
 */
export function canCallLiveAny(): boolean {
  return !config.dryRun && hasAnyLiveCredentials();
}

export interface DefaultAccountChange {
  ok: boolean;
  switched: boolean;
  needs_confirmation: boolean;
  current_default: string | null;
  requested: string | null;
  requested_username?: string;
  already_default?: boolean;
  error?: string;
  instruction_for_ai?: string;
}

/**
 * The two-step gate the MCP tool uses — same shape as
 * requestStartupModeChange in startup.ts.
 * - confirm=false (or omitted): changes NOTHING, returns the exact
 *   Yes/No question the AI must ask the user.
 * - confirm=true: persists default_account_id to config.json.
 * - unknown account: ok:false, nothing changes.
 * - requested == current default + confirm=true: no-op success.
 */
export function requestDefaultAccountChange(accountRef: string, confirm: boolean): DefaultAccountChange {
  const resolved = resolveAccount(accountRef);
  if (!resolved.ok || !resolved.account) {
    return {
      ok: false,
      switched: false,
      needs_confirmation: false,
      current_default: getDefaultAccountId(),
      requested: accountRef,
      error: resolved.error ?? `Unknown account "${accountRef}".`,
    };
  }
  const account = resolved.account;
  const current = getDefaultAccountId();
  if (!confirm) {
    return {
      ok: true,
      switched: false,
      needs_confirmation: true,
      current_default: current,
      requested: account.id,
      requested_username: account.username,
      instruction_for_ai:
        `Ask the user first, exactly: "Do you want to make @${account.username} the default Instagram account for posting? ` +
        `From now on, every post without an account choice will go to @${account.username} instead of ` +
        `${current ? `the current default` : "having no default"}. ` +
        `You can still post to another account any time by naming it on that one post." ` +
        `Only if the user says Yes, call set_default_account again with the same account and confirm=true. ` +
        `If the user says No, do nothing and tell them the default stays as it is. Never call with confirm=true without that Yes.`,
    };
  }
  if (account.id === current) {
    return {
      ok: true,
      switched: false,
      needs_confirmation: false,
      current_default: current,
      requested: account.id,
      requested_username: account.username,
      already_default: true,
    };
  }
  saveDefaultAccountId(account.id);
  return {
    ok: true,
    switched: true,
    needs_confirmation: false,
    current_default: current,
    requested: account.id,
    requested_username: account.username,
  };
}
