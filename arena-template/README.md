# Instagram Posting MCP Bridge — installer website (front-end template)

Static HTML, CSS and JS. No backend, no build tools, no external fonts or images.

## Files

| File | What it is |
| --- | --- |
| `index.html` | All content and markup (13 sections) |
| `styles.css` | All styling, light and dark theme |
| `app.js` | Views, wizard, tabs, copy buttons, previews |
| `dist/ig-mcp-bridge-standalone.html` | The same page with CSS and JS inlined (one file) |
| `build.py` | Rebuilds the standalone file after you edit the three source files |

## Run it

- Double-click `index.html`, or
- double-click `dist/ig-mcp-bridge-standalone.html`, or
- serve this folder: `python3 -m http.server 8080` and open `http://localhost:8080`

After editing `index.html`, `styles.css` or `app.js`, run `python3 build.py` to refresh the standalone file.

## How the page is organised

- Left sidebar switches between five views: **Overview, Setup, Control, Trust, Help**. One view is visible at a time.
- **View all sections** shows all 13 sections on one page, in order, with a chip index at the top.
- On phones the sidebar becomes a normal block at the top; nothing scrolls sideways.

| # | Section | View |
| --- | --- | --- |
| 1 | Hero: what it is, 4 steps, status today | Overview |
| 2 | Download wizard (5 steps) | Setup |
| 3 | Startup mode switch | Control |
| 4 | Control panel preview | Control |
| 5 | Certificate | Trust |
| 6 | 3 ways to learn | Help |
| 7 | Security | Trust |
| 8 | Tools list | Overview |
| 9 | Uninstall | Trust |
| 10 | License (full MIT text) | Trust |
| 11 | Terms and privacy (6 parts) | Trust |
| 12 | FAQ | Help |
| 13 | Maker | Overview |

## Changelog — 2026-12-03 (template confirmed as final frontend)

- **`set_startup_mode` is now Built, not Planned.** The bridge has 10 tools
  (verified with `node dist/index.js --list-tools` in the bridge folder).
  Updated everywhere: hero status card ("Bridge with 10 tools"), Tools list
  ("10 built tools"), Startup mode section, and the FAQ answer. All
  "ships in the next bridge update" wording for this tool is removed.
- **False-claim audit passed.** No new false claims found. Kept honest:
  installer still "Coming soon" (no download button), signing/scans still
  "Will be" (future/conditional only), token still "stored locally, not
  encrypted", control panel still "Example — not connected yet", setup reel
  still links to the Instagram profile only (no fabricated reel URL).
- **Design hardening.** Top bar now wraps on narrow screens instead of
  squeezing the badge and icons. Wizard, sidebar views, copy buttons,
  theme toggle and reveal animations were checked and left as-is — they
  already had mobile breakpoints, no-JS fallbacks and a reveal failsafe.
- **Rebuilt standalone** with `python3 build.py` — `dist/` matches source.

## Launch readiness (frontend only)

| Item | Status |
| --- | --- |
| Page content honest (no signed/scanned/encrypted claims) | Done |
| `set_startup_mode` shown as Built, 10 tools | Done |
| Mobile layout, no sideways scroll | Done (checked CSS breakpoints; topbar wrap fixed) |
| Standalone file rebuilt and verified | Done |
| Signed installer published | **Not done** — blocks real launch |
| Code signing certificate | **Not done** — self-signed route is the interim plan |
| VirusTotal / Defender scans | **Not done** — run after signing |
| Token encryption at rest | **Not done** — token still plain text in config file |
| Real Instagram post test | **Not done** — needs Meta App + token on a PC + public media URL |
| Setup reel posted | **Not done** — bubble links to @stud.playz profile only |

## Things to update when the project moves forward

The page is written to be honest about what exists today. When something changes, update the text and the badge next to it.

- **Installer published:** step 3 of the wizard, the "Installer not published yet" badge in the top bar, the sidebar status, the hero status card, the Security section and the FAQ answer.
- **Certificate file published:** replace the placeholder names `bridge-cert.cer`, `bridge-signing-key.asc`, `SHA256SUMS` in step 2 with the real file names, and remove the placeholder hints.
- **Scans done:** the two "Will be scanned" rows in Security become "Scanned" with a link to the report.
- **Token encryption added:** update the Security row and Terms part 2.
- **Setup reel posted:** in "3 ways to learn", replace the "will be posted there" label with the real reel link.

## Note on localStorage

`app.js` uses `localStorage` only to remember the theme and the chosen OS
on the visitor's own browser. That is fine for this standalone file opened
in a browser, but it means the page does **not** render as a Muse chat
widget — open it as a file or serve it over HTTP instead.

## Rules the page follows

- Nothing claims to be signed, notarised or scanned until it is.
- There is no download button while the installer is unpublished.
- The control panel is always labelled "Example — not connected yet".
- The access token is described as stored on the PC in a config file, not encrypted.
- The setup reel has no invented link; it points to the Instagram profile.
