import type { GitStatus } from '../store/atoms/gitOperations';

export function normalizeGitStatus(value: unknown): GitStatus | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<GitStatus>;
  if (
    typeof candidate.branch !== 'string'
    || candidate.branch.trim().length === 0
    || typeof candidate.ahead !== 'number'
    || typeof candidate.behind !== 'number'
    || typeof candidate.hasUncommitted !== 'boolean'
  ) {
    return null;
  }

  return {
    branch: candidate.branch.trim(),
    ahead: candidate.ahead,
    ...(typeof candidate.hasUpstream === 'boolean' ? { hasUpstream: candidate.hasUpstream } : {}),
    behind: candidate.behind,
    hasUncommitted: candidate.hasUncommitted,
    ...(typeof candidate.baseBranch === 'string' ? { baseBranch: candidate.baseBranch } : {}),
    ...(typeof candidate.isMerged === 'boolean' ? { isMerged: candidate.isMerged } : {}),
  };
}

/** One reader per selected repository. Dispose it before switching repositories. */
export function createGitStatusReader(
  read: () => Promise<unknown>,
  setGitStatus: (status: GitStatus | null) => void,
) {
  let cancelled = false;
  // Two orderings can regress the displayed counts: a `git:status` response
  // landing after a newer one, and a revisioned snapshot arriving out of
  // order. `generation` settles the first, `appliedRevision` the second.
  let generation = 0;
  let appliedGeneration = 0;
  let appliedRevision = -1;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const applySnapshot = (status: unknown, revision?: number) => {
    if (cancelled) return;
    if (revision !== undefined) {
      if (revision <= appliedRevision) return;
      appliedRevision = revision;
    }
    appliedGeneration = ++generation;
    setGitStatus(normalizeGitStatus(status));
  };

  const refreshGitStatus = async (canRetry = true) => {
    const requested = ++generation;
    try {
      const result = await read();
      if (cancelled || requested < appliedGeneration) return;
      appliedGeneration = requested;
      setGitStatus(normalizeGitStatus(result));
    } catch (error) {
      if (cancelled || requested < appliedGeneration) return;
      // A failed read says nothing about the branch. Keep the last snapshot
      // for this repo and retry once, including on initial window startup.
      if (canRetry) {
        clearTimeout(retry);
        retry = setTimeout(() => {
          if (requested >= appliedGeneration) void refreshGitStatus(false);
        }, 1000);
      } else {
        console.error('[App] Failed to refresh title-bar git status:', error);
      }
    }
  };

  return {
    applySnapshot,
    refreshGitStatus,
    dispose() {
      cancelled = true;
      clearTimeout(retry);
    },
  };
}
