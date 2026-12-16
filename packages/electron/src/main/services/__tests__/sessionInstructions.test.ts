// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { snapshotSessionInstructions } from '../sessionInstructions';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'session-instructions-'));
  directories.push(dir);
  await writeFile(path.join(dir, 'reviewer.md'), 'Review changes. Never implement fixes.');
  return dir;
}

describe('session instruction selection at creation', () => {
  it.each(['openai-codex', 'opencode'])('snapshots development locations without a project folder for %s', async (provider) => {
    const snapshot = await snapshotSessionInstructions({
      instructionFile: 'builtin:nimbalyst-development',
      skipDefaultInstructions: true,
    }, undefined, provider);

    expect(snapshot.skipDefaultInstructions).toBe(true);
    expect(snapshot.instructionSnapshot?.path).toBe('builtin:nimbalyst-development');
    const content = snapshot.instructionSnapshot!.content;
    expect(content).toContain('`bosikas/nimbalyst`');
    expect(content).toContain('`bosikas/nimbalyst-extensions`');
    expect(content).toContain('~/Documents/nimbalyst');
    expect(content).toContain('~/Documents/code/nimbalyst-extensions/awm');
    expect(content).toContain('src/manager-ui/ManagerView.tsx');
    expect(snapshot.instructionSnapshot?.sha256).toBe(createHash('sha256').update(content).digest('hex'));
  });
  it('keeps existing defaults and never inherits a caller snapshot', async () => {
    expect(await snapshotSessionInstructions({ instructionSnapshot: { content: 'Parent profile' } } as any, '/unused', 'openai-codex')).toEqual({ skipDefaultInstructions: false, instructionSnapshot: null });
  });
  it.each(['openai-codex', 'claude-code', 'mistral-vibe', 'opencode'])('freezes a complete custom file with default exclusion for %s', async (provider) => {
    const dir = await fixture();
    const snapshot = await snapshotSessionInstructions({ instructionFile: 'reviewer.md', skipDefaultInstructions: true }, dir, provider);
    await writeFile(path.join(dir, 'reviewer.md'), 'Changed later');
    expect(snapshot.skipDefaultInstructions).toBe(true);
    expect(snapshot.instructionSnapshot?.content).toBe('Review changes. Never implement fixes.');
    expect(snapshot.instructionSnapshot?.path).toBe(await import('node:fs/promises').then(fs => fs.realpath(path.join(dir, 'reviewer.md'))));
    expect(snapshot.instructionSnapshot?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect((await snapshotSessionInstructions({ instructionFile: 'reviewer.md', skipDefaultInstructions: false }, dir, 'claude-code')).skipDefaultInstructions).toBe(false);
  });
  it('snapshots a selected profile for Antigravity ACP', async () => {
    const dir = await fixture();
    const snapshot = await snapshotSessionInstructions({ instructionFile: 'reviewer.md' }, dir, 'antigravity-acp');
    expect(snapshot.skipDefaultInstructions).toBe(false);
    expect(snapshot.instructionSnapshot?.content).toBe('Review changes. Never implement fixes.');
  });

  it('accepts rule exclusion with a frozen profile for Antigravity ACP', async () => {
    const dir = await fixture();
    await expect(snapshotSessionInstructions({ instructionFile: 'reviewer.md', skipDefaultInstructions: true }, dir, 'antigravity-acp'))
      .resolves.toMatchObject({ skipDefaultInstructions: true, instructionSnapshot: { content: 'Review changes. Never implement fixes.' } });
  });

  it('rejects unreadable files, directories, empty content and excessive UTF-8 bytes before creation', async () => {
    const dir = await fixture();
    await expect(snapshotSessionInstructions({ instructionFile: 'missing.md' }, dir, 'openai-codex')).rejects.toThrow();
    await expect(snapshotSessionInstructions({ instructionFile: dir }, dir, 'openai-codex')).rejects.toThrow();
    await writeFile(path.join(dir, 'empty.md'), '  ');
    await expect(snapshotSessionInstructions({ instructionFile: 'empty.md' }, dir, 'openai-codex')).rejects.toThrow(/empty/i);
    await writeFile(path.join(dir, 'large.md'), 'é'.repeat(12001));
    await expect(snapshotSessionInstructions({ instructionFile: 'large.md' }, dir, 'openai-codex')).rejects.toThrow(/24,000/);
  });
  it('fails explicitly for unsupported providers and invalid options', async () => {
    await expect(snapshotSessionInstructions({ skipDefaultInstructions: true }, '/unused', 'gemini')).rejects.toThrow(/support/i);
    await expect(snapshotSessionInstructions({ skipDefaultInstructions: 'false' } as any, '/unused', 'openai-codex')).rejects.toThrow(/boolean/);
    await expect(snapshotSessionInstructions({ instructionFile: 7 } as any, '/unused', 'openai-codex')).rejects.toThrow(/string/);
  });
});
