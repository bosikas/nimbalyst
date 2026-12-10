import { isInteractiveWidgetTool } from '../../../ai/server/interactivePromptTools';
import { compactPath, identifyTool, readableCommand } from './toolIdentity';

interface ActivityEntry {
  message: {
    toolCall?: { toolName: string; status: string; isError?: boolean; arguments?: Record<string, unknown>; targetFilePath?: string | null; description?: string | null; toolDisplayName?: string; result?: string; exitCode?: number };
    interactivePrompt?: unknown;
    isError?: boolean;
  };
  isExpanded: boolean;
}

const excerpt = (text: string, limit = 180) => {
  const compact = text.slice(0, 1200).replace(/\s+/g, ' ').trim();
  return compact.length > limit ? compact.slice(0, limit) + '…' : compact;
};

/** Deterministic presentation of known fields; never replaces original tool data. */
export function describeToolActivity(allEntries: readonly ActivityEntry[]): { title: string; target: string; preview: string } {
  // Bookkeeping calls (session summary, tags) never name a group the agent did real work in.
  const work = allEntries.filter(({ message }) => !isBookkeepingTool(message.toolCall?.toolName));
  const entries = work.length > 0 ? work : allEntries;
  const descriptions = entries.map(({ message }) => {
    const tool = message.toolCall;
    const name = (tool?.toolName.split('__').pop() ?? 'tool').toLowerCase();
    const args = tool?.arguments ?? {};
    const field = (...keys: string[]) => {
      for (const key of keys) if (typeof args[key] === 'string' && (args[key] as string).trim()) return excerpt(args[key] as string);
      return '';
    };
    // Every provider's naming (Codex `command_execution`, Vibe "bash: …" titles,
    // `mcp_server.tool` ids) resolves to the same kind and plain label.
    const identity = identifyTool(tool);
    // The agent's own words for a command ("Run backlog server tests") lead;
    // the command itself follows as the quieter target.
    let title = identity.summary || identity.label;
    const summarized = !!identity.summary;
    const shownTarget = identity.kind === 'command' ? readableCommand(identity.target)
      : ['read', 'write', 'edit'].includes(identity.kind) ? compactPath(identity.target) : identity.target;
    let target = excerpt(shownTarget), preview = excerpt(tool?.description ?? '');
    let category: string = identity.kind === 'write' ? 'edit' : identity.kind === 'process' ? 'command' : identity.kind;
    if (identity.kind === 'read') {
      const start = args.offset ?? args.startLine;
      if (typeof start === 'number') preview = `From line ${start}${typeof args.limit === 'number' ? ` · ${args.limit} lines requested` : ''}`;
    } else if (identity.kind === 'message') {
      preview = field('prompt', 'message', 'text', 'content') || preview;
    } else if (name === 'session_coordination') {
      title = 'Coordinate session'; category = 'other';
      target = field('sessionName', 'sessionTitle', 'targetSessionName', 'target', 'sessionId', 'targetSessionId');
      preview = field('prompt', 'message', 'text', 'content') || preview;
    }
    if (!['read', 'edit', 'command', 'search', 'message', 'wait'].includes(category)) category = 'other';
    if (!preview && category === 'other') {
      // What the step was asked to do reads better than what it printed.
      // Script runners (ctx_execute and the like) lead with the same `cd <repo> &&`
      // noise a shell call does.
      preview = readableCommand(field('description', 'intent', 'query', 'question', 'prompt', 'command', 'url', 'path', 'title', 'name', 'code', 'text'));
    }
    if (!preview && tool?.result) {
      // JSON envelopes stay inside the full disclosure rather than becoming raw chrome.
      const result = tool.result.slice(0, 1200).trimStart();
      if (!result.startsWith('{') && !result.startsWith('[')) preview = excerpt(result);
    }
    return { title, target, preview, category, summarized };
  });
  if (descriptions.length === 1) {
    const { title, target, preview } = descriptions[0];
    return { title, target, preview };
  }
  const counts = new Map<string, number>();
  for (const d of descriptions) counts.set(d.category, (counts.get(d.category) ?? 0) + 1);
  const titles = [...counts].map(([category, count]) => category === 'read' ? `read ${count} file${count === 1 ? '' : 's'}`
    : category === 'search' ? 'searched' : category === 'edit' ? `edited ${count} file${count === 1 ? '' : 's'}`
    : category === 'command' ? `ran ${count} command${count === 1 ? '' : 's'}`
    : category === 'message' ? `sent ${count} message${count === 1 ? '' : 's'}`
    : category === 'wait' ? 'waited' : `used ${count} tool${count === 1 ? '' : 's'}`);
  // "Ran 3 commands, read 2 files and edited 1 file", not a chain of "and"s.
  const title = titles.length > 1 ? `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}` : titles.join('');
  return { title: title ? title[0].toUpperCase() + title.slice(1) : 'Tool activity', target: '', preview: excerpt([...new Set(descriptions.map(d => d.summarized ? d.title : d.target || d.title))].join(' · ')) };
}

/** Replayed provider events can carry failure on the tool without a message flag. */
export function isToolActivityError(message: ActivityEntry['message']): boolean {
  return !!(message.isError || message.toolCall?.isError || message.toolCall?.status === 'error');
}

/**
 * Session bookkeeping (summary, phase and tags, work reports) the agent files
 * for the host. A folded turn does not count it as a step, so a reply written
 * before it stays visible as the answer.
 */
export function isBookkeepingTool(toolName: string | undefined): boolean {
  // ToolSearch only loads tool schemas and the task tools track the agent's own
  // list; neither does work, so a reply before them is still the answer.
  // Vibe names MCP tools `mcp_server.tool` and titles its plan and tool-loading
  // calls ("Writing 5 todos", "Searching for relevant tools").
  return !!toolName && (/(?:^|__|\.)(?:update_session_summary|update_session_meta|(?:workoverview_)?report_work|ToolSearch|TodoWrite|Task(?:Create|Update|List|Get))$/.test(toolName)
    || /^(?:Writing \d+ todos?|Searching for relevant tools)$/.test(toolName));
}

/** Split at prompts rather than moving a pending decision behind disclosure. */
export function partitionToolActivity<T extends ActivityEntry>(entries: readonly T[]) {
  const groups: Array<{ kind: 'interactive' | 'activity'; entries: T[] }> = [];
  for (const entry of entries) {
    const interactive = !!entry.message.interactivePrompt || isInteractiveWidgetTool(entry.message.toolCall?.toolName);
    const previous = groups[groups.length - 1];
    if (!interactive && previous?.kind === 'activity') previous.entries.push(entry);
    else groups.push({ kind: interactive ? 'interactive' : 'activity', entries: [entry] });
  }
  return groups;
}

/** A tool's virtual row may be hidden because an earlier assistant owns it. */
export function findToolActivityTarget<T extends {
  index: number;
  message: { toolCall?: { providerToolCallId: string | null } };
}>(rows: readonly { toolEntries: readonly T[] | null }[], index: number, toolCallId?: string) {
  for (let owner = 0; owner < rows.length; owner++) {
    const entry = rows[owner].toolEntries?.find(entry => toolCallId
      ? entry.message.toolCall?.providerToolCallId === toolCallId
      : entry.index === index);
    if (entry) return { owner, entry };
  }
  return undefined;
}

export function summarizeToolActivity(entries: readonly ActivityEntry[], isProcessing: boolean) {
  const failed = entries.some(e => isToolActivityError(e.message));
  const unfinished = entries.some(e => e.message.toolCall?.status === 'running');
  const state = failed ? 'error' : unfinished ? isProcessing ? 'running' : 'stopped' : 'completed';
  return { state, open: failed || state === 'running' || entries.some(e => e.isExpanded) } as const;
}
