# Instagram MCP Bridge — Installer Website Frontend Prompt (for Lovable / Google Flow / any AI)

Copy-paste this full prompt to the other AI. Ask it to build ONLY the frontend design/template, export the code. Logic stays ours locally.

---

## What to build

A professional installer website for **Instagram Posting MCP Bridge** — a small local software (Node.js MCP server) that lets any connected AI post Reels/Feed/Stories to Instagram via Meta Graph API, with user approval on every post.

Maker: Abhishek (GitHub: pratapsinghabhishek, Instagram: @stud.playz). Single student maker, budget ₹0. MIT licensed, free, open source.

## Design requirements

- NOT a single long scrollable page. Make it app-like:
  - Left sidebar navigation that switches views: Overview / Setup / Control / Trust / Help
  - One view visible at a time, plus a "View all sections" option
  - Mobile: sidebar becomes static, no sideways scroll, all links reachable
  - Hero with a Bridge Control Panel preview, honestly labelled "Example — not connected yet" (never show fake Connected status)
  - Small cards, selection cards, reveal animations with fallback (content must never stay hidden), professional look, clean spacing
  - Dark terminal command boxes with Copy buttons
  - Progress bar for wizard, Back/Continue buttons

## Sections to include (all of them)

1. **Hero**: What it is, how it works in 4 steps (wake → temporary local server → approval → post → auto-off after 5 min idle), MIT licensed pill, GitHub + Instagram links
2. **Download Wizard (5 steps)**:
   - Step 1: Select OS (Windows / macOS / Linux cards, auto-detected, changeable)
   - Step 2: Trust step — ONLY chosen OS instructions. Honest note: "This bridge is made by a single student, we don't have money for a certificate, so you have to do one step before download so your OS can trust and approve our software." Copy-paste terminal command that opens the trust window (Windows: certmgr.msc + PowerShell Import-Certificate; macOS: Keychain Access + security add-trusted-cert; Linux: GPG + sha256sum verify). Assurance: installer records every file/folder it creates, uninstall removes everything including bundled Node.
   - Step 3: Download installer for chosen OS — honestly labelled "Coming soon — signed installer not yet published", NOT a fake download button
   - Step 4: Connect Instagram in 5 steps, plus detailed 10-step Meta App walkthrough (developers.facebook.com login, My Apps → Create App, Other → Business, Instagram Graph API product, Page-Instagram link, Graph API Explorer token, permissions instagram_basic, instagram_content_publish, instagram_manage_insights, pages_show_list, me/accounts IG User ID, Access Token Tool 60-day long-lived token). Reassurance: no coding, no payment, ~10 min clicking. Notes: App can stay Development mode for own account, App Review only for other users, token refresh 2 min every ~60 days.
   - Step 5: Connect AI in 3 steps. Two choices: same-PC AI (Claude Code/Codex/VS Code) needs NO Tailscale; browser AI (ChatGPT) automatic setup — user work only 2 clicks: bridge window "Connect ChatGPT / Web AI", then browser sign-in + Allow once. Installer auto-installs Tailscale, finds private address, tests connection, shows green Connected preview. End with: "Your bridge is ready — thank you for cooperating" + recommended test: give AI a simple photo/video and say "Post this using the bridge MCP"
3. **Startup Mode Switch**: Any connected AI can switch anytime between Auto-start and On-demand. Show mood cards, copy-ready lines to say to AI, 4-step flow (AI request → set_startup_mode → PC Yes/No popup → security checks → instant flip, no reinstall). Tool is BUILT (10th tool in the bridge, confirm-gated — no silent switch).
4. **Control Panel preview**: Auto-start toggle preview, status "Example — not connected yet"
5. **Certificate section**: Free self-signed route with per-OS tabs, how maker signs, extra pre-install step, honest note trust only on PCs where step done, SmartScreen/Gatekeeper may still warn first. Paid cert cost is $70-100 (~₹6,300-9,000), NOT ₹700-1000.
6. **3 Ways to Learn**: (1) read page, (2) copy-paste AI prompt, (3) Instagram setup reel bubble linking to https://www.instagram.com/stud.playz (label "setup reel will be posted there" — do NOT fabricate a reel URL)
7. **Security**: Honest status — token stored in config file on PC only (NOT encrypted yet), signed installer NOT published yet, VirusTotal/Defender scan NOT done yet. All claims must be future/conditional ("will be signed", "will be scanned"), never present-tense false claims.
8. **Tools list**: 10 built tools — post_reel, post_feed_image, post_story, schedule_post, list_posts, get_post_insights, get_account_insights, update_post_settings, request_uninstall, set_startup_mode. Limits: Reels max 90 sec, 100 MB, 1080x1920, caption max 2200 chars, cover required. Caption edit after publishing NOT supported by Instagram Graph API (caption at post time IS supported).
9. **Uninstall**: 2-step flow — Step 1 Yes/No popup, Step 2 feedback + delete-token checkbox + final Uninstall button → "Thank you for using us"
10. **License**: Full MIT text, Copyright (c) 2026 Abhishek, Copy button. Allowed: use/copy/modify/share free. One rule: keep copyright + credit, cannot claim as own. Cost: ₹0 to set, ₹0 to use, no renewal.
11. **Terms & Privacy**: Six expandable parts, detailed but simple language.
12. **FAQ**: Is Meta App hard? Is Tailscale an app? License cost? Caption edit? 90 sec limit? etc.
13. **Maker section**: GitHub https://github.com/pratapsinghabhishek + Instagram @stud.playz links.

## Honesty rules (MUST follow)

- Never claim signed/notarised/scanned/Defender/VirusTotal as done — all are "will be" / "not yet published".
- Never claim installer is downloadable when it is Coming soon.
- Never claim a feature is built when it is Planned / next update.
- Never fabricate a reel URL, download link, certificate file, or scan report.
- Never disclose "Arena" anywhere.
- Token is stored in config file on PC only, NOT encrypted — do not claim encryption.

## Tech

- Static HTML/CSS/JS, no backend needed for template. Export full source code (HTML + CSS + JS) so we can use it locally.
- Responsive, accessible, no broken assets, no console errors.
- Keep it simple to read — nobody likes reading much text, but Terms and security in detail.

## Deliverable

Full frontend template code, exported, ready to replace our current installer website design. Keep all the content above, just make the design professional and app-like.
