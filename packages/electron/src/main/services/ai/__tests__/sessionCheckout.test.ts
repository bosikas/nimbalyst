// @vitest-environment node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Worktree } from '../../WorktreeStore';
import { setWorktreeDefaultBaseProvider } from '../../worktreeBaseBranch';
import { resolveSessionCheckout } from '../sessionCheckout';

const state = vi.hoisted(() => ({
  rows: new Map<string, SessionData>(),
  worktrees: new Map<string, Worktree>(),
  repos: [] as string[],
  isolate: true,
  failAttach: false,
  create: vi.fn(),
}));

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    get: async (id: string) => state.rows.get(id),
    updateMetadata: async (id: string, updates: Partial<SessionData>) => {
      if (state.failAttach && updates.worktreeId) throw new Error('attach unavailable');
      const session = state.rows.get(id)!;
      state.rows.set(id, { ...session, ...updates, metadata: { ...session.metadata, ...updates.metadata } });
    },
  },
}));
vi.mock('../../../database/initialize', () => ({ getDatabase: () => ({}) }));
vi.mock('../../../utils/store', () => ({ getWorktreePolicy: () => ({ isolateNewTasks: state.isolate }) }));
vi.mock('../../../utils/workspaceIdentity', () => ({ sameWorkspaceIdentity: (a: string, b: string) => a === b }));
vi.mock('../../workspaceRepos', () => ({
  listWorkspaceRepos: () => state.repos,
  resolveRepoForFile: (_workspace: string, file: string) => state.repos.find(repo => file.startsWith(repo + path.sep)),
}));
vi.mock('../../WorktreeStore', () => ({ createWorktreeStore: () => ({
  get: async (id: string) => state.worktrees.get(id),
  list: async () => [...state.worktrees.values()],
}) }));
vi.mock('../../provisionWorktree', () => ({ provisionWorktree: state.create }));

let root: string;
let repo: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commit(cwd: string, message: string) {
  git(cwd, '-c', 'user.name=Checkout fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', message);
}

function session(id: string, provider: string, options: Partial<SessionData> = {}): SessionData {
  const row = { id, provider, workspacePath: repo, messages: [], createdAt: 1, updatedAt: 1, ...options };
  state.rows.set(id, row);
  return row;
}

beforeEach(async () => {
  state.rows.clear();
  state.worktrees.clear();
  state.isolate = true;
  state.failAttach = false;
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-checkout-')));
  repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'initial');
  state.repos = [repo];
  state.create.mockReset();
  state.create.mockImplementation(async (project, { name, baseBranch, sourceFolderPath }) => {
    const checkout = path.join(root, name);
    git(sourceFolderPath, 'worktree', 'add', '-q', '--no-track', '-b', 'worktree/' + name, checkout, baseBranch);
    const worktree = {
      id: name, name, path: checkout, branch: 'worktree/' + name,
      sourceFolderPath, projectPath: project, baseBranch, createdAt: 1,
    };
    state.worktrees.set(name, worktree);
    return { success: true, worktree };
  });
});

afterEach(async () => {
  setWorktreeDefaultBaseProvider(null);
  await fs.rm(root, { recursive: true, force: true });
});

describe('automatic session checkout', () => {
  it('fetches the latest remote main before pinning an automatic checkout', async () => {
    const upstream = path.join(root, 'upstream');
    git(root, 'clone', '-q', repo, upstream);
    git(repo, 'remote', 'add', 'origin', upstream);
    git(repo, 'fetch', '-q', 'origin');
    const original = git(repo, 'rev-parse', 'HEAD');
    commit(upstream, 'new main');
    const latest = git(upstream, 'rev-parse', 'HEAD');

    const checkout = await resolveSessionCheckout(session('task', 'openai-codex'), repo);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(latest);
    expect(state.rows.get('task')?.metadata?.automaticCheckout).toMatchObject({ base: latest });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(original);
  });

  it('respects a project configured to start on its current branch', async () => {
    git(repo, 'checkout', '-qb', 'feature');
    commit(repo, 'feature');
    setWorktreeDefaultBaseProvider(project => project === repo ? { mode: 'current-branch' } : undefined);

    const checkout = await resolveSessionCheckout(session('task', 'openai-codex'), repo);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'feature'));
  });

  it.each(['openai-codex', 'claude-code', 'mistral-vibe', 'antigravity-acp'])('shares one checkout between a %s task and its children', async provider => {
    const parent = session('parent', provider);
    const checkout = await resolveSessionCheckout(parent, repo);
    await fs.writeFile(path.join(checkout, 'untracked.txt'), 'parent edits');
    const child = session('child', 'mistral-vibe', { createdBySessionId: parent.id });
    await expect(resolveSessionCheckout(child, repo)).resolves.toBe(checkout);
    await expect(fs.readFile(path.join(child.worktreePath!, 'untracked.txt'), 'utf8')).resolves.toBe('parent edits');
    expect(state.create).toHaveBeenCalledOnce();
  });

  it('pins an existing Vibe conversation and a task started with isolation off', async () => {
    await expect(resolveSessionCheckout(session('existing', 'mistral-vibe', { providerSessionId: 'native' }), repo)).resolves.toBe(repo);
    state.isolate = false;
    await expect(resolveSessionCheckout(session('new', 'openai-codex'), repo)).resolves.toBe(repo);
    state.isolate = true;
    await expect(resolveSessionCheckout(state.rows.get('new')!, repo)).resolves.toBe(repo);
    expect(state.create).not.toHaveBeenCalled();
  });

  it('reuses the persisted checkout after attachment fails and blocks a missing worktree', async () => {
    const rootSession = session('task', 'openai-codex');
    state.failAttach = true;
    await expect(resolveSessionCheckout(rootSession, repo)).rejects.toThrow('attach unavailable');
    state.failAttach = false;
    const persisted = state.rows.get(rootSession.id)!;
    const reserved = git(repo, 'rev-parse', 'HEAD');
    commit(repo, 'later');
    const checkout = await resolveSessionCheckout(persisted, repo);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(reserved);
    expect(state.create).toHaveBeenCalledOnce();
    await fs.rm(checkout, { recursive: true });
    await expect(resolveSessionCheckout(persisted, repo)).rejects.toThrow('assigned worktree is unavailable');
  });
});
