import type { BrowserHostRailStatus, BrowserUsageProvider } from '../../shared/browserHost';
import { listBackendPanelGutterBadges } from '../extensions/backendPanelBadges';
import { claudeUsageService } from '../services/ClaudeUsageService';
import { codexUsageService } from '../services/CodexUsageService';
import { geminiUsageService } from '../services/GeminiUsageService';
import { readVibeUsage } from '../services/VibeUsageService';
import { openCodeUsageService } from '../services/OpenCodeUsageService';

export function browserBadges(workspacePaths: readonly string[]): BrowserHostRailStatus['badges'] {
  return Object.fromEntries(
    listBackendPanelGutterBadges().flatMap(({ workspacePath, panelId, value, tone }) =>
      workspacePaths.includes(workspacePath) && value !== null
        ? [[panelId, { count: value, tone }]] : []),
  );
}

export async function readBrowserRailStatus(
  workspacePaths: readonly string[], refresh?: BrowserUsageProvider,
): Promise<BrowserHostRailStatus> {
  const badges = browserBadges(workspacePaths);
  const [claude, codex, gemini, vibe, opencode] = await Promise.all([
    readUsage(claudeUsageService, refresh === 'claude'),
    readUsage(codexUsageService, refresh === 'codex'),
    readUsage(geminiUsageService, refresh === 'gemini'),
    readVibeUsage(refresh === 'vibe').catch(() => null),
    readUsage(openCodeUsageService, refresh === 'opencode'),
  ]);
  return { badges, claude, codex, gemini, vibe, opencode };
}

async function readUsage<T>(service: { getCachedUsage(): T | null; refresh(): Promise<T> }, refresh: boolean) {
  const cached = service.getCachedUsage();
  return !refresh && cached ? cached : service.refresh().catch(() => cached);
}
