/**
 * IPC handlers for OpenCode & OpenCode Go authentication.
 */

import { safeHandle } from '../utils/ipcRegistry';
import { logger } from '../utils/logger';
import { systemShell } from '../utils/systemShell';
import { openCodeAuthService } from '../services/OpenCodeAuthService';
import type {
  OpenCodeAuthStatus,
  OpenCodeDeviceLoginChallenge,
  OpenCodeDeviceLoginStatus,
} from '../../shared/openCodeUsage';

const log = logger.ipc;

export function registerOpenCodeAuthHandlers(): void {
  safeHandle('opencode-auth:check-login', async (): Promise<OpenCodeAuthStatus> => {
    try {
      return await openCodeAuthService.getStatus();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to check OpenCode auth status.';
      log.warn('[OpenCodeAuthHandlers] check-login failed:', message);
      return {
        installed: false,
        version: null,
        isLoggedIn: false,
        authMethod: null,
        email: null,
        orgId: null,
        orgName: null,
        server: 'https://opencode.ai/console',
        source: null,
        message: 'Could not check OpenCode login status.',
        error: message,
      };
    }
  });

  safeHandle(
    'opencode-auth:start-oauth',
    async (_event, options?: { openBrowser?: boolean }): Promise<OpenCodeDeviceLoginChallenge> => {
      const challenge = await openCodeAuthService.startDeviceLogin();
      if (options?.openBrowser !== false) {
        try {
          await systemShell.openExternal(challenge.verificationUrl);
        } catch (error) {
          log.warn('[OpenCodeAuthHandlers] Failed to open verification URL in browser:', error);
        }
      }
      return challenge;
    },
  );

  safeHandle(
    'opencode-auth:poll-oauth',
    async (_event, id: string): Promise<OpenCodeDeviceLoginStatus> => {
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error('opencode-auth:poll-oauth requires a login attempt id');
      }
      return openCodeAuthService.getDeviceLoginStatus(id);
    },
  );

  safeHandle('opencode-auth:cancel-oauth', async (_event, id?: string): Promise<{ success: boolean }> => {
    openCodeAuthService.cancelDeviceLogin(typeof id === 'string' ? id : undefined);
    return { success: true };
  });

  safeHandle('opencode-auth:login-apikey', async (_event, apiKey: string) => {
    if (typeof apiKey !== 'string') {
      return { success: false, error: 'Enter an OpenCode Go API key first.' };
    }
    return openCodeAuthService.loginWithApiKey(apiKey);
  });

  safeHandle('opencode-auth:logout', async () => {
    return openCodeAuthService.logout();
  });

  logger.main.info('[OpenCodeAuthHandlers] OpenCode auth IPC handlers registered');
}
