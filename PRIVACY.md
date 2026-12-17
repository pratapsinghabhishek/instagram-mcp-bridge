# Privacy & data flow — Instagram Posting MCP Bridge

## Where data goes
| Data | Local PC | Relay server | Meta | Your AI provider |
|---|---|---|---|---|
| Instagram access token | Stored (OS credential store) | Passes through for seconds at one-click Connect only, never stored; pickup needs a server-generated code shown only on the callback page, typed into the app, never in a URL | Issued by Meta | Never sent (sanitized + field allowlists) |
| Captions/hashtags/media URL or file reference (web AI) | Yes | Processed in transit, not stored long-term | Sent to publish | Yes — you typed it there |
| Post list / insights | Yes | In transit for web AI | Source | Allowlisted fields only |
| Account username/id | Yes | In transit for web AI | Yes | Yes |

Local AIs (Codex, Claude Code, Cursor, local models) talk to the
bridge directly on your PC — no relay involved. Web AIs
(Claude.ai/ChatGPT/Gemini) reach the bridge through the relay
(`ig-bridge-backend.onrender.com`), which sees the MCP request and
response content in transit. "Not stored" does not mean "not seen in
transit" — if that matters for a post, use a local AI or the app's
post form.

## Retention & deletion
- Token/settings live only on your PC; uninstall deletes them by
  default (including credential-store entries) and disables web
  access server-side.
- Relay OAuth client records can be revoked in the app; disabling
  web access removes them.
- Temporary uploaded media auto-deletes (24h) and can be deleted
  earlier by the bridge after publishing.
- No analytics, ads, or crash reporting.

## Revoke access
Remove the app permission in Facebook Settings → Business
integrations (or Instagram Settings → Apps and websites), or
uninstall. Either stops all posting. The main Connect Instagram
route (Meta Unified Login) uses a system-user token that does not
expire on its own — revoking it as above is how you end access.

## Contact
pratapsinghabhishek301@gmail.com
