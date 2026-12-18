/**
 * open-url.ts — open a URL in the system browser.
 *
 * Windows must NOT go through `cmd /c start "" <url>`: Node only quotes
 * arguments containing spaces/quotes, so a URL with `&` (every OAuth
 * approval link: ?return_to=...&delivery_token=...) reaches cmd.exe
 * unquoted and cmd treats `&` as a command separator — the browser
 * opened a truncated URL and the backend answered bad_delivery_token
 * (live failure 2026-12-18). rundll32's FileProtocolHandler takes the
 * URL as a single argv with no shell in between, so `&`, `%` and other
 * metacharacters survive intact.
 */
import { execFile } from "node:child_process";

export function buildOpenCommand(
  platform: string,
  url: string,
): { file: string; argv: string[] } {
  if (platform === "win32") {
    return { file: "rundll32", argv: ["url.dll,FileProtocolHandler", url] };
  }
  if (platform === "darwin") return { file: "open", argv: [url] };
  return { file: "xdg-open", argv: [url] };
}

export function tryOpenUrl(url: string): void {
  const { file, argv } = buildOpenCommand(process.platform, url);
  execFile(file, argv, () => { /* printed/copied URL is the fallback */ });
}
