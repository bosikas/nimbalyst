/**
 * OpenCodeUsageIndicator - Circular progress indicator for OpenCode Go usage
 *
 * Displays the 5-hour rolling OpenCode Go allowance as a circular progress ring
 * in the navigation gutter and browser host rail. Clicking opens a popover with
 * 5-hour, weekly, and monthly meters plus inline sign-in when needed.
 */

import React, { useState, useRef, useCallback } from 'react';
import { useAtomValue } from 'jotai';
import {
  openCodeUsageAtom,
  openCodeUsageAvailableAtom,
  openCodeUsageRollingColorAtom,
  formatResetTime,
} from '../../store/atoms/openCodeUsageAtoms';
import { OpenCodeUsagePopover } from './OpenCodeUsagePopover';
import { refreshOpenCodeUsage } from '../../store/listeners/openCodeUsageListeners';

const RING_RADIUS = 12;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

interface OpenCodeUsageIndicatorProps {
  accountAction?: React.ReactNode;
  className?: string;
  onRefresh?: () => Promise<void>;
}

export const OpenCodeUsageIndicator: React.FC<OpenCodeUsageIndicatorProps> = ({
  accountAction,
  className,
  onRefresh,
}) => {
  const usage = useAtomValue(openCodeUsageAtom);
  const isAvailable = useAtomValue(openCodeUsageAvailableAtom);
  const rollingColor = useAtomValue(openCodeUsageRollingColorAtom);

  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const handleClick = useCallback(() => {
    setIsPopoverOpen((prev) => !prev);
  }, []);

  const handleRefresh = useCallback(async () => {
    if (onRefresh) {
      await onRefresh();
    } else {
      await refreshOpenCodeUsage();
    }
  }, [onRefresh]);

  if (!isAvailable) {
    return null;
  }

  const limitsAvailable = Boolean(usage?.limitsAvailable) && !usage?.error;
  const utilization = limitsAvailable ? usage?.rolling?.utilization ?? 0 : 0;
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - utilization / 100);

  const colorClasses: Record<string, string> = {
    green: 'stroke-green-500',
    yellow: 'stroke-yellow-500',
    red: 'stroke-red-500',
    muted: 'stroke-nim-muted',
  };

  const strokeColor = colorClasses[limitsAvailable ? rollingColor : 'muted'] || colorClasses.muted;

  const tooltipContent = usage?.authRequired
    ? 'OpenCode Go: Sign in required'
    : usage?.notSubscribed
      ? 'OpenCode Go: No active Go subscription'
      : usage?.error
        ? `OpenCode Go usage unavailable: ${usage.error}`
        : limitsAvailable && usage
          ? `OpenCode Go: ${Math.round(utilization)}% (resets ${formatResetTime(usage.rolling.resetsAt)})`
          : 'OpenCode Go usage unavailable';

  return (
    <div className={`opencode-usage-indicator relative ${className || ''}`}>
      <button
        ref={buttonRef}
        onClick={handleClick}
        title={tooltipContent}
        className="relative w-9 h-9 flex items-center justify-center bg-transparent border-none rounded-md cursor-pointer transition-all duration-150 p-0 hover:bg-nim-tertiary active:scale-95 focus-visible:outline-2 focus-visible:outline-[var(--nim-primary)] focus-visible:outline-offset-2"
        aria-label="OpenCode Go Usage"
        data-testid="opencode-usage-indicator"
      >
        <svg
          width="32"
          height="32"
          viewBox="0 0 32 32"
          className="transform -rotate-90"
        >
          <circle
            cx="16"
            cy="16"
            r={RING_RADIUS}
            fill="none"
            className="stroke-nim-tertiary"
            strokeWidth="3"
          />
          <circle
            cx="16"
            cy="16"
            r={RING_RADIUS}
            fill="none"
            className={strokeColor}
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={strokeDashoffset}
            style={{ transition: 'stroke-dashoffset 0.3s ease' }}
          />
        </svg>
        <span className="absolute inset-0 flex items-center justify-center text-[9px] font-semibold text-nim">
          {limitsAvailable ? `${Math.round(utilization)}%` : '--'}
        </span>
      </button>

      {isPopoverOpen && (
        <OpenCodeUsagePopover
          accountAction={accountAction}
          anchorRef={buttonRef}
          onClose={() => setIsPopoverOpen(false)}
          onRefresh={handleRefresh}
          canDisable={!onRefresh}
          canSignIn={!onRefresh}
        />
      )}
    </div>
  );
};
