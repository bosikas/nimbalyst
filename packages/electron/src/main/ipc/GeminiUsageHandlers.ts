/**
 * IPC Handlers for Gemini Usage tracking
 */

import { logger } from '../utils/logger';
import { safeHandle } from '../utils/ipcRegistry';
import { geminiUsageService, GeminiUsageData } from '../services/GeminiUsageService';
import { AntigravityLogin } from '../services/AntigravityLogin';
import { ensureAntigravityAvailability, getCachedHeadlessAgentAvailability } from '../services/ai/headlessAgentAvailability';

const login = new AntigravityLogin();

export function registerGeminiUsageHandlers(): void {
  safeHandle('gemini-usage:sign-in', async (event) => {
    await ensureAntigravityAvailability();
    const { executablePath } = getCachedHeadlessAgentAvailability('antigravity-acp');
    if (!executablePath) throw new Error('Google Antigravity CLI is unavailable.');
    return login.start(event.sender.id, executablePath);
  });

  safeHandle('gemini-usage:complete-sign-in', async (event, id: string, code: string) => {
    await login.finish(event.sender.id, id, code);
    await ensureAntigravityAvailability(undefined, true);
    await geminiUsageService.refresh();
  });

  safeHandle('gemini-usage:get', async (): Promise<GeminiUsageData | null> => {
    try {
      const cached = geminiUsageService.getCachedUsage();
      if (cached) {
        return cached;
      }
      return await geminiUsageService.refresh();
    } catch (error) {
      logger.main.error('[GeminiUsageHandlers] Error getting usage:', error);
      return null;
    }
  });

  safeHandle('gemini-usage:refresh', async (): Promise<GeminiUsageData | null> => {
    try {
      return await geminiUsageService.refresh();
    } catch (error) {
      logger.main.error('[GeminiUsageHandlers] Error refreshing usage:', error);
      throw error;
    }
  });

  safeHandle('gemini-usage:activity', async (): Promise<void> => {
    try {
      await geminiUsageService.recordActivity();
    } catch (error) {
      logger.main.error('[GeminiUsageHandlers] Error recording activity:', error);
    }
  });

  logger.main.info('[GeminiUsageHandlers] Gemini usage IPC handlers registered');
}
