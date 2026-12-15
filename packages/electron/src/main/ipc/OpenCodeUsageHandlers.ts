/**
 * IPC handlers for OpenCode Go usage tracking.
 */

import type { OpenCodeUsageData } from '../../shared/openCodeUsage';
import { safeHandle } from '../utils/ipcRegistry';
import { logger } from '../utils/logger';
import { openCodeUsageService } from '../services/OpenCodeUsageService';

export function registerOpenCodeUsageHandlers(): void {
  safeHandle('opencode-usage:get', async (): Promise<OpenCodeUsageData | null> => {
    try {
      const cached = openCodeUsageService.getCachedUsage();
      if (cached) return cached;
      return await openCodeUsageService.refresh();
    } catch (error) {
      logger.main.error('[OpenCodeUsageHandlers] Error getting usage:', error);
      return null;
    }
  });

  safeHandle('opencode-usage:refresh', async (): Promise<OpenCodeUsageData | null> => {
    try {
      return await openCodeUsageService.refresh();
    } catch (error) {
      logger.main.error('[OpenCodeUsageHandlers] Error refreshing usage:', error);
      throw error;
    }
  });

  safeHandle('opencode-usage:activity', async (): Promise<void> => {
    try {
      await openCodeUsageService.recordActivity();
    } catch (error) {
      logger.main.error('[OpenCodeUsageHandlers] Error recording activity:', error);
    }
  });

  logger.main.info('[OpenCodeUsageHandlers] OpenCode usage IPC handlers registered');
}
