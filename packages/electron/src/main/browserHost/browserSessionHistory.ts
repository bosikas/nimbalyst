import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { resolveSessionModelSelection } from '../services/ai/sessionModelSelection';
import { NIMBALYST_DEVELOPMENT_INSTRUCTIONS } from '@nimbalyst/runtime/ai/sessionInstructions';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { EFFORT_LEVELS } from '@nimbalyst/runtime/ai/server/effortLevels';
import { getDefaultEffortLevel, getDefaultThinkingMode } from '../utils/store';
import { z } from 'zod';
import { partitionUnansweredQuestions } from '@nimbalyst/runtime/ai/server/interactivePromptTools';
import { LEGACY_GEMINI_PROVIDER } from '@nimbalyst/runtime/ai/server/providerRetirement';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { database } from '../database/PGLiteDatabaseWorker';
import { createWorktreeStore } from '../services/WorktreeStore';
import { findWindowByWorkspace } from '../window/WindowManager';
import { getQueuedPromptsStore } from '../services/RepositoryManager';
import { getSessionContextInspection } from '../mcp/sessionContextInspection';
import { invokeBrowserPanelCommand, type BrowserPanelCommand } from './browserPanelCommands';

const modelId = /^[\w.-]+:[\w.:/-]{1,180}$/;
const creationOptions = z.object({
  development: z.boolean().optional(),
  model: z.string().regex(modelId).optional(),
  mode: z.enum(['agent', 'planning']).optional(),
  effortLevel: z.string().refine(value => EFFORT_LEVELS.some(({ key }) => key === value)).optional(),
  thinkingMode: z.enum(['enabled', 'disabled']).optional(),
  generateSummary: z.boolean().optional(),
  autoArchiveAfterMinutes: z.number().int().min(0).max(525600).optional(),
  instructionFile: z.string().trim().max(4096).optional(),
  skipDefaultInstructions: z.boolean().optional(),
});

async function draftSettings(input: unknown, workspace: string) {
  const { development, model, mode, ...metadata } = creationOptions.parse(input);
  if (development) {
    Object.assign(metadata, NIMBALYST_DEVELOPMENT_INSTRUCTIONS);
  } else if (metadata.instructionFile) {
    // The browser may select a project profile, never an arbitrary host file.
    const root = await realpath(workspace);
    const file = await realpath(resolve(root, metadata.instructionFile));
    const path = relative(root, file);
    if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) throw new Error('Choose a workspace instruction file');
    metadata.instructionFile = file;
  }
  return { ...(model && { model, provider: model.split(':')[0] }), ...(mode && { mode }), metadata };
}

const planResponseSchema = z.discriminatedUnion('approved', [
  z.object({ approved: z.literal(true) }).strict(),
  z.object({ approved: z.literal(false), feedback: z.string().optional() }).strict(),
]);

const formResponseSchema = z.object({
  answers: z.record(z.string(), z.discriminatedUnion('type', [
    z.object({ type: z.literal('multiSelect'), selectedIds: z.array(z.string()) }),
    z.object({ type: z.literal('singleSelect'), selectedId: z.string(), otherText: z.string().optional() }),
    z.object({ type: z.literal('reorder'), orderedIds: z.array(z.string()), removedIds: z.array(z.string()) }),
    z.object({ type: z.literal('editText'), text: z.string(), edited: z.boolean() }),
    z.object({ type: z.literal('confirm'), value: z.boolean() }),
  ])),
  cancelled: z.boolean(),
});

export async function invokeBrowserSessionHistory(
  workspacePath: string, channel: string, args: unknown[], defaultProvider: unknown, defaultModel?: string,
) {
  const [first, second, third] = args;
  const provider = defaultProvider === LEGACY_GEMINI_PROVIDER ? 'claude-code' : defaultProvider;
  const modelSelection = { provider, ...(defaultModel ? { model: defaultModel } : {}) };
  function invoke(command: BrowserPanelCommand, ...params: unknown[]) {
    const owner = findWindowByWorkspace(workspacePath);
    if (!owner || owner.isDestroyed()) throw new Error('Open this workspace on the Linux host to use its session controls');
    return invokeBrowserPanelCommand(command, owner.webContents, params);
  }

  async function requireWorkspaceSession(id: unknown) {
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid session ID');
    const session = await AISessionsRepository.get(id);
    if (session?.workspacePath !== workspacePath) throw new Error('Session not found in this workspace');
    return { id, session };
  }

  async function requireSession(id: unknown) {
    return (await requireWorkspaceSession(id)).id;
  }

  async function requireOpenQuestion(sessionId: unknown, promptId: unknown, ...toolNames: string[]) {
    if (typeof promptId !== 'string' || !promptId || promptId.length > 512) {
      throw new Error('Invalid question ID');
    }
    const { id, session } = await requireWorkspaceSession(sessionId);
    const messages = await TranscriptMigrationRepository.getService().getViewMessages(id, session.provider);
    const { open } = partitionUnansweredQuestions(messages);
    if (!open.some((question) => question.id === promptId && toolNames.includes(question.toolName))) {
      throw new Error('Question is no longer pending');
    }
    return id;
  }

  switch (channel) {
    case 'claude-code:answer-question':
    case 'claude-code:cancel-question': {
      const { sessionId, questionId, answers } = (first ?? {}) as {
        sessionId?: unknown; questionId?: unknown; answers?: unknown;
      };
      if (channel === 'claude-code:answer-question' &&
          (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
           Object.values(answers).some((value) => typeof value !== 'string'))) {
        throw new Error('Invalid question answers');
      }
      const id = await requireOpenQuestion(sessionId, questionId, 'AskUserQuestion');
      return invoke(channel, channel === 'claude-code:answer-question'
        ? { sessionId: id, questionId, answers }
        : { sessionId: id, questionId });
    }
    case 'messages:respond-to-prompt': {
      const { sessionId, promptId, promptType, response } = (first ?? {}) as {
        sessionId?: unknown; promptId?: unknown; promptType?: unknown; response?: unknown;
      };
      if (promptType === 'exit_plan_mode_request') {
        const parsed = planResponseSchema.safeParse(response);
        if (!parsed.success || typeof promptId !== 'string' || !promptId || promptId.length > 512) {
          throw new Error('Invalid plan response');
        }
        const { id, session } = await requireWorkspaceSession(sessionId);
        if (session.provider !== 'claude-code') throw new Error('Plan approval requires a Claude Code session');
        const messages = await TranscriptMigrationRepository.getService().getViewMessages(id, session.provider);
        const tool = messages.findLast(row => row.toolCall?.providerToolCallId === promptId)?.toolCall;
        if (tool?.toolName !== 'ExitPlanMode' || tool.status !== 'running' || tool.result) {
          throw new Error('Plan is no longer pending');
        }

        // The browser has no direct provider IPC. Claude persists the desktop
        // response when it resolves the live confirmation, so don't insert it twice.
        return invoke('ai:exitPlanModeConfirmResponse', promptId, id, parsed.data, workspacePath);
      }
      if (promptType !== 'request_user_input_request') {
        throw new Error('This interactive prompt is unavailable in the browser');
      }
      const parsed = formResponseSchema.safeParse(response);
      if (!parsed.success) throw new Error('Invalid form response');
      const id = await requireOpenQuestion(sessionId, promptId, 'PromptForUserInput', 'RequestUserInput');
      return invoke(channel, { sessionId: id, promptId, promptType, response: parsed.data, respondedBy: 'desktop' });
    }
    case 'mcp-config:get-context-inspection':
      return getSessionContextInspection(await requireSession(first), workspacePath, { audience: 'browser' });
    case 'ai:getModels':
      return invoke(channel);
    case 'sessions:composer-options':
      return {
        ...await invoke('ai:getModels') as object,
        defaultModel: resolveSessionModelSelection(provider as AIProviderType, defaultModel).model,
        defaultEffortLevel: getDefaultEffortLevel(),
        defaultThinkingMode: getDefaultThinkingMode(),
      };
    case 'action-prompts:list':
      if ((first as { workspacePath?: unknown } | undefined)?.workspacePath !== workspacePath) throw new Error('Invalid workspace');
      return invoke(channel, { workspacePath });
    case 'ai:compactSession':
      return invoke(channel, await requireSession(first));
    case 'ai:sendQueuedVibePromptNow':
      return invoke(channel, await requireSession(first), second);
    case 'ai:deleteQueuedPrompt': {
      if (typeof first !== 'string' || first.length > 128) throw new Error('Invalid queued prompt');
      const prompt = await getQueuedPromptsStore().get(first);
      await requireSession(prompt?.sessionId);
      return invoke(channel, first);
    }
    case 'sessions:search': {
      if (first !== workspacePath || typeof second !== 'string' || !second.trim() || second.length > 1000) {
        throw new Error('Invalid session search');
      }
      const options = third as { includeArchived?: unknown; timeRange?: unknown; direction?: unknown } | undefined;
      return invoke(channel, workspacePath, second.trim(), {
        includeArchived: options?.includeArchived === true,
        timeRange: options?.timeRange === '7d' || options?.timeRange === '30d' || options?.timeRange === '90d'
          ? options.timeRange : 'all',
        direction: options?.direction === 'input' || options?.direction === 'output' ? options.direction : 'all',
      });
    }
    case 'sessions:create': {
      const id = randomUUID();
      const draft = first === undefined ? {} : await draftSettings(first, workspacePath);
      return invoke(channel, {
        workspaceId: workspacePath,
        session: { id, ...modelSelection, ...draft, title: 'New Session' },
        launchSource: 'session_history',
      });
    }
    case 'sessions:create-child':
      return invoke(channel, { parentSessionId: await requireSession(first), workspacePath, ...modelSelection });
    case 'sessions:update-title':
      if (typeof second !== 'string' || !second.trim() || second.length > 500) throw new Error('Invalid session title');
      return invoke(channel, await requireSession(first), second.trim());
    case 'sessions:update-pinned':
      if (typeof second !== 'boolean') throw new Error('Invalid pin change');
      return invoke(channel, await requireSession(first), second);
    case 'sessions:update-session-metadata': {
      const tags = (second as { tags?: unknown } | undefined)?.tags;
      if (!Array.isArray(tags) || tags.length > 100 || !tags.every(
        (tag) => typeof tag === 'string' && tag.trim().length > 0 && tag.length <= 120,
      )) throw new Error('Invalid session tags');
      return invoke(channel, await requireSession(first), { tags });
    }
    case 'sessions:update-metadata': {
      const input = second as { title?: unknown; isArchived?: unknown; mode?: unknown; model?: unknown; metadata?: Record<string, unknown> } | undefined;
      const updates: Record<string, unknown> = {};
      if (typeof input?.title === 'string' && input.title.trim() && input.title.trim().length <= 500) {
        updates.title = input.title.trim();
      }
      if (typeof input?.isArchived === 'boolean') updates.isArchived = input.isArchived;
      if (input?.mode === 'agent' || input?.mode === 'planning') updates.mode = input.mode;
      if (typeof input?.model === 'string' && modelId.test(input.model)) updates.model = input.model;
      const fields = Object.entries(input?.metadata ?? {}).filter(([key, value]) =>
        ['effortLevel', 'thinkingMode', 'opencodeAgent'].includes(key) &&
        (value === null || (typeof value === 'string' && value.length <= 80)));
      if (fields.length) updates.metadata = Object.fromEntries(fields);
      if (!Object.keys(updates).length) throw new Error('Invalid session change');
      const id = await requireSession(first);
      // The desktop model update destroys its cached provider immediately.
      if (updates.model && getSessionStateManager().getRunningSessionIds().includes(id)) {
        throw new Error('Wait for the current turn to finish before changing models');
      }
      return invoke(channel, id, updates);
    }
    case 'sessions:list-children':
      if (second !== workspacePath) throw new Error('Invalid workspace');
      return invoke(channel, await requireSession(first), workspacePath, {
        includeArchived: (third as { includeArchived?: unknown } | undefined)?.includeArchived === true,
      });
    case 'worktree:get-batch': {
      if (!Array.isArray(first) || first.length > 500 || first.some((id) => typeof id !== 'string')) {
        throw new Error('Invalid worktree IDs');
      }
      const requested = new Set(first);
      const local = await createWorktreeStore(database).list(workspacePath);
      return invoke(channel, local.map(({ id }) => id).filter((id) => requested.has(id)));
    }
    case 'worktree:update-pinned': {
      if (typeof first !== 'string' || !first || first.length > 128 || typeof second !== 'boolean') {
        throw new Error('Invalid worktree pin change');
      }
      const worktree = await createWorktreeStore(database).get(first);
      if (worktree?.projectPath !== workspacePath) throw new Error('Worktree not found in this workspace');
      return invoke(channel, first, second);
    }
    default:
      throw new Error('This desktop command is unavailable in browser Sessions');
  }
}
