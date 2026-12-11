import React from 'react';
import type { GitWorkingChanges } from '../../../main/ipc/GitHandlers';
import type { WindowTopBarGitStatus } from './WindowTopBar';

export type LoadChanges = (repoPath: string) => Promise<GitWorkingChanges>;

function fileRows(changes: GitWorkingChanges) {
  const rows = new Map<string, string>();
  const label = (code: string) => code === 'A' ? 'Added' : code === 'D' ? 'Deleted' : 'Modified';
  for (const { path } of changes.conflicted) rows.set(path, 'Conflict');
  for (const { path, status } of changes.staged) rows.set(path, label(status) + ' · staged');
  for (const { path, status } of changes.unstaged) {
    const staged = rows.get(path);
    const change = label(status);
    if (!staged) rows.set(path, change);
    else if (staged === change + ' · staged') rows.set(path, staged + ' + unstaged');
    else rows.set(path, staged + ' + ' + change + ' locally');
  }
  for (const { path } of changes.untracked) {
    const staged = rows.get(path);
    rows.set(path, staged ? staged + ' + untracked' : 'Untracked');
  }
  return Array.from(rows);
}

export function UncommittedFiles({ repoPath, loadChanges, snapshot }: {
  repoPath: string;
  loadChanges: LoadChanges;
  snapshot: WindowTopBarGitStatus;
}) {
  const [rows, setRows] = React.useState<ReturnType<typeof fileRows> | 'error' | null>(null);
  const [limit, setLimit] = React.useState(100);

  React.useEffect(() => {
    let cancelled = false;
    loadChanges(repoPath).then(fileRows).then(
      result => { if (!cancelled) setRows(result); },
      () => { if (!cancelled) setRows('error'); },
    );
    return () => { cancelled = true; };
  }, [repoPath, loadChanges, snapshot]);

  return (
    <div className="window-top-bar__changes flex-none border-b border-nim px-2 py-1 text-[11px]">
      {rows === null ? 'Loading files…' : rows === 'error' ? 'Could not load changed files' : (
        <>
          <div className="text-nim-muted">{rows.length} uncommitted {rows.length === 1 ? 'file' : 'files'}</div>
          <ul aria-label="Uncommitted files" className="m-0 p-0 list-none max-h-[min(32vh,240px)] overflow-y-auto select-text">
            {rows.slice(0, limit).map(([path, status]) => (
              <li key={path} className="flex items-baseline justify-between gap-3 py-1">
                <span className="text-nim whitespace-pre-wrap [overflow-wrap:anywhere]">{path}</span>
                <span className="text-nim-muted text-right shrink-0 max-w-[48%]">{status}</span>
              </li>
            ))}
          </ul>
          {rows.length > limit && (
            <button type="button" role="menuitem" className="text-nim-primary" onClick={() => setLimit(limit + 100)}>
              Show more files
            </button>
          )}
        </>
      )}
    </div>
  );
}
