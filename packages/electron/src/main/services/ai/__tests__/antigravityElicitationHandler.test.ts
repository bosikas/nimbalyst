// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpFormElicitationHandler } from '@nimbalyst/runtime/ai/server/protocols/GrokACPProtocol';
import { prepareAntigravityElicitation, presentAntigravityElicitation, presentCodexQuestion, presentCodexElicitation } from '../antigravityElicitationHandler';

const { runForm, logQuestion, logResult } = vi.hoisted(() => ({
  runForm: vi.fn(),
  logQuestion: vi.fn(),
  logResult: vi.fn(),
}));
vi.mock('../../../mcp/tools/interactiveToolHandlers', () => ({ handleRequestUserInput: runForm }));
vi.mock('../../../mcp/tools/interactivePromptTranscript', () => ({
  persistInteractivePromptToolUse: logQuestion,
  persistInteractivePromptToolResult: logResult,
}));

const getSession = vi.hoisted(() => vi.fn());
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { get: getSession } }));

it('declines native questions before creating an AWM session widget', async () => {
  getSession.mockResolvedValue({ metadata: {
    sessionOwner: { extensionId: 'com.marius.awm' }, ownerMetadata: { awm: { runId: 'run' } },
  } });
  const context = { sessionId: 'local', workspacePath: '/work', signal: new AbortController().signal };
  expect(await presentCodexQuestion({ questions: [{ id: 'q', question: 'Choose?' }] }, context)).toEqual({ answers: {} });
  expect(await presentCodexElicitation({ ...request, serverName: 'external' }, context)).toEqual({ action: 'decline' });
  expect(logQuestion).not.toHaveBeenCalled();
  expect(runForm).not.toHaveBeenCalled();
});

const request: Parameters<AcpFormElicitationHandler>[0] = {
  mode: 'form', sessionId: 'native-session', message: 'Choose a release.',
  requestedSchema: {
    type: 'object',
    properties: {
      release: { type: 'string', oneOf: [{ const: 'stable', title: 'Stable' }] },
      retries: { type: 'integer', minimum: 1, maximum: 3 },
      enabled: { type: 'boolean' },
      targets: { type: 'array', items: { type: 'string', enum: ['desktop', 'browser'] } },
    },
    required: ['release', 'enabled'],
  },
};

const answers = {
  release: { type: 'singleSelect', selectedId: 'stable' },
  retries: { type: 'editText', text: '2', edited: true },
  enabled: { type: 'singleSelect', selectedId: 'false' },
  targets: { type: 'multiSelect', selectedIds: ['browser'] },
};

beforeEach(() => vi.resetAllMocks());

describe('Antigravity elicitation presentation', () => {
  it('maps the typed form and validates the answers before forwarding them', () => {
    const form = prepareAntigravityElicitation(request)!;
    expect(form.fields.map(({ type }) => type)).toEqual(['singleSelect', 'editText', 'singleSelect', 'multiSelect']);
    expect(form.respond(answers)).toEqual({
      action: 'accept', content: { release: 'stable', retries: 2, enabled: false, targets: ['browser'] },
    });
    expect(form.respond({ ...answers, retries: { type: 'editText', text: '4' } })).toEqual({ action: 'decline' });
    expect(form.respond({ ...answers, enabled: undefined })).toEqual({ action: 'decline' });
  });

  it('publishes the durable form under the same ID used by desktop and browser answers', async () => {
    const signal = new AbortController().signal;
    runForm.mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify({ answers }) }] });
    await expect(presentAntigravityElicitation(request, { sessionId: 'local', workspacePath: '/workspace', signal }))
      .resolves.toMatchObject({ action: 'accept' });
    const [published] = logQuestion.mock.calls[0];
    expect(published).toMatchObject({ sessionId: 'local', source: 'antigravity-acp', toolName: 'PromptForUserInput' });
    expect(runForm).toHaveBeenCalledWith(published.input, 'local', '/workspace', { id: published.toolUseId }, { signal });
  });

  it('settles the durable form when the ACP turn aborts', async () => {
    const controller = new AbortController();
    runForm.mockImplementation(async () => {
      controller.abort();
      return { isError: true, content: [] };
    });
    await expect(presentAntigravityElicitation(request, {
      sessionId: 'local', workspacePath: '/workspace', signal: controller.signal,
    })).resolves.toEqual({ action: 'cancel' });
    expect(logResult).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'local', source: 'antigravity-acp', result: { cancelled: true, answers: {} },
    }));
  });

  it('maps a dismissal through the shared response path to ACP cancel', async () => {
    runForm.mockResolvedValue({ isError: true, content: [{ type: 'text', text: '{"cancelled":true}' }] });
    await expect(presentAntigravityElicitation(request, {
      sessionId: 'local', workspacePath: '/workspace', signal: new AbortController().signal,
    })).resolves.toEqual({ action: 'cancel' });
    expect(logResult).not.toHaveBeenCalled();
  });
});

it('returns Codex choices and free text keyed by question ID', async () => {
  runForm.mockResolvedValueOnce({ content: [{ type: 'text', text: JSON.stringify({ answers: {
    q0: { type: 'singleSelect', selectedId: '0' }, q1: { type: 'editText', text: 'Notes' },
  } }) }] });
  const result = await presentCodexQuestion({ questions: [
    { id: 'release', question: 'Which?', options: [{ label: 'Stable', description: 'Latest stable' }] },
    { id: 'notes', question: 'Anything else?' },
  ] }, { sessionId: 'local', workspacePath: '/work', signal: new AbortController().signal });
  expect(result).toEqual({ answers: { release: { answers: ['Stable'] }, notes: { answers: ['Notes'] } } });
});

it('requires a decision for external Codex forms and declines unsupported URL requests', async () => {
  const context = { sessionId: 'local', workspacePath: '/work', signal: new AbortController().signal };
  runForm.mockResolvedValueOnce({ content: [{ type: 'text', text: JSON.stringify({ answers }) }] });
  expect(await presentCodexElicitation({ ...request, serverName: 'external' }, context))
    .toMatchObject({ action: 'accept', content: { release: 'stable' } });
  expect(await presentCodexElicitation({ mode: 'url' }, context)).toEqual({ action: 'decline' });
  expect(runForm).toHaveBeenCalledTimes(1);
});

it('does not persist secret or cancelled questions', async () => {
  const controller = new AbortController();
  const context = { sessionId: 'local', workspacePath: '/work', signal: controller.signal };
  const question = { id: 'q', question: 'Value?' };
  expect(await presentCodexQuestion({ questions: [{ ...question, isSecret: true }] }, context)).toEqual({ answers: {} });
  controller.abort();
  expect(await presentCodexQuestion({ questions: [question] }, context)).toEqual({ answers: {} });
  expect(logQuestion).not.toHaveBeenCalled();
});
