# LinkedIn post — DRAFT v1 (do NOT post without Abhishek's approval)

> DRAFT ONLY. This file is a text draft for Abhishek to review.
> Nothing here has been posted anywhere. Post only after he reads
> it and says yes. Honest version: no claims about signing,
> notarisation, real-post testing, users, downloads, or stars —
> none of those exist yet.

---

I built a small tool that lets any AI post to Instagram for you.

It's called the Instagram Posting MCP Bridge. It runs on your own
PC as a tiny local server. You tell your AI "post this reel" — it
asks you Yes/No first, then posts it through Instagram's official
API. Reels, photos, stories, scheduling, insights. Your Instagram
token never leaves your PC.

v1.0.0 is out today as single-file downloads for Windows, Mac and
Linux — no install, no Node.js needed, just run the file. It's free
and open source (MIT).

One honest note, because I'm building in public: the files are
unsigned for now. A paid code-signing certificate costs $70-100 a
year and I'm an 18-year-old BTech 1st year student, so I went the
free route — self-signed certificate + GPG signatures + SHA-256
checksums, all published so you can verify every file yourself.
Windows will show a SmartScreen warning and macOS Gatekeeper will
ask you to right-click → Open. That's the trade-off until I can
afford the paid route.

Try it, break it, tell me what doesn't work. That's how v1.1 gets
better.

GitHub: https://github.com/pratapsinghabhishek/instagram-mcp-bridge
Website: https://pratapsinghabhishek.github.io/instagram-mcp-bridge/installer-website/dist/ig-mcp-bridge-standalone.html

#BuildInPublic #OpenSource #MCP #Instagram #StudentDeveloper

---

## Checklist before posting (for Abhishek)

- [ ] GitHub Release v1.0.0 is created and the 4 program files are
      uploaded (the links in this post 404 until then).
- [ ] The Linux program file has been run at least once and lists
      12 tools (currently built-not-run — see release-v1.0.0/MANIFEST.md).
- [ ] You are happy with the "unsigned for now" line above.
- [ ] Post from your own LinkedIn account, in your own words if you
      want to change anything.
