/**
 * Deferred MCP tools for Gemini, as Claude Code defers them (ENABLE_TOOL_SEARCH):
 * only MCP tools marked always-load (`_meta['anthropic/alwaysLoad']`, the core
 * session tools) go into the prompt up front. Every other MCP tool is listed by
 * name in the `tool_search` description; a search loads the matches, under their
 * real `mcp__<server>__<tool>` names, for the rest of the session. Real names
 * keep the project hooks' matchers (role guard, AWM report) working.
 *
 * Gemini's tool schemas are prompt text, so each deferred tool saves its whole
 * schema on every model call.
 */

import type { GeminiToolDefinition } from '../GeminiAntigravityProvider';

export const TOOL_SEARCH_NAME = 'tool_search';
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_CAP = 20;

/** Split MCP tools into those in the prompt now and those behind tool_search. */
export function splitDeferredTools(
  mcpTools: GeminiToolDefinition[],
  loaded: ReadonlySet<string>,
): { eager: GeminiToolDefinition[]; deferred: GeminiToolDefinition[] } {
  const eager: GeminiToolDefinition[] = [];
  const deferred: GeminiToolDefinition[] = [];
  for (const tool of mcpTools) {
    (tool.alwaysLoad || loaded.has(tool.function.name) ? eager : deferred).push(tool);
  }
  return { eager, deferred };
}

/** The tool_search definition, naming every deferred tool so the model knows what it can load. */
export function toolSearchDefinition(deferred: GeminiToolDefinition[]): GeminiToolDefinition {
  return {
    type: 'function',
    function: {
      name: TOOL_SEARCH_NAME,
      description: [
        'Load deferred tools so you can call them. Only their names are known until loaded;',
        'calling one before loading it fails. Query "select:<name>[,<name>...]" loads those exact',
        'tools; any other query matches keywords in tool names and descriptions. Loaded tools',
        'stay available for the rest of the session.',
        '',
        'Deferred tools:',
        ...deferred.map((t) => t.function.name),
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'select:<name>[,<name>...] or keywords' },
          max_results: { type: 'number', description: `Most tools to load (default ${DEFAULT_MAX_RESULTS})` },
        },
        required: ['query'],
      },
    },
  };
}

/** The deferred tools a query selects, best match first. */
export function searchDeferredTools(
  deferred: GeminiToolDefinition[],
  query: string,
  maxResults?: number,
): GeminiToolDefinition[] {
  const limit = Math.min(Math.max(1, Math.floor(maxResults ?? DEFAULT_MAX_RESULTS)), MAX_RESULTS_CAP);
  const trimmed = query.trim();
  if (trimmed.toLowerCase().startsWith('select:')) {
    const wanted = trimmed.slice('select:'.length).split(',').map((s) => s.trim()).filter(Boolean);
    return wanted.flatMap((name) => {
      const found = deferred.find((t) => t.function.name === name)
        ?? deferred.find((t) => t.function.name.endsWith(`__${name}`));
      return found ? [found] : [];
    });
  }
  const terms = trimmed.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (terms.length === 0) return [];
  return deferred
    .map((tool) => {
      const name = tool.function.name.toLowerCase();
      const description = (tool.function.description ?? '').toLowerCase();
      const score = terms.reduce((sum, term) =>
        sum + (name.includes(term) ? 3 : 0) + (description.includes(term) ? 1 : 0), 0);
      return { tool, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ tool }) => tool);
}

/** Model-visible result of a search: what loaded, and what to do next. */
export function toolSearchResult(loaded: GeminiToolDefinition[], query: string): string {
  if (loaded.length === 0) {
    return `Error: no deferred tool matches "${query}". Use a name from the tool_search description with select:<name>.`;
  }
  return [
    `Loaded ${loaded.length} tool(s); call them by these names:`,
    ...loaded.map((t) => `- ${t.function.name}: ${(t.function.description ?? '').split('\n')[0].slice(0, 200)}`),
  ].join('\n');
}
