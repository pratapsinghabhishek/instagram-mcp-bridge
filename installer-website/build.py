#!/usr/bin/env python3
"""Build dist/ig-mcp-bridge-standalone.html.

The standalone file is the same page with styles.css and app.js inlined,
so it can be opened by double-click, e-mailed, or dropped on any static host.

Run from this folder:  python3 build.py
"""
from pathlib import Path

root = Path(__file__).resolve().parent
html = (root / "index.html").read_text(encoding="utf-8")
css = (root / "styles.css").read_text(encoding="utf-8")
js = (root / "app.js").read_text(encoding="utf-8")

css_link = '<link rel="stylesheet" href="styles.css">'
js_tag = '<script src="app.js" defer></script>'
assert css_link in html, "styles.css link not found in index.html"
assert js_tag in html, "app.js script tag not found in index.html"
assert "</script>" not in js, "app.js must not contain a closing script tag"
assert "</style>" not in css, "styles.css must not contain a closing style tag"

html = html.replace(css_link, "<style>\n" + css + "\n</style>")
html = html.replace(js_tag, "<script>\n" + js + "\n</script>")

out = root / "dist" / "ig-mcp-bridge-standalone.html"
out.parent.mkdir(exist_ok=True)
out.write_text(html, encoding="utf-8")
print("wrote", out, f"({out.stat().st_size // 1024} KB)")
