import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeSettingsEntries } from '../writeSettingsEntries';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'settings-writer-test-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

describe('background settings writer', () => {
  it('merges entries with the current file using private permissions', () => {
    const file = join(directory, 'feature-usage.json');
    writeFileSync(file, JSON.stringify({ installDate: 'existing', features: {} }));
    writeSettingsEntries(file, { features: { launch: { count: 2 } } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      installDate: 'existing', features: { launch: { count: 2 } },
    });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('preserves a pending legacy credential only while it is still on disk', () => {
    const file = join(directory, 'workspace-settings.json');
    const workspacePath = join(directory, 'project');
    const old = { workspacePath, aiProviderOverrides: { providers: { openai: { apiKey: 'legacy-test-key' } } } };
    const next = { workspacePath, lastUpdated: 5 };
    writeFileSync(file, JSON.stringify({ one: old, two: {} }));
    writeSettingsEntries(file, { one: next });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ one: { ...old, lastUpdated: 5 }, two: {} });

    writeFileSync(file, JSON.stringify({ one: next, two: {} }));
    expect(() => writeSettingsEntries(file, { one: old })).toThrow('secure storage');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ one: next, two: {} });
  });

  it('keeps damaged settings intact for recovery', () => {
    const file = join(directory, 'workspace-settings.json');
    writeFileSync(file, '{"unfinished":');
    expect(() => writeSettingsEntries(file, { one: {} })).toThrow('Invalid settings');
    expect(readFileSync(file, 'utf8')).toBe('{"unfinished":');
  });
});
