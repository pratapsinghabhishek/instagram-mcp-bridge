/**
 * setup.ts — BYOA (Bring Your Own App) guided setup wizard (`--setup`).
 *
 * DECISION 2026-12-13 (hybrid route): one-click `--connect` works now
 * for app team / invited testers (Development mode); public access
 * waits for Meta App Review. Until then, other users create their OWN
 * Meta App and connect their OWN Instagram account. For your own account
 * Meta needs no App Review and no Business Verification (Standard
 * Access). This wizard walks a non-technical creator through it:
 *
 *   1. Instagram Business/Creator + Facebook Page check
 *   2. Create their Meta App (exact clicks, name rules)
 *   3. Add Instagram + Facebook Login products, paste ONE fixed
 *      localhost redirect URI (copy button in the GUI)
 *   4. Paste App ID + App Secret here (masked), click Connect
 *      Instagram: Facebook OAuth asks for the 6 permissions itself,
 *      approves Page+IG, and redirects the code to a loopback-only
 *      listener on this PC. No Graph API Explorer, no permission
 *      ticking, no token copy-paste. The secret is used once, in
 *      memory, never saved or printed.
 *      Manual token paste remains as an "Advanced" fallback.
 *   6. The wizard finds the Instagram account itself via
 *      GET /me/accounts (Page -> instagram_business_account), so the
 *      user never hunts for an IG user id. Several Pages -> pick one.
 *   7. Verify read-only (account + recent media), THEN save through
 *      the same upsert + token-store path as --connect (OS credential
 *      store, plain text only as fallback), live mode on.
 *
 * Safety: token/secret are never echoed, logged, or put in an error
 * message. Nothing is saved until verification succeeds. Re-running
 * is idempotent: same account reconnects in place, other accounts
 * and config keys are preserved.
 *
 * Honest limit: this uses the Facebook Login route
 * (graph.facebook.com), so a Facebook Page linked to the Instagram
 * account is required. The Instagram Login route
 * (instagram_business_*, no Page) is a different API path and is NOT
 * half-implemented here — noted in the wizard as future work.
 */
import { createInterface } from "node:readline";
import { createServer, type Server } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { configDir, config } from "./config.js";
import { upsertEnvFile } from "./env-file.js";
import { upsertAccount } from "./connect.js";
import { migratePlaintextTokens, setForceTokenMigration } from "./accounts.js";

export const SETUP_PERMISSIONS = [
  "instagram_basic",
  "instagram_content_publish",
  "instagram_manage_insights",
  "pages_read_engagement",
  "pages_show_list",
  "pages_manage_posts",
] as const;

export interface PromptIO {
  /** Ask a question; masked=true hides typed characters (token/secret). */
  question(prompt: string, opts?: { masked?: boolean }): Promise<string>;
  log(msg: string): void;
}

export interface SetupOptions {
  io?: PromptIO;
  fetchFn?: typeof fetch;
  envPath?: string;
  configPath?: string;
  apiVersion?: string;
  /** OAuth callback port (tests). Default OAUTH_CALLBACK_PORT. */
  oauthPort?: number;
  /** How the terminal wizard opens the OAuth URL (tests). */
  openUrl?: (url: string) => void;
  oauthTimeoutMs?: number;
}

export interface SetupResult {
  ok: boolean;
  username?: string;
  accountId?: string;
  reconnected?: boolean;
  error?: string;
}

interface GraphError {
  message: string;
  code?: number;
  subcode?: number;
  status: number;
}

/** Plain-language fix for a Graph API failure. Never includes the token. */
export function explainGraphError(err: GraphError): string {
  const m = err.message.toLowerCase();
  if (err.code === 190 || m.includes("session has expired") || m.includes("access token") && m.includes("expired")) {
    return "Your token has expired. Run setup again and click Connect Instagram to get a fresh one (about 60 days). If you pasted a token manually, copy the WHOLE token.";
  }
  if (err.code === 10 || err.code === 200 || m.includes("permission")) {
    return `A permission is missing. Run setup again, click Connect Instagram, and approve ALL permissions Facebook asks for (${SETUP_PERMISSIONS.join(", ")}), including your Page and Instagram account.`;
  }
  if (m.includes("not a business") || m.includes("creator") || m.includes("professional")) {
    return "Your Instagram account must be Business or Creator (personal accounts cannot post through the API). In the Instagram app: Settings -> Account type and tools -> Switch to professional account, then try again.";
  }
  if (err.status === 401 || err.status === 403) {
    return "Meta rejected the token. Most common causes: it expired, or a permission/Page was not approved. Run setup again and click Connect Instagram, approving your Page and Instagram account.";
  }
  return `Meta said: "${err.message}". Check the steps above once more — especially that the Instagram account is Business/Creator and linked to a Facebook Page — then generate a fresh token and try again.`;
}

async function graphGet(
  fetchFn: typeof fetch,
  apiVersion: string,
  path: string,
  token: string,
  params: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({ ...params, access_token: token });
  const res = await fetchFn(`https://graph.facebook.com/${apiVersion}${path}?${qs}`);
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok || json.error) {
    const e = (json.error ?? {}) as { message?: string; code?: number; error_subcode?: number };
    const err: GraphError = { message: e.message ?? `HTTP ${res.status}`, code: e.code, subcode: e.error_subcode, status: res.status };
    throw Object.assign(new Error(explainGraphError(err)), { graphError: err });
  }
  return json;
}

export interface FoundAccount {
  igUserId: string;
  username: string;
  pageName: string;
}

function foundFromPage(page: Record<string, unknown>): FoundAccount | null {
  const ig = page.instagram_business_account as { id?: string; username?: string } | undefined;
  if (!ig?.id) return null;
  return {
    igUserId: String(ig.id),
    username: ig.username ? String(ig.username) : String(ig.id),
    pageName: page.name ? String(page.name) : "(unnamed Page)",
  };
}

/**
 * Find Instagram accounts linked to the user's Facebook Pages.
 *
 * /me/accounts only enumerates Pages the person holds a direct role
 * on; a Page administered through a business portfolio can be absent
 * even when the approval granted it (live failure 2026-12-13 on the
 * one-click flow, same dialog here). When the app credentials are
 * available, fall back to debug_token granular_scopes target_ids —
 * the assets the user actually approved — and read those Pages (or
 * Instagram accounts) directly. Token/secret are never logged.
 */
export async function findInstagramAccounts(
  fetchFn: typeof fetch,
  apiVersion: string,
  token: string,
  appCreds?: { appId: string; appSecret: string },
): Promise<FoundAccount[]> {
  const json = await graphGet(fetchFn, apiVersion, "/me/accounts", token, {
    fields: "name,instagram_business_account{id,username}",
    limit: "100",
  });
  const data = Array.isArray(json.data) ? (json.data as Record<string, unknown>[]) : [];
  const found: FoundAccount[] = [];
  for (const page of data) {
    const f = foundFromPage(page);
    if (f) found.push(f);
  }
  if (found.length > 0 || !appCreds?.appId || !appCreds?.appSecret) return found;

  let targetIds: string[] = [];
  try {
    const dbg = await graphGet(fetchFn, apiVersion, "/debug_token", `${appCreds.appId}|${appCreds.appSecret}`, {
      input_token: token,
    });
    const granular = (dbg.data as Record<string, unknown> | undefined)?.granular_scopes;
    const seen = new Set<string>();
    for (const g of Array.isArray(granular) ? (granular as Record<string, unknown>[]) : []) {
      for (const id of Array.isArray(g.target_ids) ? g.target_ids : []) {
        const s = String(id);
        if (!seen.has(s)) { seen.add(s); targetIds.push(s); }
      }
    }
  } catch { return found; }

  for (const id of targetIds) {
    try {
      const page = await graphGet(fetchFn, apiVersion, `/${id}`, token, {
        fields: "name,instagram_business_account{id,username}",
      });
      const f = foundFromPage(page);
      if (f && !found.some((x) => x.igUserId === f.igUserId)) { found.push(f); continue; }
      if (f) continue;
    } catch { /* not a readable Page — try as an Instagram account */ }
    try {
      const acct = await graphGet(fetchFn, apiVersion, `/${id}`, token, {
        fields: "id,username,account_type",
      });
      const type = String(acct.account_type ?? "").toUpperCase();
      if (acct.id && (type === "BUSINESS" || type === "CREATOR" || type === "MEDIA_CREATOR")) {
        const igUserId = String(acct.id);
        if (!found.some((x) => x.igUserId === igUserId)) {
          found.push({
            igUserId,
            username: acct.username ? String(acct.username) : igUserId,
            pageName: "(approved Instagram account)",
          });
        }
      }
    } catch { /* not an Instagram account either — next candidate */ }
  }
  return found;
}

/** Exchange a short-lived user token for a ~60-day long-lived one. Secret never saved. */
export async function exchangeForLongLivedToken(
  fetchFn: typeof fetch,
  apiVersion: string,
  appId: string,
  appSecret: string,
  shortToken: string,
): Promise<{ token: string; expiresAt: number | null }> {
  const qs = new URLSearchParams({
    grant_type: "fb_exchange_token",
    client_id: appId,
    client_secret: appSecret,
    fb_exchange_token: shortToken,
  });
  const res = await fetchFn(`https://graph.facebook.com/${apiVersion}/oauth/access_token?${qs}`);
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok || json.error || typeof json.access_token !== "string") {
    const e = (json.error ?? {}) as { message?: string; code?: number };
    throw new Error(
      "Could not upgrade the token to a long-lived one. Check the App ID and App Secret are copied exactly " +
      `(App Dashboard -> App settings -> Basic). Meta said: "${e.message ?? `HTTP ${res.status}`}". ` +
      "You can also skip this step and use the token as-is — it will just expire sooner.",
    );
  }
  const expiresIn = Number(json.expires_in);
  return {
    token: json.access_token,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null,
  };
}

/** Read-only verification: account basics + one media list call. */
export async function verifyAccount(
  fetchFn: typeof fetch,
  apiVersion: string,
  igUserId: string,
  token: string,
): Promise<{ username: string; mediaCount: number | null; accountType: string | null }> {
  const acct = await graphGet(fetchFn, apiVersion, `/${igUserId}`, token, {
    fields: "username,account_type,media_count",
  });
  // A media read proves instagram_basic really works end-to-end.
  await graphGet(fetchFn, apiVersion, `/${igUserId}/media`, token, { fields: "id", limit: "1" });
  return {
    username: typeof acct.username === "string" ? acct.username : igUserId,
    mediaCount: typeof acct.media_count === "number" ? acct.media_count : null,
    accountType: typeof acct.account_type === "string" ? acct.account_type.toUpperCase() : null,
  };
}


/**
 * BYOA OAuth connect — the primary setup path.
 *
 * Redirect URI: a FIXED loopback address so the user pastes it into
 * their Meta App exactly once and it never changes between runs.
 * Facebook Login requires HTTPS redirect URIs for public domains but
 * makes an exception for http://localhost in development (the app is
 * in Development mode and only its owner, who has an app role, logs
 * in). Sources checked 2026-12-13:
 *  - https://vitnode.com/docs/dev/sso/facebook
 *    ("http://localhost is the exception Meta makes for development")
 *  - https://docs.owox.com/packages/connectors/src/sources/facebook-marketing/credentials/
 *    (localhost redirect URI + Facebook Login product instructions)
 * The callback listener binds 127.0.0.1 only, checks a random OAuth
 * `state` (CSRF), and lives only for the connect attempt. The App
 * Secret is held in memory for the code exchange, never saved,
 * logged, or returned to the browser.
 */
export const OAUTH_CALLBACK_PORT = 18787;
export const OAUTH_REDIRECT_URI = `http://localhost:${OAUTH_CALLBACK_PORT}/oauth/callback`;

export function oauthRedirectUri(port = OAUTH_CALLBACK_PORT): string {
  return `http://localhost:${port}/oauth/callback`;
}

export function buildFacebookOAuthUrl(appId: string, state: string, apiVersion: string, redirectUri = OAUTH_REDIRECT_URI): string {
  const qs = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    state,
    response_type: "code",
    scope: SETUP_PERMISSIONS.join(","),
  });
  return `https://www.facebook.com/${apiVersion}/dialog/oauth?${qs}`;
}

/** Exchange the OAuth code for a user token. Secret used once, in memory. */
export async function exchangeCodeForToken(
  fetchFn: typeof fetch, apiVersion: string, appId: string, appSecret: string,
  code: string, redirectUri = OAUTH_REDIRECT_URI,
): Promise<string> {
  const qs = new URLSearchParams({
    client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code,
  });
  const res = await fetchFn(`https://graph.facebook.com/${apiVersion}/oauth/access_token?${qs}`);
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok || json.error || typeof json.access_token !== "string") {
    const e = (json.error ?? {}) as { message?: string };
    throw new Error(
      "Facebook could not finish the connection. Check the App ID and App Secret are copied exactly " +
      `(App Dashboard -> App settings -> Basic), and that Valid OAuth Redirect URIs contains exactly: ${redirectUri} ` +
      `(Facebook Login -> Settings). Meta said: "${e.message ?? `HTTP ${res.status}`}". Nothing was saved.`,
    );
  }
  return json.access_token;
}

export interface OAuthListener {
  redirectUri: string;
  port: number;
  /** Resolves with the authorization code; rejects with a plain-language error. */
  waitForCode: Promise<string>;
  close: () => Promise<void>;
}

function stateOk(given: string | null, expected: string): boolean {
  if (!given || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

const CALLBACK_PAGE = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>` +
  `<style>body{font-family:system-ui,sans-serif;background:#0f0f14;color:#f2f2f5;display:grid;place-items:center;min-height:100vh;margin:0}` +
  `.card{background:#1a1a22;border:1px solid #2c2c38;border-radius:16px;padding:32px;max-width:440px;width:92%}</style></head>` +
  `<body><div class="card"><h2>${title}</h2><p>${body}</p></div></body></html>`;

/** Loopback-only OAuth callback listener for one connect attempt. */
export function startOAuthListener(opts: {
  state: string; port?: number; timeoutMs?: number;
}): Promise<OAuthListener> {
  const port = opts.port ?? OAUTH_CALLBACK_PORT;
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const waitForCode = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  // Avoid unhandled rejection if the caller abandons the attempt.
  waitForCode.catch(() => {});
  let settled = false;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const host = (req.headers.host ?? "").split(":")[0];
    if (host !== "localhost" && host !== "127.0.0.1") { res.writeHead(403); res.end("Local only."); return; }
    if (url.pathname !== "/oauth/callback") { res.writeHead(404); res.end("Not found."); return; }
    const fail = (msg: string) => {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(CALLBACK_PAGE("Connection did not finish", `${msg} You can close this tab and try again from the bridge dashboard.`));
      if (!settled) { settled = true; rejectCode(new Error(msg)); }
    };
    if (!stateOk(url.searchParams.get("state"), opts.state)) {
      return fail("Security check failed (state mismatch). Nothing was saved.");
    }
    const fbError = url.searchParams.get("error_description") || url.searchParams.get("error");
    if (fbError) {
      return fail(`Facebook said: "${fbError}". Make sure you approve your Page and Instagram account, then try again. Nothing was saved.`);
    }
    const code = url.searchParams.get("code");
    if (!code) return fail("Facebook did not send a connection code. Nothing was saved.");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(CALLBACK_PAGE("Approval received ✓", "Return to the bridge dashboard tab — it is finishing the connection now. You can close this tab."));
    if (!settled) { settled = true; resolveCode(code); }
  });
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCode(new Error("Timed out waiting for Facebook approval (10 minutes). Nothing was saved — click Connect Instagram to try again."));
    }
    void close();
  }, timeoutMs);
  timer.unref?.();
  async function close(): Promise<void> {
    clearTimeout(timer);
    await new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  }
  return new Promise<OAuthListener>((resolve, reject) => {
    server.once("error", (e: NodeJS.ErrnoException) => {
      reject(new Error(
        e.code === "EADDRINUSE"
          ? `Port ${port} is already in use on this PC, so the Facebook callback cannot start. Close the other bridge/dashboard window and try again.`
          : `Could not start the local callback listener: ${e.message}`,
      ));
    });
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const actual = typeof addr === "object" && addr ? addr.port : port;
      resolve({ redirectUri: oauthRedirectUri(actual), port: actual, waitForCode, close });
    });
  });
}

export interface OAuthSetupInput {
  appId: string;
  appSecret: string;
  code: string;
  redirectUri?: string;
  pickIndex?: number;
  chooseAccount?: (found: FoundAccount[]) => Promise<number | null>;
  log?: (msg: string) => void;
  /** Token already upgraded by the OAuth flow; carries its expiry. */
  preUpgradedExpiresAt?: number | null;
}

/**
 * OAuth connect core: code -> token -> ~60-day long-lived token ->
 * find + verify + save (shared completeSetup). On needsChoice the
 * long-lived token is returned to the CALLER in memory only
 * (`pendingToken`) so the GUI can finish the pick; it is never sent
 * to the browser.
 */
export async function completeOAuthSetup(
  input: OAuthSetupInput,
  opts: Omit<SetupOptions, "io"> = {},
): Promise<CompleteSetupResult & { pendingToken?: string }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const apiVersion = opts.apiVersion ?? config.igApiVersion;
  const redirectUri = input.redirectUri ?? OAUTH_REDIRECT_URI;
  const shortToken = await exchangeCodeForToken(fetchFn, apiVersion, input.appId, input.appSecret, input.code, redirectUri);
  let token = shortToken;
  let expiresAt: number | null = null;
  try {
    const up = await exchangeForLongLivedToken(fetchFn, apiVersion, input.appId, input.appSecret, shortToken);
    token = up.token;
    expiresAt = up.expiresAt;
  } catch {
    // Code exchange already proved the secret; a failed upgrade is
    // non-fatal — the short token still connects, it just expires sooner.
    input.log?.("Connected with a short-lived token (long-lived upgrade failed); re-run setup to refresh.");
  }
  const r = await completeSetup(
    { token, pickIndex: input.pickIndex, chooseAccount: input.chooseAccount, log: input.log, preUpgradedExpiresAt: expiresAt },
    opts,
  );
  return r.needsChoice ? { ...r, pendingToken: token } : r;
}

export function newOAuthState(): string {
  return randomBytes(24).toString("hex");
}

export function tryOpenUrl(url: string): void {
  const [file, argv] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] :
    process.platform === "darwin" ? ["open", [url]] :
    ["xdg-open", [url]];
  execFile(file as string, argv as string[], () => { /* printed URL is the fallback */ });
}

const STEP_TEXT = {
  intro: [
    "Instagram Posting MCP Bridge — guided setup (your own Meta App)",
    "================================================================",
    "",
    "This takes about 10-15 minutes the first time. You will create your",
    "OWN free Meta App and connect your OWN Instagram account. For your",
    "own account Meta needs no review and no business documents.",
    "",
    "Your token stays on this PC (OS secure store where possible).",
    "Never share it, never paste it in a chat — only in this window.",
    "You can stop any time with Ctrl+C and run --setup again later;",
    "nothing is saved until the final check passes.",
    "",
  ],
  step1: [
    "STEP 1 of 3 — Instagram account check (2 minutes)",
    "--------------------------------------------------",
    "Your Instagram account must be Business or Creator, and linked to a",
    "Facebook Page (Meta requirement for this route).",
    "  - Instagram app -> Settings -> Account type and tools ->",
    "    Switch to professional account (Creator is fine).",
    "  - Link it to a Facebook Page: Instagram app -> Edit profile ->",
    "    Page, or facebook.com -> your Page -> Settings -> Linked accounts.",
    "No Page yet? Create one free at facebook.com/pages/create.",
    "",
  ],
  step2: [
    "STEP 2 of 3 — Create your Meta App (5-10 minutes)",
    "---------------------------------------------------",
    "In your browser:",
    "  1. Go to developers.facebook.com and log in with Facebook.",
    "     First time? It asks you to register as a developer — accept,",
    "     verify your phone/email. That is normal and free.",
    "  2. My Apps -> Create App.",
    "  3. Use case: choose \"Other\". App type: Business. Next.",
    "  4. App name: anything of yours, e.g. \"My Posting Bridge\".",
    "     Do NOT use the words Instagram, Insta, Gram, Facebook, FB,",
    "     Meta or WhatsApp in the name — Meta rejects those.",
    "  5. Contact email: your email. Create app (password may be asked).",
    "  6. In the app dashboard: Add product -> Instagram -> Set up.",
    "  7. Add product -> Facebook Login -> Set up. Then open",
    "     Facebook Login -> Settings and paste this exact address into",
    "     \"Valid OAuth Redirect URIs\", then Save changes:",
    `       ${OAUTH_REDIRECT_URI}`,
    "     (This is a local address on your own PC — that is how Facebook",
    "     sends the approval back to the bridge. It never changes.)",
    "     Newer apps may only offer \"Facebook Login for Business\"",
    "     instead. If so, add that, create a configuration under",
    "     Facebook Login for Business -> Configurations (General,",
    "     user access token, Pages + Instagram accounts assets, the",
    "     6 permissions the bridge asks for), and paste the address",
    "     above into Facebook Login for Business -> Settings.",
    "     Honest note: this newer path is not yet verified end-to-end",
    "     on a fresh app — if Connect fails there, tell us what",
    "     Facebook showed instead of retrying blindly.",
    "  8. App settings -> Basic: note your App ID and App Secret",
    "",
  ],
  step3: [
    "STEP 3 of 3 — Connect Instagram (1 minute)",
    "-------------------------------------------",
    "Paste your App ID and App Secret below (App Dashboard -> App",
    "settings -> Basic). The secret is used once, in memory, and never",
    "saved. Your browser will open Facebook: approve your Page and",
    "Instagram account — Facebook asks for exactly the permissions the",
    "bridge needs. No token to copy, nothing to tick by hand.",
    "",
  ],
};

export interface CompleteSetupInput {
  token: string;
  appId?: string;
  appSecret?: string;
  /**
   * Optional Instagram account ID (Advanced token paste). When given,
   * discovery via /me/accounts is skipped and the token is verified
   * directly against this ID — needed when the Page is administered
   * through a business portfolio and /me/accounts omits it, and no app
   * credentials are available for the debug_token fallback. The
   * one-click fallback page already shows this ID next to the token.
   */
  igUserId?: string;
  /** Index into found accounts when several Pages have Instagram accounts. */
  pickIndex?: number;
  /** Continue with the short token if the long-lived upgrade fails. */
  allowUpgradeFailure?: boolean;
  /** Terminal wizard: ask the user whether to continue after upgrade failure. */
  confirmContinueAfterUpgradeError?: (message: string) => Promise<boolean>;
  /** Terminal wizard: let the user pick among several found accounts. */
  chooseAccount?: (found: FoundAccount[]) => Promise<number | null>;
  log?: (msg: string) => void;
  /** Token already upgraded by the OAuth flow; carries its expiry. */
  preUpgradedExpiresAt?: number | null;
}

export interface CompleteSetupResult extends SetupResult {
  needsChoice?: boolean;
  choices?: FoundAccount[];
  upgradeFailed?: boolean;
  upgraded?: boolean;
  expiresAt?: number | null;
  mediaCount?: number | null;
}

/**
 * Shared setup core used by BOTH the terminal wizard (--setup) and the
 * browser GUI. Exchange (optional) -> find account -> verify read-only
 * -> only then save. Nothing is saved on any failure. Token/secret are
 * never logged or returned.
 */
export async function completeSetup(
  input: CompleteSetupInput,
  opts: Omit<SetupOptions, "io"> = {},
): Promise<CompleteSetupResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const apiVersion = opts.apiVersion ?? config.igApiVersion;
  const envPath = opts.envPath ?? join(configDir(), ".env");
  const configPath = opts.configPath ?? join(configDir(), "config.json");
  const usingDefaultPaths = !opts.envPath && !opts.configPath;
  const log = input.log ?? (() => {});
  let token = input.token.trim();
  if (!token) return { ok: false, error: "No token pasted." };
  const directIgId = input.igUserId?.trim() ?? "";
  if (directIgId && !/^\d{5,25}$/.test(directIgId)) {
    return {
      ok: false,
      error: "The Instagram account ID must be numbers only (for example 17840000000000000). " +
        "Copy it exactly as shown, or leave the field empty and let the bridge find the account itself. Nothing was saved.",
    };
  }
  let expiresAt: number | null = input.preUpgradedExpiresAt ?? null;
  let upgraded = expiresAt !== null;

  if (input.appId?.trim() && input.appSecret?.trim()) {
    try {
      const up = await exchangeForLongLivedToken(fetchFn, apiVersion, input.appId.trim(), input.appSecret.trim(), token);
      token = up.token;
      expiresAt = up.expiresAt;
      upgraded = true;
      log("Token upgraded to long-lived (about 60 days).");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(msg);
      const cont = input.allowUpgradeFailure
        ? true
        : input.confirmContinueAfterUpgradeError
          ? await input.confirmContinueAfterUpgradeError(msg)
          : false;
      if (!cont) return { ok: false, upgradeFailed: true, error: msg };
    }
  }

  try {
    log("Checking with Meta (read-only)…");
    let chosen: FoundAccount;
    if (directIgId) {
      // Direct verify: the user supplied the ID (e.g. from the
      // one-click fallback page), so no Page discovery is needed.
      chosen = { igUserId: directIgId, username: directIgId, pageName: "(Instagram account ID you entered)" };
    } else {
      const found = await findInstagramAccounts(
        fetchFn, apiVersion, token,
        input.appId?.trim() && input.appSecret?.trim()
          ? { appId: input.appId.trim(), appSecret: input.appSecret.trim() }
          : undefined,
      );
      if (found.length === 0) {
        throw new Error(
          "No Instagram account was found on your Facebook Pages. Fixes: (1) Instagram must be Business/Creator, " +
          "(2) it must be linked to a Facebook Page you manage, (3) when generating the token, allow that Page + " +
          "Instagram account in the approval screen. If the Facebook tab showed your Instagram account ID next " +
          "to the token, paste that ID in the Instagram account ID field and try again. Then generate a fresh token.",
        );
      }
      chosen = found[0];
      if (found.length > 1) {
        let idx = input.pickIndex;
        if (idx === undefined && input.chooseAccount) idx = (await input.chooseAccount(found)) ?? undefined;
        if (idx === undefined) return { ok: false, needsChoice: true, choices: found, error: "More than one Instagram account found — pick one." };
        if (!Number.isInteger(idx) || idx < 0 || idx >= found.length) {
          throw new Error(`That choice is not a number between 1 and ${found.length}. Nothing saved — try again.`);
        }
        chosen = found[idx];
      }
    }
    const verified = await verifyAccount(fetchFn, apiVersion, chosen.igUserId, token);
    if (verified.accountType && !["BUSINESS", "CREATOR", "MEDIA_CREATOR"].includes(verified.accountType)) {
      throw new Error(
        "That Instagram account is not Business or Creator, so Meta will not let the bridge post to it. " +
        "In the Instagram app: Settings -> Account type and tools -> Switch to professional account, then try again. Nothing was saved.",
      );
    }
    log(`Verified: @${verified.username}${verified.mediaCount !== null ? ` (${verified.mediaCount} posts)` : ""} — read access works.`);
    const saved = upsertAccount(
      { envPath, configPath },
      { igUserId: chosen.igUserId, igUsername: verified.username, accessToken: token, expiresAt },
    );
    upsertEnvFile(envPath, { IG_USER_ID: chosen.igUserId, IG_DRY_RUN: "false" });
    log("Live mode on (posting follows your approval mode: ask by default, draft, or auto with your consent).");
    if (usingDefaultPaths) {
      setForceTokenMigration(true);
      for (const r of migratePlaintextTokens()) log(`Token storage (${r.account_id}): ${r.detail}`);
    }
    return {
      ok: true, username: verified.username, accountId: saved.id, reconnected: saved.reconnected,
      upgraded, expiresAt, mediaCount: verified.mediaCount,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function runSetupWizard(opts: SetupOptions = {}): Promise<SetupResult> {
  const io = opts.io ?? createTerminalIO();
  const log = (m = "") => io.log(m);
  const pressEnter = async (label: string) => {
    const a = await io.question(`${label} Press Enter when done (or type q to stop): `);
    return a.trim().toLowerCase() !== "q";
  };

  for (const line of STEP_TEXT.intro) log(line);
  for (const line of STEP_TEXT.step1) log(line);
  if (!(await pressEnter("Step 1 done?"))) return { ok: false, error: "Stopped by user at step 1. Run --setup again any time." };
  for (const line of STEP_TEXT.step2) log(line);
  if (!(await pressEnter("Step 2 done?"))) return { ok: false, error: "Stopped by user at step 2. Run --setup again any time." };
  for (const line of STEP_TEXT.step3) log(line);
  const mode = (await io.question(
    "Press Enter to connect with Facebook (recommended), or type m for advanced manual token paste: ",
  )).trim().toLowerCase();

  const chooseAccount = async (found: FoundAccount[]) => {
    log("Found more than one Instagram account:");
    found.forEach((f, i) => log(`  ${i + 1}. @${f.username} (Page: ${f.pageName})`));
    const pick = (await io.question(`Which one should this bridge post to? [1-${found.length}]: `)).trim();
    const idx = Number(pick) - 1;
    return Number.isInteger(idx) && idx >= 0 && idx < found.length ? idx : null;
  };
  const finish = (r: CompleteSetupResult): SetupResult => {
    log("");
    log(`Done! @${r.username} is connected${r.reconnected ? " (reconnected, token updated)" : ""}.`);
    if (r.expiresAt) log(`Token valid until about ${new Date(r.expiresAt).toISOString().slice(0, 10)} — run --setup again before then to refresh.`);
    else log("This token may expire within hours/days. Run --setup again and connect with Facebook for a ~60-day token.");
    log("Next: add the bridge to your AI's MCP config (run --status to see the block),");
    log("then tell your AI: \"list my Instagram posts\" as a first safe test.");
    log("Note: local VIDEO files upload directly to Meta — no extra setup.");
    log("Local IMAGES still need a public https URL (or IG_PUBLIC_BASE_URL).");
    return { ok: true, username: r.username, accountId: r.accountId, reconnected: r.reconnected };
  };

  if (mode !== "m") {
    // Primary path: Facebook OAuth, no token handling by the user.
    for (let attempt = 1; ; attempt++) {
      const appId = (await io.question("App ID: ")).trim();
      if (!appId) return { ok: false, error: "No App ID entered. Nothing was saved." };
      const appSecret = (await io.question("App Secret (hidden, used once, never saved): ", { masked: true })).trim();
      if (!appSecret) return { ok: false, error: "No App Secret entered. Nothing was saved." };
      const state = newOAuthState();
      let listener: OAuthListener;
      try {
        listener = await startOAuthListener({ state, port: opts.oauthPort, timeoutMs: opts.oauthTimeoutMs });
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      const authUrl = buildFacebookOAuthUrl(appId, state, opts.apiVersion ?? config.igApiVersion, listener.redirectUri);
      log("");
      log("Opening Facebook in your browser — approve your Page and Instagram account.");
      log(`If the browser does not open, paste this address into it:\n${authUrl}`);
      log(`(If Facebook shows a redirect error, check Facebook Login -> Settings -> Valid OAuth Redirect URIs contains exactly: ${listener.redirectUri})`);
      (opts.openUrl ?? tryOpenUrl)(authUrl);
      try {
        const code = await listener.waitForCode;
        const r = await completeOAuthSetup(
          { appId, appSecret, code, redirectUri: listener.redirectUri, chooseAccount, log },
          opts,
        );
        if (r.ok) return finish(r);
        log("");
        log(`That did not work: ${r.error}`);
        log("Nothing was saved.");
        if (attempt >= 5 || !(await retry(io))) return { ok: false, error: r.error };
      } catch (e) {
        log("");
        log(`That did not work: ${e instanceof Error ? e.message : String(e)}`);
        log("Nothing was saved.");
        if (attempt >= 5 || !(await retry(io))) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      } finally {
        await listener.close();
      }
      log("");
    }
  }

  // Advanced fallback: manual token paste (Graph API Explorer).
  log("Advanced: generate a token in Graph API Explorer");
  log("(developers.facebook.com/tools/explorer), select your app, tick");
  log(`ALL of: ${SETUP_PERMISSIONS.join(", ")},`);
  log("approve your Page + Instagram account, and copy the token.");
  log("If the Facebook tab already showed a token AND an Instagram");
  log("account ID, paste both below — the ID lets the bridge verify");
  log("directly, even if your Page is hidden inside a business portfolio.");
  log("");
  for (let attempt = 1; ; attempt++) {
    const pasted = (await io.question("Paste the access token (hidden as you type/paste): ", { masked: true })).trim();
    if (!pasted) {
      log("No token pasted — nothing saved. Run --setup again when you have it.");
      return { ok: false, error: "No token pasted." };
    }
    const appId = (await io.question("App ID (optional, for the ~60-day upgrade — Enter to skip): ")).trim();
    const appSecret = appId
      ? (await io.question("App Secret (hidden, used once, never saved): ", { masked: true })).trim()
      : "";
    const igUserId = (await io.question(
      "Instagram account ID (optional — only if the Facebook tab showed one; Enter to skip): ",
    )).trim();
    const r = await completeSetup(
      {
        token: pasted, appId, appSecret, igUserId: igUserId || undefined, log, chooseAccount,
        confirmContinueAfterUpgradeError: async () => {
          const cont = await io.question("Continue with the original token anyway? [y/N]: ");
          return cont.trim().toLowerCase() === "y";
        },
      },
      opts,
    );
    if (r.ok) return finish(r);
    log("");
    log(`That did not work: ${r.error}`);
    log("Nothing was saved.");
    if (attempt >= 5 || !(await retry(io))) {
      return { ok: false, error: r.upgradeFailed ? "Stopped after token upgrade failed." : r.error };
    }
    log("");
  }
}

async function retry(io: PromptIO): Promise<boolean> {
  const a = await io.question("Try again? [Y/n]: ");
  return a.trim().toLowerCase() !== "n";
}

/** Real terminal IO. Masked input uses raw mode on a TTY; falls back to plain readline. */
export function createTerminalIO(): PromptIO {
  return {
    log: (m) => console.log(m),
    question(prompt, opts) {
      if (opts?.masked && process.stdin.isTTY && process.stdout.isTTY) {
        return maskedQuestion(prompt);
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      return new Promise((resolve) => rl.question(prompt, (a) => { rl.close(); resolve(a); }));
    },
  };
}

function maskedQuestion(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") { // Ctrl+C
          stdin.setRawMode?.(false);
          process.stdout.write("\nStopped. Nothing was saved.\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
        } else if (ch >= " ") {
          value += ch;
          process.stdout.write("*");
        }
      }
    };
    stdin.on("data", onData);
  });
}
