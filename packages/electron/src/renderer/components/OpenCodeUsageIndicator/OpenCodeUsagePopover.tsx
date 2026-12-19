/**
 * OpenCodeUsagePopover - Detailed OpenCode Go usage information popover
 *
 * Shows 5-hour rolling, weekly, and monthly OpenCode Go allowance meters
 * with pacing markers, limit ratios, reset times, weekly history, and inline sign-in.
 */

import { UsagePopoverPosition } from '../common/UsageRing';
import React, { useEffect, RefObject } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { limitRatio, formatLimitRatio, LIMIT_RATIO_EXPLANATION } from '../limitRatio';
import {
  openCodeUsageAtom,
  openCodeUsageRollingColorAtom,
  openCodeUsageWeeklyColorAtom,
  openCodeUsageMonthlyColorAtom,
  formatResetTime,
} from '../../store/atoms/openCodeUsageAtoms';
import { toggleGutterItemHiddenAtom } from '../../store/atoms/appSettings';
import { useFloatingMenu, FloatingPortal } from '../../hooks/useFloatingMenu';
import { WeeklyUsageHistory } from '../UsageHistory/WeeklyUsageHistory';
import { OpenCodeUsageSignIn } from './OpenCodeUsageSignIn';

interface OpenCodeUsagePopoverProps {
  accountAction?: React.ReactNode;
  canDisable?: boolean;
  canSignIn?: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}

interface UsageSectionProps {
  title: string;
  subtitle: string;
  utilization: number;
  resetsAt: string | null;
  color: 'green' | 'yellow' | 'red' | 'muted';
  windowDurationMs: number | null;
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function resolveMonthlyDurationMs(startsAt?: string | null, resetsAt?: string | null): number {
  if (startsAt && resetsAt) {
    const startMs = Date.parse(startsAt);
    const resetMs = Date.parse(resetsAt);
    if (Number.isFinite(startMs) && Number.isFinite(resetMs) && resetMs > startMs) {
      return resetMs - startMs;
    }
  }
  return THIRTY_DAYS_MS;
}

function calculateTimeElapsedPercent(resetsAt: string | null, windowDurationMs: number | null): number | null {
  if (!resetsAt || !Number.isFinite(windowDurationMs) || !windowDurationMs || windowDurationMs <= 0) return null;
  const resetTime = new Date(resetsAt).getTime();
  if (!Number.isFinite(resetTime)) return null;
  const now = Date.now();
  const windowStartTime = resetTime - windowDurationMs;
  const elapsedMs = now - windowStartTime;
  const percent = (elapsedMs / windowDurationMs) * 100;
  return Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
}

const UsageSection: React.FC<UsageSectionProps> = ({
  title,
  subtitle,
  utilization,
  resetsAt,
  color,
  windowDurationMs,
}) => {
  const colorClasses: Record<string, { text: string; bar: string }> = {
    green: { text: 'text-green-500', bar: 'bg-green-500' },
    yellow: { text: 'text-yellow-500', bar: 'bg-yellow-500' },
    red: { text: 'text-red-500', bar: 'bg-red-500' },
    muted: { text: 'text-nim-muted', bar: 'bg-nim-muted' },
  };

  const colors = colorClasses[color] || colorClasses.muted;
  const timeElapsedPercent = calculateTimeElapsedPercent(resetsAt, windowDurationMs);
  const remainingMs = resetsAt ? Date.parse(resetsAt) - Date.now() : NaN;
  const windowExpired = Number.isFinite(remainingMs) && remainingMs <= 0;
  const ratio = limitRatio(
    windowDurationMs !== null && Number.isFinite(remainingMs) && remainingMs > 0 && remainingMs <= windowDurationMs
      ? timeElapsedPercent
      : null,
    utilization,
  );
  const isOverPacing = timeElapsedPercent !== null && utilization > timeElapsedPercent;

  return (
    <div className="opencode-usage-section mb-3 last:mb-0">
      <div className="flex justify-between items-baseline gap-3 mb-1.5">
        <div className="min-w-0 text-[12px] leading-4 font-medium text-nim break-words">{title}</div>
        <div className={`shrink-0 text-[14px] leading-5 tabular-nums font-semibold ${colors.text}`}>
          {Math.round(utilization)}%
        </div>
      </div>
      <div className="relative h-1.5 bg-nim-tertiary rounded-full overflow-hidden mb-1.5">
        <div
          className={`h-full rounded-full transition-all duration-300 ${colors.bar}`}
          style={{ width: `${Math.min(utilization, 100)}%` }}
        />
        {timeElapsedPercent !== null && (
          <div
            className={`absolute top-0 h-full w-0.5 transition-all duration-300 ${isOverPacing ? 'bg-red-400' : 'bg-nim-text-muted'}`}
            style={{ left: `${timeElapsedPercent}%` }}
            title={`${Math.round(timeElapsedPercent)}% of window elapsed`}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] leading-4 text-nim-muted">
        <span>{subtitle}</span>
        <span className="flex items-center gap-1">
          <MaterialSymbol icon="schedule" size={12} className="shrink-0 opacity-70" />
          <span>
            {resetsAt
              ? `Resets in ${formatResetTime(resetsAt)}${timeElapsedPercent !== null && !windowExpired ? ` [${Math.round(timeElapsedPercent)}% passed]` : ''}`
              : 'Reset time unavailable'}
          </span>
        </span>
      </div>
      {!windowExpired && (
        <div className="text-[11px] text-nim-muted" title={LIMIT_RATIO_EXPLANATION}>
          Limit ratio: {formatLimitRatio(ratio)}
        </div>
      )}
    </div>
  );
};

export const OpenCodeUsagePopover: React.FC<OpenCodeUsagePopoverProps> = ({
  accountAction,
  canDisable = true,
  canSignIn = false,
  anchorRef,
  onClose,
  onRefresh,
}) => {
  const usage = useAtomValue(openCodeUsageAtom);
  const rollingColor = useAtomValue(openCodeUsageRollingColorAtom);
  const weeklyColor = useAtomValue(openCodeUsageWeeklyColorAtom);
  const monthlyColor = useAtomValue(openCodeUsageMonthlyColorAtom);
  const toggleGutterItemHidden = useSetAtom(toggleGutterItemHiddenAtom);
  const [isRefreshing, setIsRefreshing] = React.useState(false);

  const menu = useFloatingMenu({
    ...React.useContext(UsagePopoverPosition),
    open: true,
    onOpenChange: (open) => { if (!open) onClose(); },
  });

  useEffect(() => {
    if (anchorRef.current) {
      menu.refs.setReference(anchorRef.current);
    }
  }, [anchorRef, menu.refs]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setIsRefreshing(false);
    }
  };

  if (!usage) {
    return null;
  }

  const limitsAvailable = Boolean(usage.limitsAvailable);
  const needsSignIn = Boolean(usage.authRequired);
  const consoleUrl = usage.account?.consoleUrl || 'https://opencode.ai/console/go';
  const accountLabel = usage.account?.orgName || usage.account?.email;
  const monthlyDurationMs = resolveMonthlyDurationMs(usage.monthly.startsAt, usage.monthly.resetsAt);

  return (
    <FloatingPortal>
      <div
        ref={menu.refs.setFloating}
        style={menu.floatingStyles}
        {...menu.getFloatingProps()}
        className="opencode-usage-popover w-80 max-w-[calc(100vw-16px)] bg-nim-secondary border border-nim rounded-lg shadow-lg z-50 overflow-y-auto"
        data-testid="opencode-usage-popover"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-nim">
          <div className="flex items-center gap-2 min-w-0">
            <MaterialSymbol icon="terminal" size={18} className="text-sky-500 shrink-0" />
            <div className="min-w-0">
              <div className="text-[13px] leading-5 font-semibold text-nim truncate">OpenCode Go Usage</div>
              {accountLabel && (
                <div className="text-[11px] leading-3 text-nim-muted truncate">{accountLabel}</div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={handleRefresh}
              disabled={isRefreshing}
              className="p-1 rounded hover:bg-nim-tertiary text-nim-muted hover:text-nim transition-colors disabled:opacity-50"
              aria-label="Refresh usage"
            >
              <MaterialSymbol icon="refresh" size={14} className={isRefreshing ? 'animate-spin' : ''} />
            </button>
            <button
              onClick={onClose}
              className="p-1 rounded hover:bg-nim-tertiary text-nim-muted hover:text-nim transition-colors"
              aria-label="Close"
            >
              <MaterialSymbol icon="close" size={14} />
            </button>
          </div>
        </div>

        {/* Content */}
        <div className="px-4 py-3 select-text">
          {needsSignIn ? (
            accountAction ?? (canSignIn ? (
              <OpenCodeUsageSignIn onSignedIn={handleRefresh} />
            ) : (
              <div className="text-[13px] text-nim-muted">{usage.error || 'Sign in to OpenCode to view Go usage.'}</div>
            ))
          ) : usage.notSubscribed ? (
            <div className="space-y-2 text-[12px] text-nim-muted">
              <p>{usage.error || 'No active OpenCode Go subscription on this account.'}</p>
              {canDisable && (
                <button
                  type="button"
                  onClick={() => void window.electronAPI.openExternal(consoleUrl)}
                  className="inline-flex items-center gap-1 text-nim-accent hover:underline cursor-pointer"
                >
                  <MaterialSymbol icon="open_in_new" size={12} />
                  <span>Manage OpenCode Go subscription</span>
                </button>
              )}
            </div>
          ) : usage.error && !limitsAvailable ? (
            <div className="text-[13px] text-nim-error">{usage.error}</div>
          ) : (
            <>
              <UsageSection
                title="5-hour limit"
                subtitle="Rolling window"
                utilization={usage.rolling.utilization}
                resetsAt={usage.rolling.resetsAt}
                color={rollingColor}
                windowDurationMs={FIVE_HOURS_MS}
              />
              <UsageSection
                title="Weekly limit"
                subtitle="7-day allowance"
                utilization={usage.weekly.utilization}
                resetsAt={usage.weekly.resetsAt}
                color={weeklyColor}
                windowDurationMs={SEVEN_DAYS_MS}
              />
              <UsageSection
                title="Monthly limit"
                subtitle="Billing cycle"
                utilization={usage.monthly.utilization}
                resetsAt={usage.monthly.resetsAt}
                color={monthlyColor}
                windowDurationMs={monthlyDurationMs}
              />
            </>
          )}
        </div>

        <WeeklyUsageHistory history={usage.weeklyHistory} />

        {/* Footer */}
        <div className="px-4 py-2 border-t border-nim flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            {usage.lastUpdated ? (
              <span className="text-[11px] text-nim-faint">
                Updated {formatLastUpdated(usage.lastUpdated)}
              </span>
            ) : <span />}
            {canDisable && (
              <button
                onClick={() => {
                  toggleGutterItemHidden({ id: 'opencode-usage', hidden: true });
                  onClose();
                }}
                className="text-[11px] text-nim-muted hover:text-nim transition-colors cursor-pointer"
              >
                Disable
              </button>
            )}
          </div>
          {canDisable ? (
            <button
              onClick={() => void window.electronAPI.openExternal(consoleUrl)}
              className="flex items-center gap-1 text-[11px] text-nim-muted hover:text-nim transition-colors cursor-pointer"
            >
              <MaterialSymbol icon="open_in_new" size={12} />
              <span>OpenCode Go Console</span>
            </button>
          ) : (
            <a
              href={consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1 text-[11px] text-nim-muted hover:text-nim transition-colors"
            >
              <MaterialSymbol icon="open_in_new" size={12} />
              <span>OpenCode Go Console</span>
            </a>
          )}
        </div>
      </div>
    </FloatingPortal>
  );
};

function formatLastUpdated(timestamp: number): string {
  const diffSeconds = Math.floor((Date.now() - timestamp) / 1000);
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffSeconds < 60) return 'just now';
  if (diffMinutes < 60) return `${diffMinutes} minute${diffMinutes === 1 ? '' : 's'} ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
}
