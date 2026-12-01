// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({ app: { isPackaged: true, getVersion: () => '1' } }));
vi.mock('node:module', async original => ({
  ...await original<typeof import('node:module')>(),
  createRequire: () => (name: string) => {
    if (name !== 'original-fs') throw new Error(name);
    return fs;
  },
}));

const prior = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
afterEach(() => {
  if (prior) Object.defineProperty(process, 'resourcesPath', prior);
  else Reflect.deleteProperty(process, 'resourcesPath');
  vi.resetModules();
});

it('only attests the archive captured at startup and never adopts a later installation', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'awm-build-'));
  try {
    Object.defineProperty(process, 'resourcesPath', {value:dir, configurable:true});
    const {installedBuildKey, captureInstalledBuildAtStartup} = await import('../installedBuildKey');
    expect(await installedBuildKey()).toBeNull();
    const file = join(dir, 'app.asar');
    fs.writeFileSync(file, 'running');
    captureInstalledBuildAtStartup();
    const expected = 'nimbalyst@1+asar:' + createHash('sha256').update('running').digest('hex');
    expect(await installedBuildKey()).toBe(expected);
    fs.writeFileSync(file, 'replacement');
    captureInstalledBuildAtStartup();
    expect(await installedBuildKey()).toBe(expected);
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});
