import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { app } from 'electron';

let build: Promise<string | null> | undefined;

export function captureInstalledBuildAtStartup(): void {
  if (build || !app.isPackaged) return;
  build = (async () => {
    const hash = createHash('sha256');
    const archive = join(process.resourcesPath, 'app.asar');
    const fs: typeof import('node:fs') = createRequire(archive)('original-fs');
    const fd = fs.openSync(archive, 'r');
    try {
      const start = fs.fstatSync(fd, { bigint: true });
      for await (const chunk of fs.createReadStream(archive, { fd, autoClose: false })) hash.update(chunk);
      const end = fs.statSync(archive, { bigint: true });
      if (start.dev !== end.dev || start.ino !== end.ino || start.ctimeNs !== end.ctimeNs || start.size !== end.size) return null;
      return 'nimbalyst@' + app.getVersion() + '+asar:' + hash.digest('hex');
    } finally { fs.closeSync(fd); }
  })().catch(() => null);
}

export async function installedBuildKey(): Promise<string | null> {
  return build ?? null;
}
