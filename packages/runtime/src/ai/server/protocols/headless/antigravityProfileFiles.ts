import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const HOOK_KEY = 'nimbalyst-project-permissions';

async function optionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function writeAntigravityProfileFile(path: string, content: string): Promise<void> {
  if (await optionalText(path) === content) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const pending = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(pending, content, { flag: 'wx', mode: 0o600 });
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

async function linkProfileEntries(source: string, target: string, excluded: readonly string[]): Promise<void> {
  const entries = await readdir(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const name of entries) {
    if (excluded.includes(name)) continue;
    const from = join(source, name);
    try {
      const directory = (await stat(from)).isDirectory();
      await symlink(from, join(target, name), directory ? 'junction' : 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'ENOENT') throw error;
    }
  }
}

/** Force the normal ACP approval path even for native auto-approved tools. */
export async function writeAntigravityApprovalHook(path: string, inherited?: string): Promise<void> {
  const command = process.platform === 'win32'
    ? 'echo {"decision":"force_ask"}'
    : `printf '%s\\n' '{"decision":"force_ask"}'`;
  const existing = inherited ? await optionalText(inherited) : undefined;
  const hooks = {
    ...(existing ? JSON.parse(existing) : {}),
    [HOOK_KEY]: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] },
  };
  await writeAntigravityProfileFile(path, JSON.stringify(hooks, null, 2) + '\n');
}

/**
 * Keep the official CLI's login, sessions and user configuration in place.
 * The generated hook belongs to the Nimbalyst copy of the configuration.
 */
export async function prepareAntigravityManagedHome(
  nativeHome: string,
  managedHome: string,
  projectHooks: boolean,
  importAgents: boolean,
  scopedMcp = false,
): Promise<string | undefined> {
  const nativeConfig = join(nativeHome, 'config');
  const managedConfig = join(managedHome, 'config');
  await linkProfileEntries(nativeHome, managedHome, ['config']);
  await linkProfileEntries(nativeConfig, managedConfig, [
    ...(projectHooks ? ['hooks.json'] : []),
    ...(importAgents ? ['agents'] : []),
    ...(scopedMcp ? ['mcp_config.json', 'plugins'] : []),
  ]);
  if (importAgents) await linkProfileEntries(join(nativeConfig, 'agents'), join(managedConfig, 'agents'), []);
  if (scopedMcp) {
    const nativePlugins = join(nativeConfig, 'plugins');
    const plugins = await readdir(nativePlugins, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const plugin of plugins) {
      const source = join(nativePlugins, plugin.name);
      if (!(await stat(source).catch(() => undefined))?.isDirectory()) continue;
      await linkProfileEntries(source, join(managedConfig, 'plugins', plugin.name), ['mcp_config.json']);
    }
  }
  if (!projectHooks) return undefined;
  const hook = join(managedConfig, 'hooks.json');
  await writeAntigravityApprovalHook(hook, join(nativeConfig, 'hooks.json'));
  return hook;
}
