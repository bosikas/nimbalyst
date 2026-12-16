import { app } from 'electron';
import path from 'path';
import { safeHandle } from '../utils/ipcRegistry';
import { getAppSetting, setAppSetting, isTrackersAgentToolsEnabled, store } from '../utils/store';
import { createBuiltInGuidanceService, buildAgentGuidancePreview } from '../services/BuiltInGuidanceService';
import type { AgentSetupProvider } from '@nimbalyst/runtime/ai/builtInGuidance';
import { setBuiltInGuidanceSettingsLoader } from '@nimbalyst/runtime/ai/builtInGuidance';
import { setCodexBaseInstructionsLoader } from '@nimbalyst/runtime/ai/codexBaseInstructions';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import { isInternalMcpServerEnabled } from '@nimbalyst/runtime/ai/server/services/mcpServerConfig';
import { buildStartupPromptPreview, isStartupPreviewProvider } from '../services/StartupPromptPreview';
import { getAgentGitContext } from '../utils/gitAgentContext';
import { setStartupPromptPreviewer, type StartupPromptRequest } from '../services/startupPromptPreviewer';

const LEGACY_TEXT_KEY = 'builtInGuidanceText';
/** App-wide switch for Claude Code's CLAUDE.md and rules loading. Absent means on. */
export const CLAUDE_MD_ENABLED_KEY = 'claudeMdEnabled';
const SAMPLE_WORKTREE_PATH = '/path/to/assigned-worktree';

function isClaudeMdEnabled(): boolean {
  return getAppSetting(CLAUDE_MD_ENABLED_KEY) !== false;
}

type BuiltInGuidanceService = ReturnType<typeof createBuiltInGuidanceService>;

/** Custom Codex base instructions in effect, or undefined for the provider default. */
function resolveCodexBase(service: BuiltInGuidanceService): { sourcePath: string; text: string } | undefined {
  const base = service.loadCodexBaseInstructions();
  return base === undefined ? undefined : { sourcePath: service.getCodexBase().sourcePath!, text: base };
}

export function registerBuiltInGuidanceHandlers(): void {
  const service = createBuiltInGuidanceService({
    read: () => getAppSetting('builtInGuidance'),
    write: (settings) => setAppSetting('builtInGuidance', settings),
    directory: path.join(app.getPath('userData'), 'agent-guidance'),
    readSources: () => getAppSetting('agentGuidanceSources'),
    writeSources: (sources) => setAppSetting('agentGuidanceSources', sources),
    readLegacyText: () => getAppSetting(LEGACY_TEXT_KEY),
    clearLegacyText: () => store.delete(LEGACY_TEXT_KEY as never),
  });
  try {
    const { migrated, backupPath } = service.migrateLegacyText();
    if (migrated.length || backupPath) console.log(`[BuiltInGuidance] Migrated ${migrated.length} custom section(s) to Markdown files; settings backup at ${backupPath ?? 'none'}`);
  } catch (error) {
    // The legacy prose stays in settings and keeps applying; migration retries on the next launch.
    console.error('[BuiltInGuidance] Legacy custom instruction migration failed; legacy text retained:', error);
  }
  setBuiltInGuidanceSettingsLoader(service.getSettings, service.getText);
  ClaudeCodeDeps.setClaudeMdEnabledLoader(isClaudeMdEnabled);
  setCodexBaseInstructionsLoader(service.loadCodexBaseInstructions);
  safeHandle('agent-guidance:get-catalog', () => service.getCatalog());
  safeHandle('agent-guidance:update', (_event, updates: unknown) => service.update(updates));
  safeHandle('agent-guidance:update-text', (_event, id: unknown, text: unknown) => service.updateText(id, text));
  safeHandle('agent-guidance:select-source', (_event, id: unknown, filePath: unknown) => service.selectSource(id, filePath));
  safeHandle('agent-guidance:get-codex-base', () => service.getCodexBase());
  safeHandle('agent-guidance:update-codex-base', (_event, text: unknown) => service.updateCodexBase(text));
  safeHandle('agent-guidance:select-codex-base-source', (_event, filePath: unknown) => service.selectCodexBaseSource(filePath));
  safeHandle('agent-guidance:preview', (_event, workspacePath: string, provider: AgentSetupProvider) => {
    if (typeof workspacePath !== 'string' || !workspacePath.trim()) throw new Error('A workspace path is required.');
    const codexBase = provider === 'openai-codex' ? resolveCodexBase(service) : undefined;
    return buildAgentGuidancePreview(provider, workspacePath, service.getSettings(), service.getText(), isTrackersAgentToolsEnabled(workspacePath), codexBase);
  });
  /** One resolver for Settings and extensions, reading the same saved state the providers read. */
  async function previewStartup(request: StartupPromptRequest) {
    const gitContext = request.provider === 'claude-code'
      ? (await getAgentGitContext(request.worktreePath && request.worktreePath !== SAMPLE_WORKTREE_PATH ? request.worktreePath : request.workspacePath).catch(() => null)) ?? undefined
      : undefined;
    return buildStartupPromptPreview({
      ...request,
      guidanceSettings: service.getSettings(), guidanceText: service.getText(),
      hasSessionNaming: isInternalMcpServerEnabled(), trackersEnabled: isTrackersAgentToolsEnabled(request.workspacePath),
      gitContext,
      codexBase: request.provider === 'openai-codex' ? resolveCodexBase(service) : undefined,
      claudeMdEnabled: isClaudeMdEnabled(),
    });
  }
  setStartupPromptPreviewer(previewStartup);
  // The full startup prompt of a new, unnamed session in this workspace, section by section.
  safeHandle('agent-guidance:startup-preview', async (_event, workspacePath: unknown, provider: unknown, options?: { inWorktree?: boolean }) => {
    if (typeof workspacePath !== 'string' || !workspacePath.trim()) throw new Error('A workspace path is required.');
    if (!isStartupPreviewProvider(provider)) throw new Error('Unsupported preview provider.');
    return previewStartup({
      provider, workspacePath, hasOutOfBandNaming: false,
      worktreePath: options?.inWorktree === false ? undefined : SAMPLE_WORKTREE_PATH,
    });
  });
  safeHandle('agent-guidance:set-claude-md-enabled', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean.');
    setAppSetting(CLAUDE_MD_ENABLED_KEY, enabled);
    return enabled;
  });
}
