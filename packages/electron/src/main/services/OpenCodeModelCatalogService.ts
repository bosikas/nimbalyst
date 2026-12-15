import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';

export interface OpenCodeModelCatalogIdentityOptions {
  enhancedPath: string;
  configPath: string;
  workspacePath?: string;
  xdgDataHome?: string;
  openCodeDbOverride?: string;
  configuredApiKey?: string | null;
  platform?: NodeJS.Platform;
  arch?: string;
  homedir?: string;
}

export function resolveOpenCodeDataDir(options?: {
  xdgDataHome?: string;
  homedir?: string;
}): string {
  const homedir = options?.homedir ?? os.homedir();
  const base = options?.xdgDataHome?.trim() || path.join(homedir, '.local', 'share');
  return path.join(base, 'opencode');
}

export function resolveOpenCodeDbPath(options?: {
  xdgDataHome?: string;
  homedir?: string;
  openCodeDbOverride?: string;
}): string | null {
  const override = (options?.openCodeDbOverride ?? process.env.OPENCODE_DB)?.trim();
  if (override === ':memory:') return null;
  const dataDir = resolveOpenCodeDataDir(options);
  return path.resolve(dataDir, override || 'opencode.db');
}

/**
 * Build an opaque cache identity without persisting credentials. The binary is
 * represented by its real path and stat tuple; auth/config inputs are hashed so
 * adding a provider credential or changing provider config invalidates the
 * cached catalog immediately.
 *
 * Includes both OpenCode 1's `auth.json` and OpenCode 2's SQLite `credential`
 * table metadata (without hashing session/message tables) so signing in on
 * either OpenCode generation invalidates the cached catalog immediately.
 */
export async function createOpenCodeModelCatalogCacheKey(
  options: OpenCodeModelCatalogIdentityOptions
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const homedir = options.homedir ?? os.homedir();
  const binaryPath = resolveOpenCodeExecutable(options.enhancedPath, platform);
  const dataDir = resolveOpenCodeDataDir({ xdgDataHome: options.xdgDataHome, homedir });
  const authPath = path.join(dataDir, 'auth.json');
  const dbPath = resolveOpenCodeDbPath({
    xdgDataHome: options.xdgDataHome,
    homedir,
    openCodeDbOverride: options.openCodeDbOverride,
  });

  const [binaryIdentity, authDigest, dbCredentialsDigest, configDigest] = await Promise.all([
    describeBinary(binaryPath),
    digestFile(authPath),
    Promise.resolve(digestOpenCodeDbCredentials(dbPath)),
    digestFile(options.configPath),
  ]);
  const settingsKeyDigest = options.configuredApiKey
    ? createHash('sha256').update(options.configuredApiKey).digest('hex')
    : 'missing';

  return `v3:${createHash('sha256')
    .update(
      JSON.stringify({
        platform,
        arch,
        binaryIdentity,
        authDigest,
        dbCredentialsDigest,
        configDigest,
        settingsKeyDigest,
        workspacePath: options.workspacePath
          ? path.resolve(options.workspacePath)
          : 'unscoped',
      })
    )
    .digest('hex')}`;
}

export function resolveOpenCodeExecutable(
  enhancedPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const executableNames =
    platform === 'win32'
      ? ['opencode.exe', 'opencode.cmd', 'opencode.bat', 'opencode']
      : ['opencode'];

  for (const entry of enhancedPath.split(path.delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!directory) continue;
    for (const executableName of executableNames) {
      const candidate = path.join(directory, executableName);
      if (fsSync.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function digestOpenCodeDbCredentials(dbPath: string | null): string {
  if (!dbPath || !fsSync.existsSync(dbPath)) return 'missing';
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare(
        'SELECT id, integration_id, active, time_updated FROM credential ORDER BY id ASC'
      )
      .all() as Array<{
        id?: unknown;
        integration_id?: unknown;
        active?: unknown;
        time_updated?: unknown;
      }>;
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  } catch {
    return 'unreadable';
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on readonly handle
    }
  }
}

async function describeBinary(binaryPath: string | null): Promise<string> {
  if (!binaryPath) return 'missing';
  try {
    const [realPath, stat] = await Promise.all([
      fs.realpath(binaryPath),
      fs.stat(binaryPath),
    ]);
    return `${realPath}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `unreadable:${binaryPath}`;
  }
}

async function digestFile(filePath: string): Promise<string> {
  try {
    const contents = await fs.readFile(filePath);
    return createHash('sha256').update(contents).digest('hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    return 'unreadable';
  }
}
