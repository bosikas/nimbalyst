import React, { useState, type ReactNode } from 'react';
import { formatDuration } from './deepDrill';

/** Folded instructions, so the idle games keep their controls above the fold in the narrow panel. */
export function IdleHelp({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="idle-game-help">
      <button type="button" aria-expanded={open} onClick={() => setOpen(current => !current)}>
        {open ? 'Hide help' : 'How to play'}
      </button>
      {open && <p className="arcade-help">{children}</p>}
    </div>
  );
}

/** One-line summary of what the game earned while the player was away. */
export function IdleAway({ seconds, earned, onDismiss }: { seconds: number; earned: string; onDismiss: () => void }) {
  const text = `Away ${formatDuration(seconds)}: ${earned}`;
  return (
    <div className="idle-game-away" role="note">
      <span title={text}>{text}</span>
      <button type="button" aria-label="Dismiss" onClick={onDismiss}>×</button>
    </div>
  );
}
