import log from 'electron-log/main';
import { getDatabase } from '../database/initialize';
import { gitRefWatcher } from '../file/GitRefWatcher';
import { isGitRepositoryInUse } from '../file/GitWatcherLifecycle';
import type { WorktreeCreateResult } from '../../shared/ipc/types';
import { FeatureUsageService, FEATURES } from './FeatureUsageService';
import { GitWorktreeService } from './GitWorktreeService';
import { createWorktreeStore } from './WorktreeStore';
import { AnalyticsService } from './analytics/AnalyticsService';
import { listReposForRoot, resolveDefaultRepo } from './workspaceRepos';

const logger = log.scope('WorktreeHandlers');
const gitWorktreeService = new GitWorktreeService();

export function resolveSourceRepo(workspacePath: string, sourceFolderPath?: string): string {
  return (sourceFolderPath ? listReposForRoot(sourceFolderPath)[0] : undefined)
    ?? resolveDefaultRepo(workspacePath)
    ?? workspacePath;
}

export interface ProvisionWorktreeOptions {
  name?: string;
  baseBranch?: string;
  sourceFolderPath?: string;
  watchWhenClosed?: boolean;
}

export async function provisionWorktree(
  workspacePath: string,
  options?: ProvisionWorktreeOptions,
): Promise<WorktreeCreateResult> {
  const startTime = Date.now();
  const MAX_RETRIES = 3;
  const name = options?.name;
  const baseBranch = options?.baseBranch;
  // The worktree's IDENTITY stays `workspacePath` (sessions, kanban and
  // trackers key off it) -- only the git operations move to this repo.
  const sourceRepo = resolveSourceRepo(workspacePath, options?.sourceFolderPath);

  // Retry loop for handling race conditions where concurrent requests pick the same name
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const timings: Record<string, number> = {};
    // Track created worktree for cleanup on DB insert failure
    let createdWorktree: { path: string; branch: string } | null = null;

    try {
      if (!workspacePath) {
        throw new Error('workspacePath is required');
      }

      logger.info('Creating worktree', { workspacePath, sourceRepo, name, baseBranch, attempt });

      // Get database early for de-duplication
      const db = getDatabase();
      if (!db) {
        throw new Error('Database not initialized');
      }

      const worktreeStore = createWorktreeStore(db);

      // If no custom name provided, generate a unique name using all three sources
      let finalName = name;
      if (!finalName) {
        // Gather existing names from all three sources in parallel
        const dedupeStartTime = Date.now();

        const [dbNames, filesystemNames, branchNames] = await Promise.all([
          worktreeStore.getAllNames(),
          Promise.resolve(gitWorktreeService.getExistingWorktreeDirectories(sourceRepo)),
          gitWorktreeService.getAllBranchNames(sourceRepo),
        ]);

        timings.deduplication = Date.now() - dedupeStartTime;

        // Combine all existing names into a single set
        const existingNames = new Set<string>();
        for (const dbName of dbNames) existingNames.add(dbName);
        for (const fsName of filesystemNames) existingNames.add(fsName);
        for (const branchName of branchNames) existingNames.add(branchName);

        logger.info('Gathered existing names for de-duplication', {
          dbCount: dbNames.size,
          filesystemCount: filesystemNames.size,
          branchCount: branchNames.size,
          totalUnique: existingNames.size,
          durationMs: timings.deduplication,
        });

        // Generate a unique name
        finalName = gitWorktreeService.generateUniqueWorktreeName(existingNames);
      }

      // Create the git worktree
      const gitCreateStartTime = Date.now();
      const created = await gitWorktreeService.createWorktree(sourceRepo, {
        name: finalName,
        baseBranch,
        // The project setting is keyed by the workspace, not the attached repo.
        settingsWorkspacePath: workspacePath,
      });
      // The service reports the repo it branched from as `projectPath`;
      // re-anchor to the workspace so identity stays on the primary root and
      // record the source repo separately.
      const worktree = {
        ...created,
        projectPath: workspacePath,
        sourceFolderPath: sourceRepo,
      };
      timings.gitWorktreeCreate = Date.now() - gitCreateStartTime;

      // Track the created worktree for potential cleanup
      createdWorktree = { path: worktree.path, branch: worktree.branch };

      // Store worktree metadata in database
      const dbInsertStartTime = Date.now();
      await worktreeStore.create(worktree);
      timings.dbInsert = Date.now() - dbInsertStartTime;

      // DB insert succeeded, clear cleanup tracking
      createdWorktree = null;

      // The project may have closed while Git created the worktree.
      if (options?.watchWhenClosed || isGitRepositoryInUse(worktree.path, new Set([workspacePath]))) {
        gitRefWatcher.start(worktree.path, undefined, workspacePath).catch((error) => {
          logger.error('Failed to start GitRefWatcher for worktree:', error);
        });
      }

      const totalDuration = Date.now() - startTime;
      logger.info('Worktree created successfully', {
        id: worktree.id,
        path: worktree.path,
        name: worktree.name,
        totalDurationMs: totalDuration,
        timings,
        attempts: attempt,
      });

      // Track worktree creation
      const analyticsService = AnalyticsService.getInstance();
      FeatureUsageService.getInstance().recordUsage(FEATURES.WORKTREE_CREATED);
      analyticsService.sendEvent('worktree_created', {
        duration_ms: totalDuration,
        retry_count: attempt - 1,
        // 'picker' for an explicit base; otherwise where the resolver took
        // the default from (project-setting, remote-default, current-branch,
        // fallback). 'default' predates the resolver.
        base_branch_source: baseBranch ? 'picker' : (worktree.baseBranchSource ?? 'default'),
      });

      return {
        success: true,
        worktree,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isCollisionError =
        errorMessage.includes('already exists') ||
        errorMessage.includes('branch') ||
        errorMessage.includes('fatal: A worktree');

      // Critical: Clean up orphaned git worktree if DB insert failed
      // This prevents database-git state inconsistency where a worktree exists on disk
      // but isn't tracked in the database
      if (createdWorktree) {
        logger.warn('DB insert failed after git worktree was created, cleaning up orphaned worktree', {
          worktreePath: createdWorktree.path,
        });
        try {
          await gitWorktreeService.deleteWorktree(createdWorktree.path, sourceRepo);
          logger.info('Successfully cleaned up orphaned worktree', { worktreePath: createdWorktree.path });
        } catch (cleanupError) {
          logger.error('Failed to clean up orphaned worktree - manual cleanup required', {
            worktreePath: createdWorktree.path,
            cleanupError,
          });
        }
      }

      // If this is a collision error and we haven't exhausted retries, try again with a new name
      // Only retry if no custom name was provided (race condition on auto-generated names)
      if (isCollisionError && attempt < MAX_RETRIES && !name) {
        logger.warn('Worktree creation failed due to name collision, retrying with new name', {
          attempt,
          maxRetries: MAX_RETRIES,
          errorMessage,
        });
        // Continue to next iteration
        continue;
      }

      // Final failure
      const totalDuration = Date.now() - startTime;
      logger.error('Failed to create worktree:', { error, durationMs: totalDuration, timings, attempt });

      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to create worktree',
      };
    }
  }

  // Should never reach here, but TypeScript needs a return
  return {
    success: false,
    error: 'Failed to create worktree after maximum retries',
  };
}
