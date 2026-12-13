/**
 * setup.test.mjs — BYOA guided wizard (--setup) with fake input + fake
 * Meta API. No real token, no real Meta call.
 * Run after `npm run build`: node --test test/setup.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSetupWizard, completeSetup, explainGraphError, SETUP_PERMISSIONS, findInstagramAccounts } from "../dist/setup.js";

function fakeIO(answers) {
  const queue = [...answers];
  const lines = [];
  const prompts = [];
  return {
    lines,
    prompts,
    log: (m) => lines.push(m),
    question: async (prompt, opts) => {
      prompts.push({ prompt, masked: Boolean(opts?.masked) });
      if (queue.length === 0) throw new Error(`No scripted answer left for: ${prompt}`);
      return queue.shift();
    },
  };
}

function fakeMeta({ pages, failFirstToken = false } = {}) {
  const calls = [];
  const fetchFn = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
    const token = u.searchParams.get("access_token") ?? u.searchParams.get("fb_exchange_token");
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    if (failFirstToken && token === "SHORT_TOKEN") {
      return json({ error: { message: "Error validating access token: Session has expired", code: 190 } }, 400);
    }
    if (u.pathname.endsWith("/oauth/access_token")) {
      assert.equal(u.searchParams.get("client_id"), "12345");
      assert.equal(u.searchParams.get("client_secret"), "APP_SECRET");
      if (u.searchParams.get("code")) {
        assert.equal(u.searchParams.get("code"), "AUTH_CODE");
        assert.match(u.searchParams.get("redirect_uri"), /\/oauth\/callback$/);
        return json({ access_token: "SHORT_TOKEN", token_type: "bearer" });
      }
      return json({ access_token: "LONG_TOKEN", expires_in: 5184000 });
    }
    if (u.pathname.endsWith("/me/accounts")) {
      return json({ data: pages ?? [{ name: "My Page", instagram_business_account: { id: "17840001", username: "creator.one" } }] });
    }
    if (u.pathname.endsWith("/17840001/media")) return json({ data: [{ id: "m1" }] });
    if (u.pathname.endsWith("/17840001")) return json({ username: "creator.one", account_type: "CREATOR", media_count: 42 });
    if (u.pathname.endsWith("/17840002/media")) return json({ data: [] });
    if (u.pathname.endsWith("/17840002")) return json({ username: "creator.two", account_type: "BUSINESS", media_count: 3 });
    return json({ error: { message: "unknown path", code: 100 } }, 404);
  };
  return { fetchFn, calls };
}

function tmpPaths() {
  const home = mkdtempSync(join(tmpdir(), "ig-bridge-setup-"));
  return { envPath: join(home, ".env"), configPath: join(home, "config.json") };
}

test("wizard happy path: paste token + app id/secret -> long-lived, verified, saved, live", async () => {
  const io = fakeIO(["", "", "m", "SHORT_TOKEN", "12345", "APP_SECRET", ""]);
  const { fetchFn } = fakeMeta();
  const paths = tmpPaths();
  const r = await runSetupWizard({ io, fetchFn, ...paths });
  assert.equal(r.ok, true);
  assert.equal(r.username, "creator.one");
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg.accounts.length, 1);
  assert.equal(cfg.accounts[0].ig_access_token, "LONG_TOKEN");
  assert.equal(cfg.accounts[0].ig_user_id, "17840001");
  assert.ok(cfg.accounts[0].token_expires_at > Date.now());
  assert.equal(cfg.default_account_id, cfg.accounts[0].id);
  const env = readFileSync(paths.envPath, "utf8");
  assert.match(env, /IG_DRY_RUN=false/);
  assert.ok(!env.includes("LONG_TOKEN"), "token must not be in .env");
  assert.ok(!env.includes("APP_SECRET"), "secret must not be saved");
  const allText = io.lines.join("\n") + io.prompts.map((p) => p.prompt).join("\n");
  assert.ok(!allText.includes("SHORT_TOKEN") && !allText.includes("LONG_TOKEN") && !allText.includes("APP_SECRET"));
  // Token + secret prompts are masked.
  assert.ok(io.prompts.some((p) => p.masked && /token/i.test(p.prompt)));
  assert.ok(io.prompts.some((p) => p.masked && /secret/i.test(p.prompt)));
  // Wizard teaches the 5 permissions + trademark name rule.
  assert.ok(SETUP_PERMISSIONS.every((p) => allText.includes(p)));
  assert.match(allText, /Do NOT use the words Instagram/);
});

test("wizard without app id: uses pasted token as-is, warns about expiry", async () => {
  const io = fakeIO(["", "", "m", "PASTED_TOKEN", "", ""]);
  const { fetchFn } = fakeMeta();
  const paths = tmpPaths();
  const r = await runSetupWizard({ io, fetchFn, ...paths });
  assert.equal(r.ok, true);
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg.accounts[0].ig_access_token, "PASTED_TOKEN");
  assert.equal(cfg.accounts[0].token_expires_at, null);
  assert.match(io.lines.join("\n"), /may expire within hours\/days/);
});

test("expired token: plain fix shown, nothing saved, retry with fresh token works", async () => {
  const io = fakeIO(["", "", "m", "SHORT_TOKEN", "", "", "y", "FRESH_TOKEN", "", ""]);
  const { fetchFn } = fakeMeta({ failFirstToken: true });
  const paths = tmpPaths();
  const r = await runSetupWizard({ io, fetchFn, ...paths });
  assert.equal(r.ok, true);
  assert.match(io.lines.join("\n"), /token has expired/i);
  assert.match(io.lines.join("\n"), /Nothing was saved/);
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg.accounts[0].ig_access_token, "FRESH_TOKEN");
});

test("no IG account on Pages: Page-link fix, nothing saved, user can stop", async () => {
  const io = fakeIO(["", "", "m", "SOME_TOKEN", "", "", "n"]);
  const { fetchFn } = fakeMeta({ pages: [{ name: "Lonely Page" }] });
  const paths = tmpPaths();
  const r = await runSetupWizard({ io, fetchFn, ...paths });
  assert.equal(r.ok, false);
  assert.match(io.lines.join("\n"), /linked to a Facebook Page/);
  assert.equal(existsSync(paths.configPath), false);
});

test("multiple accounts: user picks, only that one saved", async () => {
  const pages = [
    { name: "Page A", instagram_business_account: { id: "17840001", username: "creator.one" } },
    { name: "Page B", instagram_business_account: { id: "17840002", username: "creator.two" } },
  ];
  const io = fakeIO(["", "", "m", "TOK", "", "", "2"]);
  const { fetchFn } = fakeMeta({ pages });
  const paths = tmpPaths();
  const r = await runSetupWizard({ io, fetchFn, ...paths });
  assert.equal(r.ok, true);
  assert.equal(r.username, "creator.two");
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg.accounts.length, 1);
  assert.equal(cfg.accounts[0].ig_user_id, "17840002");
});

test("re-run is idempotent: same account reconnects in place, other config preserved", async () => {
  const paths = tmpPaths();
  const { fetchFn } = fakeMeta();
  await runSetupWizard({ io: fakeIO(["", "", "m", "TOK1", "", ""]), fetchFn, ...paths });
  const cfg1 = JSON.parse(readFileSync(paths.configPath, "utf8"));
  cfg1.startup_mode = "auto_start";
  const { writeFileSync } = await import("node:fs");
  writeFileSync(paths.configPath, JSON.stringify(cfg1));
  const r2 = await runSetupWizard({ io: fakeIO(["", "", "m", "TOK2", "", ""]), fetchFn, ...paths });
  assert.equal(r2.ok, true);
  assert.equal(r2.reconnected, true);
  const cfg2 = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg2.accounts.length, 1);
  assert.equal(cfg2.accounts[0].ig_access_token, "TOK2");
  assert.equal(cfg2.startup_mode, "auto_start");
});

test("quit at step 1 saves nothing", async () => {
  const io = fakeIO(["q"]);
  const paths = tmpPaths();
  const r = await runSetupWizard({ io, fetchFn: fakeMeta().fetchFn, ...paths });
  assert.equal(r.ok, false);
  assert.equal(existsSync(paths.configPath), false);
});

test("explainGraphError: permission + account-type fixes are plain language", () => {
  assert.match(explainGraphError({ message: "Missing permission", code: 200, status: 403 }), /instagram_content_publish/);
  assert.match(explainGraphError({ message: "not a business account", status: 400 }), /Business or Creator/);
});

test("wizard OAuth path: app id/secret -> browser approval -> long-lived, verified, saved", async () => {
  const io = fakeIO(["", "", "", "12345", "APP_SECRET"]);
  const { fetchFn } = fakeMeta();
  const paths = tmpPaths();
  let opened = null;
  const r = await runSetupWizard({
    io, fetchFn, ...paths, oauthPort: 0,
    openUrl: (url) => {
      opened = url;
      const u = new URL(url);
      assert.equal(u.hostname, "www.facebook.com");
      assert.match(u.pathname, /\/dialog\/oauth$/);
      assert.equal(u.searchParams.get("client_id"), "12345");
      assert.equal(u.searchParams.get("scope"), SETUP_PERMISSIONS.join(","));
      const redirect = u.searchParams.get("redirect_uri");
      const state = u.searchParams.get("state");
      // Simulate Facebook redirecting back to the loopback listener.
      setTimeout(() => { fetch(`${redirect}?code=AUTH_CODE&state=${state}`); }, 20);
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.username, "creator.one");
  assert.ok(opened);
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg.accounts[0].ig_access_token, "LONG_TOKEN");
  assert.ok(cfg.accounts[0].token_expires_at > Date.now());
  const allText = io.lines.join("\n") + io.prompts.map((x) => x.prompt).join("\n");
  assert.ok(!allText.includes("APP_SECRET") && !allText.includes("LONG_TOKEN") && !allText.includes("AUTH_CODE"));
  assert.match(allText, /Valid OAuth Redirect URIs/);
  assert.match(allText, /http:\/\/localhost:18787\/oauth\/callback/);
});

test("wizard OAuth path: wrong state rejected, nothing saved", async () => {
  const io = fakeIO(["", "", "", "12345", "APP_SECRET", "n"]);
  const { fetchFn } = fakeMeta();
  const paths = tmpPaths();
  const r = await runSetupWizard({
    io, fetchFn, ...paths, oauthPort: 0,
    openUrl: (url) => {
      const redirect = new URL(url).searchParams.get("redirect_uri");
      setTimeout(() => { fetch(`${redirect}?code=AUTH_CODE&state=wrong-state-wrong-state-wrong-0000`); }, 20);
    },
  });
  assert.equal(r.ok, false);
  assert.match(io.lines.join("\n"), /Security check failed/);
  assert.equal(existsSync(paths.configPath), false);
});

test("findInstagramAccounts falls back to debug_token granular targets", async () => {
  const fetchFn = async (url) => {
    const u = new URL(url);
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    if (u.pathname.endsWith("/me/accounts")) return json({ data: [] }); // portfolio Page omitted
    if (u.pathname.endsWith("/debug_token")) {
      assert.equal(u.searchParams.get("access_token"), "12345|APP_SECRET");
      assert.equal(u.searchParams.get("input_token"), "USER_TOKEN");
      return json({ data: { granular_scopes: [{ scope: "pages_show_list", target_ids: ["555"] }] } });
    }
    if (u.pathname.endsWith("/555")) {
      return json({ id: "555", name: "Stud Plays", instagram_business_account: { id: "17840001", username: "creator.one" } });
    }
    return json({ error: { message: "unknown", code: 100 } }, 404);
  };
  const found = await findInstagramAccounts(fetchFn, "v21.0", "USER_TOKEN", { appId: "12345", appSecret: "APP_SECRET" });
  assert.equal(found.length, 1);
  assert.equal(found[0].igUserId, "17840001");
  assert.equal(found[0].pageName, "Stud Plays");
  // Without app credentials there is no debug_token fallback (manual paste).
  const none = await findInstagramAccounts(fetchFn, "v21.0", "USER_TOKEN");
  assert.equal(none.length, 0);
});

test("advanced paste with Instagram account ID: verifies directly, no Page discovery", async () => {
  // Portfolio Page omitted from /me/accounts, no app credentials —
  // the live 2026-12-13 fallback situation. ID from the fallback page.
  const { fetchFn, calls } = fakeMeta({ pages: [] });
  const paths = tmpPaths();
  const io = fakeIO(["", "", "m", "FALLBACK_TOKEN", "", "17840001"]);
  const r = await runSetupWizard({ io, fetchFn, ...paths });
  assert.equal(r.ok, true);
  assert.equal(r.username, "creator.one");
  assert.ok(!calls.some((c) => c.endsWith("/me/accounts")), "discovery skipped when ID given");
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"));
  assert.equal(cfg.accounts[0].ig_user_id, "17840001");
  assert.equal(cfg.accounts[0].ig_access_token, "FALLBACK_TOKEN");
  assert.ok(!io.lines.join("\n").includes("FALLBACK_TOKEN"));
});

test("completeSetup: non-numeric Instagram account ID rejected before any Meta call", async () => {
  const paths = tmpPaths();
  let called = false;
  const r = await completeSetup(
    { token: "SOME_TOKEN", igUserId: "@creator.one" },
    { fetchFn: async () => { called = true; throw new Error("must not be called"); }, ...paths },
  );
  assert.equal(r.ok, false);
  assert.match(r.error, /numbers only/);
  assert.equal(called, false);
  assert.equal(existsSync(paths.configPath), false);
});

test("completeSetup: direct ID with personal account is refused, nothing saved", async () => {
  const paths = tmpPaths();
  const fetchFn = async (url) => {
    const u = new URL(url);
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    if (u.pathname.endsWith("/17840009/media")) return json({ data: [] });
    if (u.pathname.endsWith("/17840009")) return json({ username: "personal.one", account_type: "PERSONAL", media_count: 1 });
    return json({ error: { message: "unknown", code: 100 } }, 404);
  };
  const r = await completeSetup({ token: "SOME_TOKEN", igUserId: "17840009" }, { fetchFn, ...paths });
  assert.equal(r.ok, false);
  assert.match(r.error, /not Business or Creator/);
  assert.equal(existsSync(paths.configPath), false);
});
