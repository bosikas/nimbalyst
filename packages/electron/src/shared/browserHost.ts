import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import type { SessionMeta } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import type { PanelGutterBadgeTone, ThemeContribution } from '@nimbalyst/extension-sdk';
import type { ClaudeUsageData } from './claudeUsage';
import type { CodexUsageData } from '../main/services/CodexUsageService';
import type { GeminiUsageData } from '../main/services/GeminiUsageService';
import type { OpenCodeDeviceLoginChallenge, OpenCodeDeviceLoginStatus, OpenCodeUsageData } from './openCodeUsage';
import type { MistralVibeProvider } from '@nimbalyst/runtime/ai/server';

export type VibeUsageData = Awaited<ReturnType<typeof MistralVibeProvider.readAccountUsage>>;
export type BrowserUsageProvider = 'claude' | 'codex' | 'gemini' | 'vibe' | 'opencode';
export interface BrowserHostRailStatus {
  claude: ClaudeUsageData | null;
  codex: CodexUsageData | null;
  gemini: GeminiUsageData | null;
  vibe: VibeUsageData;
  opencode: OpenCodeUsageData | null;
  badges: Record<string, { count: number; tone: PanelGutterBadgeTone }>;
}

export interface BrowserHostSessionSummary {
  id: string;
  title: string;
}

export type BrowserHostSessionHistory = (SessionMeta & { processing?: boolean; contextOnly?: boolean })[];

export interface BrowserHostPromptReceipt {
  id: string;
  createdAt: number;
}

export interface BrowserAntigravityChallenge {
  id: string;
  url: string;
}

export type BrowserOpenCodeChallenge = OpenCodeDeviceLoginChallenge;
export type BrowserOpenCodeLoginStatus = OpenCodeDeviceLoginStatus;

export type BrowserHostSession = Pick<SessionData,
  'id' | 'provider' | 'title' | 'messages' | 'createdAt' | 'updatedAt' | 'model' | 'mode' |
  'isArchived' | 'parentSessionId' | 'worktreeId' | 'worktreePath' | 'tokenUsage' | 'draftInput'
> & {
  processing?: boolean;
  queuedPrompts?: { id: string; prompt: string; timestamp: number }[];
  executingPromptIds?: string[];
  antigravityAuthRequired?: boolean;
  metadata?: Partial<Pick<NonNullable<SessionData['metadata']>, 'effortLevel' | 'thinkingMode' | 'sessionStatus' | 'currentTodos'>>;
};

export type BrowserTranscriptPage = BrowserHostSession & {
  hasOlder: boolean;
  // Each null consumes the next changed message. Numbers index the previous snapshot.
  order: (number | null)[];
};

export interface BrowserHostInfo {
  phonePush?: boolean;
  workspaceName: string;
  workspacePath?: string;
  pdfName: string | null;
  appearance?: {
    theme: string;
    contribution?: { extensionId: string; theme: ThemeContribution };
  };
}

export interface BrowserHostExtension {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  panels?: BrowserHostPanel[];
}

export interface BrowserHostPanel {
  id: string;
  title: string;
  icon: string;
  order?: number;
  sessionAccess?: boolean;
  browserItemNavigation?: boolean;
}

export interface BrowserWorkspaceEvents {
  folders: string[];
  gitRevision: number;
}

export type BrowserHostSchedule =
  | { type: 'daily'; time: string }
  | { type: 'weekly'; time: string; days: string[] }
  | { type: 'interval'; minutes: number };

export interface BrowserHostAutomation {
  title: string;
  prompt: string;
  schedule: BrowserHostSchedule;
}

export type BrowserHostApproval = 'allow' | 'deny';

export function pendingBrowserPermissions(messages: BrowserHostSession['messages']) {
  return messages.flatMap(({ interactivePrompt }) =>
    interactivePrompt?.promptType === 'permission_request' && interactivePrompt.status === 'pending'
      ? [interactivePrompt]
      : []);
}

export const browserPromptImageLimit = 20 * 1024 * 1024;

export interface BrowserPromptImage {
  filename: string;
  mimeType: string;
  base64: string;
}
