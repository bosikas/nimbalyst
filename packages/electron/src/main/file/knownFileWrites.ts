import { createHash } from 'node:crypto';
import path from 'node:path';
const writes = new Map<string, { hash?: string; until: number }>();
// Keep markers alive through chokidar's write-stability delay.
const EDITOR_SAVE_TTL_MS = 2000;
export function contentFingerprint(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}
export function markKnownFileWrite(file: string, content?: string): void {
  const key = path.resolve(file);
  writes.delete(key);
  writes.set(key, {
    hash: content === undefined ? undefined : contentFingerprint(content),
    until: Date.now() + EDITOR_SAVE_TTL_MS,
  });
  if (writes.size > 1000) writes.delete(writes.keys().next().value!);
}
function recentWrite(file: string): { hash?: string; until: number } | undefined {
  const key = path.resolve(file),
    entry = writes.get(key);
  if (!entry) return;
  if (entry.until < Date.now()) {
    writes.delete(key);
    return;
  }
  return entry;
}

export function isRecentEditorSave(file: string): boolean {
  return recentWrite(file) !== undefined;
}

export function isKnownFileWrite(file: string, hash?: string): boolean {
  const entry = recentWrite(file);
  return entry !== undefined && (entry.hash === undefined || entry.hash === hash);
}
