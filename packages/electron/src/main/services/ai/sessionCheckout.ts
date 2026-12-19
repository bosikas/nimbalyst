import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { isAgentProvider, type SessionData } from '@nimbalyst/runtime/ai/server/types';
import { getDatabase } from '../../database/initialize';
import { sameWorkspaceIdentity } from '../../utils/workspaceIdentity';
import { getWorktreePolicy } from '../../utils/store';
import { createWorktreeStore, type Worktree } from '../WorktreeStore';
import { simpleGitReadOnly } from '../gitReadOnly';
import { provisionWorktree } from '../provisionWorktree';
import { prefetchWorktreeBase } from '../worktreeBaseBranch';
import { listWorkspaceRepos, resolveRepoForFile } from '../workspaceRepos';

interface PendingCheckout {
  sourceRepo: string;
  base: string;
  name: string;
}

type Placement = 'current' | PendingCheckout;
const pending = new Map<string, Promise<Worktree | undefined>>();

async function gitCommonDir(directory: string): Promise<string> {
  const relative = await simpleGitReadOnly(directory).revparse(['--git-common-dir']);
  return realpath(path.resolve(directory, relative.trim()));
}

async function validateWorktree(worktree: Worktree | null | undefined, workspacePath: string): Promise<Worktree> {
  if (!worktree || worktree.isArchived || !sameWorkspaceIdentity(worktree.projectPath, workspacePath)) {
    throw new Error('The assigned worktree is missing, archived, or belongs to a different project.');
  }
  try {
    const source = worktree.sourceFolderPath ?? worktree.projectPath;
    const directory = await realpath(worktree.path);
    const git = simpleGitReadOnly(directory);
    const top = await git.revparse(['--show-toplevel']);
    const gitDir = await git.revparse(['--absolute-git-dir']);
    const commonDir = await gitCommonDir(directory);
    if (await realpath(top.trim()) === directory && await realpath(gitDir.trim()) !== commonDir
      && commonDir === await gitCommonDir(source)) {
      return worktree;
    }
  } catch {
    // Surface the checkout error with its registered path.
  }
  throw new Error(`The assigned worktree is unavailable at ${worktree.path}. Restore it before continuing.`);
}

function getWorktrees() {
  const db = getDatabase();
  if (!db) throw new Error('The worktree database is unavailable.');
  return createWorktreeStore(db);
}

function savePlacement(sessionId: string, placement: Placement, worktree?: Worktree) {
  return AISessionsRepository.updateMetadata(sessionId, {
    metadata: { automaticCheckout: placement },
    ...(worktree ? {
      worktreeId: worktree.id,
      worktreePath: worktree.path,
      worktreeProjectPath: worktree.projectPath,
    } : {}),
  });
}

function readPlacement(session: SessionData): Placement | undefined {
  const placement = session.metadata?.automaticCheckout;
  if (placement === 'current') return placement;
  if (placement && typeof placement === 'object' && 'sourceRepo' in placement && 'base' in placement && 'name' in placement
    && typeof placement.sourceRepo === 'string' && typeof placement.base === 'string' && typeof placement.name === 'string'
    && /^[a-f0-9]{40,64}$/.test(placement.base) && /^task-[a-f0-9-]{36}$/.test(placement.name)) {
    return { sourceRepo: placement.sourceRepo, base: placement.base, name: placement.name };
  }
  return undefined;
}

async function prepare(session: SessionData, workspacePath: string, filePath?: string): Promise<Worktree | undefined> {
  if (session.worktreeId) return validateWorktree(await getWorktrees().get(session.worktreeId), workspacePath);
  const known = readPlacement(session);
  if (known === 'current') return;
  if (!known && (
    !isAgentProvider(session.provider)
    || session.providerSessionId || session.branchedFromSessionId || session.messages.length > 0
    || (session.providerConfig && 'imported' in session.providerConfig && session.providerConfig.imported) || session.sessionType === 'blitz' || session.sessionType === 'voice'
  )) return;

  if (session.createdBySessionId) {
    const parent = await AISessionsRepository.get(session.createdBySessionId);
    if (parent?.worktreeId) {
      const worktree = await validateWorktree(await getWorktrees().get(parent.worktreeId), workspacePath);
      await savePlacement(session.id, 'current', worktree);
      return worktree;
    }
    await savePlacement(session.id, 'current');
    return;
  }

  if (!known && !getWorktreePolicy(workspacePath).isolateNewTasks) {
    await savePlacement(session.id, 'current');
    return;
  }

  const repos = listWorkspaceRepos(workspacePath);
  const sourceRepo = known?.sourceRepo ?? (filePath ? resolveRepoForFile(workspacePath, filePath) : undefined) ?? (repos.length === 1 ? repos[0] : undefined);
  if (!sourceRepo || (!known && !repos.includes(sourceRepo))) {
    await savePlacement(session.id, 'current');
    return;
  }
  if (!repos.includes(sourceRepo)) throw new Error('The selected repository is no longer available in this project.');
  let placement = known;
  if (!placement) {
    const { ref } = await prefetchWorktreeBase(sourceRepo, workspacePath);
    if (!ref) {
      await savePlacement(session.id, 'current');
      return;
    }
    const base = (await simpleGitReadOnly(sourceRepo).revparse(['--verify', `${ref}^{commit}`])).trim();
    placement = { sourceRepo, base, name: `task-${randomUUID()}` };
    await savePlacement(session.id, placement);
  }

  // The intent is saved before Git is invoked. A retry reuses only the exact
  // reserved name, repository and base. A branch without a store row requires
  // repair rather than silently making a second checkout.
  const stored = (await getWorktrees().list(workspacePath)).find(item => item.name === placement.name
    && item.sourceFolderPath === sourceRepo && item.baseBranch === placement.base);
  const expectedBranch = `refs/heads/worktree/${placement.name}`;
  if (!stored && await simpleGitReadOnly(sourceRepo).revparse(['--verify', expectedBranch]).catch(() => '')) {
    throw new Error('The task’s worktree was created without a saved assignment. Restore its registration before continuing.');
  }
  let worktree = stored;
  if (!worktree) {
    const result = await provisionWorktree(workspacePath, {
      sourceFolderPath: sourceRepo,
      baseBranch: placement.base,
      name: placement.name,
    });
    if (!result.success || !result.worktree) throw new Error(result.error ?? 'Could not create the task checkout.');
    worktree = result.worktree;
  }
  await validateWorktree(worktree, workspacePath);
  await savePlacement(session.id, placement, worktree);
  return worktree;
}

export async function resolveSessionCheckout(session: SessionData, workspacePath: string, filePath?: string): Promise<string> {
  const projectPath = session.workspacePath ?? workspacePath;
  let preparation = pending.get(session.id);
  if (!preparation) {
    preparation = prepare(session, projectPath, filePath).finally(() => pending.delete(session.id));
    pending.set(session.id, preparation);
  }
  const worktree = await preparation;
  if (worktree) {
    session.worktreeId = worktree.id;
    session.worktreePath = worktree.path;
    session.worktreeProjectPath = worktree.projectPath;
    return worktree.path;
  }
  return projectPath;
}
