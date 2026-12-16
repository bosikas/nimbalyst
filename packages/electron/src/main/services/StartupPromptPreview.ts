import type {
  BuiltInGuidanceSettings, BuiltInGuidanceText, GuidanceProfile, RenderedGuidanceSection,
} from '@nimbalyst/runtime/ai/builtInGuidance';
import { buildClaudeCodeSystemPrompt } from '@nimbalyst/runtime/ai/prompt';
import { buildCodexSystemPrompt } from '@nimbalyst/runtime/ai/server/providers/codex/codexSystemPrompt';
import { buildCompactAgentSystemPrompt } from '@nimbalyst/runtime/ai/server/providers/compactAgentSystemPrompt';
import { composeSessionDirective, composeSessionDirectiveParts } from '@nimbalyst/runtime/ai/server/providers/sessionDirective';
import {
  segmentStartupPrompt, totalStartupPromptChars,
  type StartupPromptPreview, type StartupPromptSection,
} from '@nimbalyst/runtime/ai/startupPromptSections';
import type { DocumentContext } from '@nimbalyst/runtime/ai/server/types';
import { buildClaudeCliSystemPromptAppend } from './ai/claudeCliSpawnConfig';

/** Providers whose startup prompt the app can preview. */
export const STARTUP_PREVIEW_PROVIDERS = [
  'claude-code', 'claude-code-cli', 'openai-codex', 'openai-codex-acp', 'mistral-vibe', 'antigravity-acp', 'opencode',
] as const;
export type StartupPreviewProvider = typeof STARTUP_PREVIEW_PROVIDERS[number];

export function isStartupPreviewProvider(value: unknown): value is StartupPreviewProvider {
  return typeof value === 'string' && (STARTUP_PREVIEW_PROVIDERS as readonly string[]).includes(value);
}

export interface StartupPromptPreviewInput {
  provider: StartupPreviewProvider;
  /** Workspace whose tracker and MCP configuration applies. */
  workspacePath: string;
  guidanceSettings: BuiltInGuidanceSettings;
  guidanceText: BuiltInGuidanceText;
  /** Whether the internal MCP server (session metadata tools) is on. */
  hasSessionNaming: boolean;
  /** Claude-style builders take tracker availability as a flag; Codex-style builders read it from the workspace. */
  trackersEnabled: boolean;
  /** True for sessions created with a name (extension-owned sessions, named spawns). */
  hasOutOfBandNaming: boolean;
  guidanceProfile?: GuidanceProfile;
  directive?: string;
  instructionSnapshot?: { path: string; content: string } | null;
  skipDefaultInstructions?: boolean;
  worktreePath?: string;
  /** Claude Agent only: the session-start repository snapshot. */
  gitContext?: string;
  /** Codex only: custom base instructions replacing the provider default. */
  codexBase?: { sourcePath: string; text: string };
  /** Claude Agent only: the Settings switch for CLAUDE.md loading. */
  claudeMdEnabled?: boolean;
  readOnly?: boolean;
}

function providerRow(id: string, label: string, text: string, enabled = true): StartupPromptSection {
  return { id, label, chars: 0, text, source: 'provider', enabled };
}

/**
 * The startup prompt a new session gets, section by section. Uses the same
 * builders and directive composition as the providers, so it shows exactly
 * what `create` with the same options sends.
 */
export function buildStartupPromptPreview(input: StartupPromptPreviewInput): StartupPromptPreview {
  if (!input.workspacePath?.trim()) throw new Error('A workspace path is required.');
  const { provider } = input;
  const notes: string[] = [];
  if (provider === 'claude-code-cli') {
    const text = buildClaudeCliSystemPromptAppend();
    const sections: StartupPromptSection[] = [
      { id: 'cli-append', label: 'Nimbalyst CLI append (fixed)', chars: text.length, text, source: 'app', enabled: true },
      providerRow('provider-prompt', 'Claude Code system prompt and environment', 'Owned by the claude CLI: base instructions, tool descriptions, environment block (working directory, platform, date, model), git status, CLAUDE.md files, memory and skills. The app cannot preview or change it.'),
    ];
    notes.push('The Claude CLI gets a fixed append. Built-in guidance settings, directives and instruction files do not apply to it.');
    return { provider, sections, totalChars: totalStartupPromptChars(sections), notes };
  }

  const rendered: RenderedGuidanceSection[] = [];
  const guidance = {
    guidanceSettings: input.guidanceSettings,
    guidanceText: input.guidanceText,
    guidanceProfile: input.guidanceProfile,
    onSection: (section: RenderedGuidanceSection) => { rendered.push(section); },
  };
  const directiveParts = composeSessionDirectiveParts({ directive: input.directive, instructionSnapshot: input.instructionSnapshot, provider });
  const sessionDirective = composeSessionDirective({ directive: input.directive, instructionSnapshot: input.instructionSnapshot, provider });
  const documentContext = { mcpConfigWorkspacePath: input.workspacePath, worktreePath: input.worktreePath } as DocumentContext;

  let prompt: string;
  if (provider === 'claude-code' || provider === 'opencode') {
    prompt = buildClaudeCodeSystemPrompt({
      ...guidance,
      hasSessionNaming: input.hasSessionNaming,
      hasOutOfBandNaming: input.hasOutOfBandNaming,
      ...(provider === 'opencode' ? { toolReferenceStyle: 'opencode' as never } : { worktreePath: input.worktreePath, gitContext: input.gitContext }),
      sessionDirective,
      trackersEnabled: input.trackersEnabled,
    });
  } else if (provider === 'openai-codex' || provider === 'openai-codex-acp') {
    prompt = buildCodexSystemPrompt({
      ...guidance, provider, documentContext, isMetaAgent: false, workflowPreset: 'default',
      hasOutOfBandNaming: input.hasOutOfBandNaming, hasSessionNaming: input.hasSessionNaming, sessionDirective,
    });
  } else {
    prompt = buildCompactAgentSystemPrompt({
      ...guidance, provider, documentContext,
      hasOutOfBandNaming: input.hasOutOfBandNaming, hasSessionNaming: input.hasSessionNaming, sessionDirective,
    });
  }

  const sections = segmentStartupPrompt(prompt, rendered, directiveParts);
  const skip = input.skipDefaultInstructions === true;
  if (provider === 'claude-code') {
    sections.push(
      providerRow('provider-prompt', 'Claude Code system prompt and environment', 'The Claude Code preset system prompt, sent before the Nimbalyst addendum: base instructions, tool descriptions and an environment block (working directory, platform, OS, date, model). The SDK has no switch to drop the environment block; its only option moves it into the first user message, which saves nothing. Claude Code\'s own git status block is turned off; the Repository snapshot above replaces it.'),
      providerRow('provider-claude-md', 'CLAUDE.md and rules files', skip
        ? 'Not loaded: this session skips default instructions (also turns off auto-memory).'
        : input.claudeMdEnabled === false
          ? 'Not loaded: turned off in Settings > Agent setup.'
          : 'Loaded by Claude Code from the user, project and local CLAUDE.md files and rules, as the Claude Agent settings allow. Turn off in Settings > Agent setup.',
      !skip && input.claudeMdEnabled !== false),
      providerRow('provider-tools', 'Skills, tools and MCP schemas', 'Listed by Claude Code from the session\'s tools, MCP servers and skills.'),
    );
  } else if (provider === 'openai-codex' || provider === 'openai-codex-acp') {
    if (input.codexBase && provider === 'openai-codex') {
      sections.unshift({
        id: 'codex-base', label: 'Codex base instructions (custom)', chars: input.codexBase.text.length, text: input.codexBase.text, source: 'app', enabled: true,
      });
      notes.push(`Custom Codex base instructions from ${input.codexBase.sourcePath} replace the provider default for fresh threads.`);
    } else {
      sections.unshift(providerRow('provider-prompt', 'Codex base instructions', 'The provider-owned Codex base prompt. Replace it with a Markdown file under Codex base prompt in Settings > Agent setup.'));
    }
    sections.push(providerRow('provider-agents-md', 'AGENTS.md and Codex memories', skip
      ? 'Not loaded: this session skips default instructions.'
      : 'Loaded by Codex from AGENTS.md files in the project and Codex home. The app has no app-wide switch; a session can skip them with skipDefaultInstructions.', !skip));
  } else {
    const name = provider === 'mistral-vibe' ? 'Vibe' : provider === 'antigravity-acp' ? 'Antigravity CLI' : 'OpenCode';
    sections.unshift(providerRow('provider-prompt', `${name} system prompt`, `Owned by ${name}; the app sends the sections below in addition.`));
    sections.push(providerRow('provider-agents-md', 'Repository instructions and skills', skip
      ? 'Not loaded where the provider supports skipping: this session skips default instructions.'
      : `Loaded by ${name} from trusted project instructions (AGENTS.md and similar) and its skills.`, !skip));
  }
  if (input.readOnly) notes.push('Read-only permissions run the session in a read-only sandbox; they add no prompt text.');
  if (!input.worktreePath) notes.push('No worktree: the Worktree section applies only to sessions that run in one.');
  if (provider === 'claude-code' && !input.gitContext) notes.push('No repository snapshot: the workspace is not a Git repository, or Git did not answer.');
  notes.push('Voice mode, coordinator sessions and per-turn document context are not included.');
  return { provider, sections, totalChars: totalStartupPromptChars(sections), notes };
}
