import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });

let signedIn = !process.argv.includes('logged-out')
  && !process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY
  && !process.env.GOOGLE_OAUTH_ACCESS_TOKEN && !process.env.GOOGLE_GEMINI_BASE_URL;
const modernCaps = process.argv.includes('modern-caps');
let loaded = false;
let mode = 'auto';
let model = 'flash';
let effort = 'low';
let pending;
let form;
let formSupported = false;
let changes = 0;
let nativeSystemPrompt = '';

function configOptions() {
  const select = (id, category, currentValue, options) => ({
    id, category, type: 'select', name: id, currentValue,
    options: options.map(([value, name]) => ({ value, name })),
  });
  return [
    select('agent-mode', 'mode', mode, [['default', 'Default'], ['auto', 'Auto']]),
    select('google-model', 'model', model, [['flash', 'Fixture Flash'], ['pro', 'Fixture Pro']]),
    select('google-thinking', 'thought_level', effort, model === 'flash'
      ? [['low', 'Low'], ['high', 'High']]
      : [['low', 'Low'], ['extra', 'Extra'], ['max', 'Max']]),
  ];
}

const toolCall = {
  toolCallId: 'edit-1', title: 'File fixture.txt', kind: 'edit', status: 'in_progress',
  rawInput: { Path: 'fixture.txt', Replacement: 'new', Target: 'old' },
};
const update = (sessionId, sessionUpdate, data) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, ...data } },
});
const finish = (id, stopReason) => reply(id, {
  stopReason, usage: { inputTokens: 42, cachedReadTokens: 10, outputTokens: 8, totalTokens: 60 },
});

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') {
    formSupported = !!params.clientCapabilities?.elicitation?.form && !params.clientCapabilities?.elicitation?.url;
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: modernCaps
        ? {
            loadSession: true,
            mcpCapabilities: { http: true },
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          }
        : { loadSession: true },
      agentInfo: { name: 'Antigravity ACP Server', version: modernCaps ? '1.5.30' : '1.5.20' },
      authMethods: [
        { id: 'oauth-personal', name: 'Log in with Google' },
        { id: 'gemini-api-key', name: 'Gemini API key' },
      ],
    });
  } else if (method === 'authenticate') {
    signedIn = params.methodId === 'gemini-api-key' && process.env.GEMINI_API_KEY === 'fixture-key'
      && !process.env.GOOGLE_OAUTH_ACCESS_TOKEN && !process.env.GOOGLE_GEMINI_BASE_URL;
    if (signedIn) reply(id, {});
    else fail(id, -32000, 'Authentication required');
  } else if (method?.startsWith('session/') && !signedIn) {
    fail(id, -32000, 'Authentication required');
  } else if (method === 'session/new') {
    if (process.argv.includes('check-mcp')) {
      const expected = [
        {
          // Started from the session's workspace: ACP stdio servers have no cwd field.
          name: 'playwright', command: '/bin/sh',
          args: ['-c', 'cd -- "$0" && exec "$@"', params.cwd, 'npx', '-y', '@playwright/mcp@0.0.82', '--headless', '--isolated'],
          env: [],
        },
        { type: 'http', name: 'aifredas-http', url: 'http://127.0.0.1:4040/mcp', headers: [] },
      ];
      if (!process.argv.includes('--process-per-session')
        || !isDeepStrictEqual(params.mcpServers, expected)) {
        fail(id, -32602, 'Incorrect Aifredas MCP connection payload or ACP launch flags');
        continue;
      }
    }
    if (typeof params._meta?.antigravity?.systemPrompt?.append === 'string') {
      nativeSystemPrompt = params._meta.antigravity.systemPrompt.append;
    }
    reply(id, { sessionId: 'agy-fixture-session', configOptions: configOptions() });
  } else if (method === 'session/resume') {
    if (process.argv.includes('fork-from-storage')) {
      fail(id, -32602, 'Forking must not load or reconfigure the source');
      continue;
    }
    if (params.sessionId !== 'agy-fixture-session') {
      fail(id, -32602, 'Unknown fixture session');
      continue;
    }
    if (typeof params._meta?.antigravity?.systemPrompt?.append === 'string') {
      nativeSystemPrompt = params._meta.antigravity.systemPrompt.append;
    }
    loaded = true;
    reply(id, { configOptions: configOptions() });
  } else if (method === 'session/fork') {
    if (params.sessionId !== 'agy-fixture-session') {
      fail(id, -32602, 'Unknown fork source');
      continue;
    }
    if (typeof params._meta?.antigravity?.systemPrompt?.append === 'string') {
      nativeSystemPrompt = params._meta.antigravity.systemPrompt.append;
    }
    loaded = true;
    reply(id, { sessionId: 'agy-fixture-fork', configOptions: configOptions() });
  } else if (method === 'session/set_config_option') {
    changes++;
    if (params.configId === 'agent-mode') mode = params.value;
    if (params.configId === 'google-model') model = params.value;
    if (params.configId === 'google-thinking') effort = params.value;
    reply(id, { configOptions: configOptions() });
  } else if (method === 'session/close') {
    reply(id, {});
  } else if (method === 'session/prompt') {
    const { sessionId, prompt } = params;
    if (mode !== 'default') {
      fail(id, -32602, 'Approval mode was not configured');
      continue;
    }
    const text = prompt.find((block) => block.type === 'text')?.text;
    if (text === 'report fixture attachments') {
      const image = prompt.find((block) => block.type === 'image');
      const audio = prompt.find((block) => block.type === 'audio');
      const pdf = prompt.find((block) => block.type === 'resource' && block.resource?.mimeType === 'application/pdf');
      const document = prompt.find((block) => block.type === 'text' && block.text.startsWith('<file '));
      update(sessionId, 'agent_message_chunk', { content: {
        type: 'text', text: JSON.stringify({
          image: image?.mimeType,
          imageData: image?.data,
          ...(audio ? { audio: audio.mimeType, audioData: audio.data } : {}),
          ...(pdf ? { pdf: pdf.resource.mimeType, pdfData: pdf.resource.blob } : {}),
          document: document?.text,
        }),
      } });
      finish(id, 'end_turn');
      continue;
    }
    if (text === 'report modern prompt') {
      const sysRes = prompt.find(block => block.type === 'resource' && block.resource?.uri === 'nimbalyst://system-instructions');
      const hookRes = prompt.find(block => block.type === 'resource' && block.resource?.uri === 'nimbalyst://hook-context');
      update(sessionId, 'agent_message_chunk', { content: {
        type: 'text', text: JSON.stringify({
          nativeSystemPrompt,
          hasSystemResource: Boolean(sysRes),
          hookContext: hookRes?.resource?.text ?? null,
          workerFlag: process.argv.includes('--process-per-session'),
        }),
      } });
      finish(id, 'end_turn');
      continue;
    }
    if (text === 'report fixture settings') {
      update(sessionId, 'agent_message_chunk', { content: { type: 'text', text: `${model} ${effort}: ${changes} changes` } });
      finish(id, 'end_turn');
      continue;
    }
    if (typeof text === 'string' && /^\/compact(?:\s|$)/.test(text)) {
      if (prompt.length !== 1) {
        fail(id, -32602, 'Compaction must be sent as a native command');
        continue;
      }
      finish(id, 'end_turn');
      continue;
    }
    if (text === '/deliver fix') {
      const hookRes = prompt.find(block => block.type === 'resource' && block.resource?.uri === 'nimbalyst://hook-context');
      update(sessionId, 'agent_message_chunk', { content: {
        type: 'text', text: JSON.stringify({ text, hookContext: hookRes?.resource?.text ?? null }),
      } });
      finish(id, 'end_turn');
      continue;
    }
    if (text === 'report fixture guidance') {
      const guidance = prompt.find(block => block.type === 'resource' && block.resource.uri === 'nimbalyst://system-instructions');
      update(sessionId, 'agent_message_chunk', { content: { type: 'text', text: guidance?.resource.text ?? '' } });
      finish(id, 'end_turn');
      continue;
    }
    if (['ask fixture form', 'ask fixture request form', 'ask fixture stale form'].includes(text)) {
      if (!formSupported) {
        fail(id, -32602, 'Client did not advertise form elicitation');
        continue;
      }
      form = { id, sessionId, cancelled: false };
      send({
        id: 'fixture-form', method: 'elicitation/create',
        params: {
          mode: 'form', message: 'Choose a release',
          ...(text === 'ask fixture form' ? { sessionId } : {
            requestId: text === 'ask fixture stale form' ? 'retired-request' : id,
          }),
          requestedSchema: { type: 'object', properties: { release: { type: 'string', enum: ['stable', 'beta'] } }, required: ['release'] },
        },
      });
      continue;
    }
    if (pending?.sessionId === sessionId && text === 'Change direction') {
      finish(id, 'end_turn');
      update(sessionId, 'agent_message_chunk', { content: { type: 'text', text: 'redirected' } });
      finish(pending.id, 'end_turn');
      pending = undefined;
      continue;
    }
    if (prompt.some((block) => block.type === 'text' && block.text.includes('cancel fixture turn'))) {
      pending = { id, sessionId };
      update(sessionId, 'agent_message_chunk', { content: { type: 'text', text: 'waiting' } });
      continue;
    }
    update(sessionId, 'available_commands_update', {
      availableCommands: [
        { name: 'compact', description: 'Compact this conversation' },
        { name: 'antigravity-guide', description: 'Use the built-in guide' },
        { name: 'sample:review', description: 'Review with the sample plugin' },
      ],
    });
    update(sessionId, 'agent_thought_chunk', { content: { type: 'text', text: 'Thinking' } });
    update(sessionId, 'usage_update', { used: 37, size: 1048576 });
    update(sessionId, 'agent_message_chunk', { content: { type: 'text', text: `${loaded ? 'loaded' : 'new'} ${model} ${effort}` } });
    const shellTool = {
      toolCallId: 'shell-1', title: 'printf fixture', kind: 'execute', status: 'pending',
      rawInput: { CommandLine: 'printf fixture', WaitMsBeforeAsync: 100 },
    };
    const reportTool = {
      toolCallId: 'mcp-1', title: 'Run mcp_nimbalyst_awm_awm_report', kind: 'other', status: 'pending',
      rawInput: { toolSummary: 'Submit result' },
    };
    const requestedTool = text === 'run fixture shell' ? shellTool : text === 'submit fixture report' ? reportTool : toolCall;
    update(sessionId, 'tool_call', requestedTool);
    // Like agy, run the native PreToolUse hook first; a deny goes to the model
    // as the tool error and the turn goes on without a permission request.
    const nativeHook = process.argv.find((arg) => arg.startsWith('native-hook='))?.slice('native-hook='.length);
    if (nativeHook) {
      const nativeName = { 'shell-1': 'run_command', 'edit-1': 'edit_file' }[requestedTool.toolCallId] ?? 'mcp_nimbalyst_awm_awm_report';
      const hook = spawnSync(process.execPath, [nativeHook], {
        input: JSON.stringify({ conversationId: sessionId, toolCall: { name: nativeName, args: requestedTool.rawInput } }),
        encoding: 'utf8',
      });
      const verdict = hook.status === 0 ? JSON.parse(hook.stdout) : {};
      if (verdict.decision === 'deny') {
        update(sessionId, 'tool_call_update', {
          toolCallId: requestedTool.toolCallId, status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: `tool call denied by pre-tool hook: ${verdict.reason}` } }],
        });
        update(sessionId, 'agent_message_chunk', { content: { type: 'text', text: 'continued after deny' } });
        finish(id, 'end_turn');
        continue;
      }
    }
    pending = { id, sessionId, requestedTool };
    send({
      id: 'permission-1',
      method: 'session/request_permission',
      params: {
        sessionId, toolCall: requestedTool, options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
        ],
      },
    });
  } else if (method === 'session/cancel' && form) {
    form.cancelled = true;
  } else if (method === 'session/cancel' && pending) {
    finish(pending.id, 'cancelled');
    pending = undefined;
  } else if (!method && id === 'fixture-form' && form) {
    if (!result) {
      fail(form.id, -32602, 'Client did not answer the form');
    } else {
      update(form.sessionId, 'agent_message_chunk', { content: { type: 'text', text: JSON.stringify(result) } });
      finish(form.id, form.cancelled ? 'cancelled' : 'end_turn');
    }
    form = undefined;
  } else if (!method && id === 'permission-1' && pending) {
    const { sessionId, requestedTool } = pending;
    update(sessionId, 'tool_call_update', {
      toolCallId: requestedTool.toolCallId, status: 'completed',
      content: requestedTool.kind === 'edit'
        ? [{ type: 'diff', path: 'fixture.txt', oldText: 'old', newText: 'new' }]
        : [{ type: 'content', content: { type: 'text', text: 'fixture' } }],
    });
    update(sessionId, 'agent_message_chunk', { content: { type: 'text', text: result.outcome.optionId } });
    finish(pending.id, 'end_turn');
    pending = undefined;
  } else if (id !== undefined) {
    fail(id, -32601, 'Method not found');
  }
}
