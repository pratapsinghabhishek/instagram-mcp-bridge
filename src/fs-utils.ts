/**
 * fs-utils.ts — rename that survives cross-device moves.
 *
 * rename(2) fails with EXDEV when source and destination live on
 * different filesystems/drives (e.g. a temp file on C: moved to a
 * config folder on D:, or /tmp on tmpfs vs the app dir on disk).
 * Fall back to copy + unlink so the move still succeeds.
 */
import { copyFileSync, renameSync, unlinkSync } from "node:fs";

export function renameSyncWithFallback(
  src: string,
  dest: string,
  renameFn: (s: string, d: string) => void = renameSync,
): void {
  try {
    renameFn(src, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "EXDEV") throw e;
    copyFileSync(src, dest);
    unlinkSync(src);
  }
}
