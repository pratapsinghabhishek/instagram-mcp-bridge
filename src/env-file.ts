/**
 * env-file.ts — upsert KEY=value lines in the bridge .env (0600).
 * Shared by --connect (first-account + ticket/refresh saving) and
 * temp-upload ticket refresh. Every other line is preserved.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir, ensureParentDir } from "./config.js";

export function envPath(): string {
  return join(configDir(), ".env");
}

export function upsertEnvFile(path: string, values: Record<string, string>): void {
  ensureParentDir(path);
  let lines: string[] = [];
  if (existsSync(path)) lines = readFileSync(path, "utf8").split("\n");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (m && m[1] in values) {
      out.push(`${m[1]}=${values[m[1]]}`);
      seen.add(m[1]);
    } else {
      out.push(line);
    }
  }
  for (const [k, v] of Object.entries(values)) if (!seen.has(k)) out.push(`${k}=${v}`);
  writeFileSync(path, out.join("\n").replace(/\n{3,}/g, "\n\n"), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows: best-effort */ }
}
