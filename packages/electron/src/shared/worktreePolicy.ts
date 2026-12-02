export interface WorktreePolicy {
  isolateNewTasks: boolean;
  lockWriters: boolean;
  parallelReaders: boolean;
}

export const DEFAULT_WORKTREE_POLICY: Readonly<WorktreePolicy> = {
  isolateNewTasks: true,
  lockWriters: true,
  parallelReaders: true,
};
