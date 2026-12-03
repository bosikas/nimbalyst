import { describe, expect, it } from 'vitest';
import type { GeminiToolDefinition } from '../../GeminiAntigravityProvider';
import {
  TOOL_SEARCH_NAME,
  searchDeferredTools,
  splitDeferredTools,
  toolSearchDefinition,
  toolSearchResult,
} from '../toolSearch';

const tool = (name: string, description = '', alwaysLoad = false): GeminiToolDefinition => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties: {} } },
  ...(alwaysLoad ? { alwaysLoad: true } : {}),
});

const mcp = [
  tool('mcp__nimbalyst__update_session_meta', 'Set session name, tags and phase', true),
  tool('mcp__nimbalyst-backlog__backlog_get', 'Read one backlog item'),
  tool('mcp__nimbalyst-backlog__backlog_comment', 'Comment on a backlog item'),
  tool('mcp__context-mode__ctx_execute', 'Run code and print only the answer'),
];

describe('Gemini deferred MCP tools', () => {
  it('keeps always-load and already loaded tools in the prompt, defers the rest', () => {
    const { eager, deferred } = splitDeferredTools(mcp, new Set(['mcp__context-mode__ctx_execute']));
    expect(eager.map((t) => t.function.name)).toEqual([
      'mcp__nimbalyst__update_session_meta',
      'mcp__context-mode__ctx_execute',
    ]);
    expect(deferred.map((t) => t.function.name)).toEqual([
      'mcp__nimbalyst-backlog__backlog_get',
      'mcp__nimbalyst-backlog__backlog_comment',
    ]);
  });

  it('names every deferred tool in the tool_search description', () => {
    const definition = toolSearchDefinition(mcp.slice(1));
    expect(definition.function.name).toBe(TOOL_SEARCH_NAME);
    expect(definition.function.description).toContain('mcp__nimbalyst-backlog__backlog_get');
    expect(definition.function.description).toContain('mcp__context-mode__ctx_execute');
    expect(definition.function.description).not.toContain('update_session_meta');
  });

  it('selects exact names, bare names, and keyword matches best first', () => {
    const deferred = mcp.slice(1);
    expect(searchDeferredTools(deferred, 'select:mcp__nimbalyst-backlog__backlog_get,ctx_execute,nope')
      .map((t) => t.function.name)).toEqual(['mcp__nimbalyst-backlog__backlog_get', 'mcp__context-mode__ctx_execute']);
    expect(searchDeferredTools(deferred, 'backlog comment').map((t) => t.function.name)[0])
      .toBe('mcp__nimbalyst-backlog__backlog_comment');
    expect(searchDeferredTools(deferred, 'backlog', 1)).toHaveLength(1);
    expect(searchDeferredTools(deferred, '   ')).toEqual([]);
  });

  it('reports what loaded, or an error naming the way out', () => {
    expect(toolSearchResult([mcp[1]], 'backlog')).toContain('- mcp__nimbalyst-backlog__backlog_get: Read one backlog item');
    expect(toolSearchResult([], 'zzz')).toMatch(/^Error: no deferred tool matches "zzz"/);
  });
});
