// @vitest-environment jsdom
/**
 * Transcript rows and tool cards are memoized so a streamed text frame only
 * re-renders the row whose message changed. virtua wraps each item in a memo
 * keyed on the element, which never matches, so without this every visible
 * row and tool widget repaints once per frame. Nothing on screen shows the
 * waste, hence a test.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptViewMessage } from '../../../../ai/server/types';
import { setTranscriptToolWidgets, clearTranscriptToolWidgets } from '../../contributions/TranscriptToolWidgetContributions';
import type { CustomToolWidgetProps } from '../CustomToolWidgets';
import { TranscriptToolCard, type SubagentChildContext, type TranscriptToolShared } from '../TranscriptToolCard';
import { TranscriptMessageRow, computeTranscriptRowInfos, type TranscriptRowInfo } from '../TranscriptMessageRow';
import { findToolActivityTarget } from '../../utils/toolActivity';
import { describeLiveTurn } from '../../utils/liveTurnStatus';

const segmentRenders = vi.hoisted(() => ({ byText: new Map<string, number>() }));

// Counts row renders: a message row renders exactly one MessageSegment.
vi.mock('../MessageSegment', () => ({
  MessageSegment: ({ message }: { message: TranscriptViewMessage }) => {
    const key = message.text ?? '';
    segmentRenders.byText.set(key, (segmentRenders.byText.get(key) ?? 0) + 1);
    return <div>{key}</div>;
  },
}));

let widgetRenders = 0;
const CountingWidget: React.FC<CustomToolWidgetProps> = ({ isExpanded }) => {
  widgetRenders++;
  return <div data-expanded={String(isExpanded)} />;
};

const shared: TranscriptToolShared = { sessionId: 's1', onToggleTool: () => {} };
const subagentContext: SubagentChildContext = { expandedTools: new Set(), skippedQuestionIds: new Set() };
const noop = () => {};

function msg(index: number, overrides: Partial<TranscriptViewMessage>): TranscriptViewMessage {
  return {
    id: index + 1,
    sequence: index + 1,
    createdAt: new Date(1_784_648_445_000 + index * 1000),
    type: 'assistant_message',
    subagentId: null,
    ...overrides,
  } as TranscriptViewMessage;
}

const toolMsg = msg(1, {
  type: 'tool_call',
  toolCall: {
    toolName: 'CountTool',
    toolDisplayName: 'CountTool',
    status: 'completed',
    description: null,
    arguments: {},
    targetFilePath: null,
    mcpServer: null,
    mcpTool: null,
    providerToolCallId: 'call-1',
    progress: [],
  } as unknown as TranscriptViewMessage['toolCall'],
});

function infosFor(messages: TranscriptViewMessage[], previous: TranscriptRowInfo[] | null, groupToolActivity = false, isWaitingForResponse = true) {
  return computeTranscriptRowInfos(messages, {
    showToolCalls: true,
    groupToolActivity,
    expandedTools: new Set(),
    supersededToolIndices: new Set(),
    skippedQuestionIds: subagentContext.skippedQuestionIds,
    subagentContext,
    isWaitingForResponse,
    restartAfterIndex: -1,
  }, previous);
}

function Rows({ messages, infos }: { messages: TranscriptViewMessage[]; infos: TranscriptRowInfo[]; tick: number }) {
  return (
    <>
      {messages.map((message, index) => (
        <TranscriptMessageRow
          key={message.id}
          message={message}
          index={index}
          info={infos[index]}
          isCollapsed={false}
          isCopied={false}
          showThinking
          compactMode={false}
          toolShared={shared}
          onToggleCollapse={noop}
          onCopy={noop}
          registerMessageRef={noop}
        />
      ))}
    </>
  );
}

describe('transcript row memoization', () => {
  it('coalesces adjacent orphan tools, preserving search targets and unchanged row identity', () => {
    const messages = [msg(0, { type: 'user_message', text: 'Inspect grouping' }), toolMsg,
      { ...toolMsg, id: 3 }, { ...toolMsg, id: 4 }];
    const grouped = infosFor(messages, null, true);
    expect(grouped.map(row => row.kind)).toEqual(['message', 'orphanTool', 'hidden', 'hidden']);
    expect(grouped[1].toolEntries?.map(entry => entry.index)).toEqual([1, 2, 3]);
    expect(findToolActivityTarget(grouped, 3)?.owner).toBe(1);
    const next = infosFor(messages, grouped, true);
    next.forEach((row, index) => expect(row).toBe(grouped[index]));
    expect(infosFor(messages, null).filter(row => row.kind === 'orphanTool')).toHaveLength(3);
  });
  it('does not merge across human requests, assistant narrative, thinking or questions', () => {
    const messages = [toolMsg, msg(1, { text: 'I found the issue.' }),
      { ...toolMsg, id: 3 }, msg(3, { text: '' }),
      msg(4, { type: 'user_message', text: 'Keep my request visible' }),
      { ...toolMsg, id: 6 }, msg(6, { thinking: 'Reasoning remains inspectable' })];
    const grouped = infosFor(messages, null, true);
    expect(grouped[1].kind).toBe('message');
    expect(grouped[3].kind).toBe('orphanTool');
    expect(grouped[4].kind).toBe('message');
    expect(grouped[6].kind).toBe('message');
    expect(grouped.filter(row => row.toolEntries).flatMap(row => row.toolEntries!.map(e => e.index))).toEqual([0, 2, 5]);
  });
  it('retains the completion footer when empty assistant envelopes are coalesced', () => {
    const messages = [msg(0, { type: 'user_message', text: 'Inspect files' }), toolMsg,
      msg(2, { text: '' }), { ...toolMsg, id: 4 }, msg(4, { text: '' })];
    const original = infosFor(messages, null, false, false);
    const grouped = infosFor(messages, null, true, false);
    expect(grouped[2].toolEntries?.map(entry => entry.index)).toEqual([1, 3]);
    expect(grouped[2].turn).toEqual(original[4].turn);
    expect(grouped[2].turn).not.toBeNull();
    const { getByText } = render(<Rows messages={messages} infos={grouped} tick={0} />);
    expect(getByText(/Finished in/).textContent).toContain(grouped[2].turn!.duration);
  });
  beforeEach(() => {
    widgetRenders = 0;
    segmentRenders.byText.clear();
    setTranscriptToolWidgets('render-cost-test', { CountTool: CountingWidget });
  });
  afterEach(() => { cleanup(); clearTranscriptToolWidgets('render-cost-test'); });

  it.each([false, true])('separates human and child-report authors across tool-only turns (reportFirst=%s)', reportFirst => {
    const human = msg(0, { type: 'user_message', text: 'Continue', promptActor: 'human' });
    const report = msg(2, { type: 'user_message', promptActor: 'agent',
      text: '[Child Session Update]\nSession: "Worker" (child)\nStatus: idle\nEvent: session:completed\nRecent messages:\n- Assistant: ' + 'Done. '.repeat(40) });
    const messages = reportFirst ? [report, toolMsg, human] : [human, toolMsg, report];
    const infos = infosFor(messages, null);
    expect(infos[0].isNewGroup).toBe(true);
    expect(infos[2].isNewGroup).toBe(true);
    render(<Rows messages={messages} infos={infos} tick={0} />);
    expect(screen.getAllByText('You')).toHaveLength(1);
    expect(screen.getAllByText('Child session update')).toHaveLength(1);
    // Both messages exceed 200 chars only on the report side; it keeps the whole-message collapse control.
    expect(screen.getAllByTitle('Collapse message')).toHaveLength(1);
  });

  it('a tool card re-renders its widget only when its own props change', () => {
    const card = (tick: number, isExpanded: boolean) => (
      <div data-tick={tick}>
        <TranscriptToolCard toolMsg={toolMsg} toolIndex={1} depth={0} isExpanded={isExpanded} superseded={false} shared={shared} />
      </div>
    );
    const { rerender } = render(card(0, false));
    rerender(card(1, false));
    expect(widgetRenders).toBe(1);
    rerender(card(2, true));
    expect(widgetRenders).toBe(2);
  });

  it('a streamed text patch re-renders only the changed row', () => {
    const messages = [
      msg(0, { type: 'user_message', text: 'first prompt' }),
      toolMsg,
      msg(2, { text: 'first answer' }),
      msg(3, { type: 'user_message', text: 'second prompt' }),
      msg(4, { text: 'streaming' }),
    ];
    const infos = infosFor(messages, null);
    expect(infos[1].kind).toBe('hidden'); // grouped under the assistant row
    expect(infos[2].toolEntries?.map(e => e.index)).toEqual([1]);

    const { rerender } = render(<Rows messages={messages} infos={infos} tick={0} />);
    // Parent re-render with nothing changed: no row renders.
    rerender(<Rows messages={messages} infos={infos} tick={1} />);
    expect(Object.fromEntries(segmentRenders.byText)).toEqual({
      'first prompt': 1, 'first answer': 1, 'second prompt': 1, streaming: 1,
    });

    // Accumulator publishes a new object for the streaming message and a new array.
    const patched = [...messages.slice(0, 4), { ...messages[4], text: 'streaming more' }];
    const patchedInfos = infosFor(patched, infos);
    expect(patchedInfos.slice(0, 4)).toEqual(infos.slice(0, 4));
    patchedInfos.slice(0, 4).forEach((info, i) => expect(info).toBe(infos[i]));

    rerender(<Rows messages={patched} infos={patchedInfos} tick={2} />);
    expect(Object.fromEntries(segmentRenders.byText)).toEqual({
      'first prompt': 1, 'first answer': 1, 'second prompt': 1, streaming: 1, 'streaming more': 1,
    });
    expect(widgetRenders).toBe(1);
  });
});

describe('folded turns', () => {
  const tool = (index: number, toolName: string, status = 'completed', args: Record<string, unknown> = {}) => msg(index, {
    type: 'tool_call',
    toolCall: { ...toolMsg.toolCall!, toolName, toolDisplayName: toolName, status, arguments: args, providerToolCallId: `call-${index}` } as TranscriptViewMessage['toolCall'],
  });
  const fold = (messages: TranscriptViewMessage[], isWaitingForResponse: boolean, expandedTurns: Set<string> = new Set(), replyWindow?: { leftAt: number; returnedAt: number }) =>
    computeTranscriptRowInfos(messages, {
      showToolCalls: true, foldTurns: true, expandedTurns, replyWindow, expandedTools: new Set(), supersededToolIndices: new Set(),
      skippedQuestionIds: new Set(), subagentContext, isWaitingForResponse, restartAfterIndex: -1,
    }, null);
  const finished = () => [
    msg(0, { type: 'user_message', text: 'add a helper chat' }),
    msg(1, { text: 'Reading the theme first.' }),
    tool(2, 'Read', 'completed', { file_path: 'theme.css' }),
    tool(3, 'Bash', 'completed', { command: 'pnpm test' }),
    msg(4, { text: 'Done. The chat opens from the drawer.' }),
  ];

  it('shows only the final answer of a finished turn, under one line that counts its steps', () => {
    const infos = fold(finished(), false);
    expect(infos.map(info => info.kind)).toEqual(['message', 'hidden', 'hidden', 'hidden', 'message']);
    expect(infos[4].toolEntries).toBeNull();
    expect(infos[4].isNewGroup).toBe(true);
    expect(infos[4].fold).toMatchObject({ key: '0', expanded: false, steps: 2, duration: '4.0s' });
    expect(infos[4].foldRole).toBe('answer');
    expect(infos[4].fold).toMatchObject({ failedSteps: 0 });
  });

  it('counts the failed steps of a turn, so one failed search does not read as a failed turn', () => {
    const messages = [
      msg(0, { type: 'user_message', text: 'find the config' }),
      tool(1, 'Grep', 'error', { pattern: 'config' }),
      tool(2, 'Read', 'completed', { file_path: 'config.ts' }),
      tool(3, 'Bash', 'error', { command: 'pnpm test' }),
      msg(4, { text: 'Found it in config.ts.' }),
    ];
    expect(fold(messages, false)[4].fold).toMatchObject({ steps: 3, failedSteps: 2 });
  });

  it('keeps a reply written before a session-summary call visible as the answer', () => {
    const messages = [
      ...finished().slice(0, 4),
      msg(4, { text: 'Here is the full explanation.' }),
      tool(5, 'mcp__nimbalyst__update_session_summary'),
      msg(6, { text: 'Saved my progress.' }),
    ];
    const infos = fold(messages, false);
    expect(infos.map(info => info.kind)).toEqual(['message', 'hidden', 'hidden', 'hidden', 'message', 'hidden', 'message']);
    expect(infos[4]).toMatchObject({ foldRole: 'answer', isNewGroup: true, toolEntries: null });
    expect(infos[4].fold).toMatchObject({ steps: 2 });
    expect(infos[6]).toMatchObject({ foldRole: 'answer', isNewGroup: false });
    expect(infos[6].fold).toBeUndefined();
    const opened = fold(messages, false, new Set(['0']));
    expect([opened[1].foldRole, opened[4].foldRole, opened[6].foldRole]).toEqual(['step', 'answer', 'answer']);
  });

  it('draws no card for a summary call made after a plain answer', () => {
    const messages = [
      msg(0, { type: 'user_message', text: 'how do we avoid this?' }),
      msg(1, { text: 'Three changes would prevent it.' }),
      tool(2, 'mcp__nimbalyst__update_session_summary'),
    ];
    const infos = fold(messages, false);
    expect(infos.map(info => info.kind)).toEqual(['message', 'message', 'hidden']);
  });

  it('keeps the reply visible when a tool-schema lookup sits between it and the summary call', () => {
    const messages = [
      ...finished().slice(0, 4),
      msg(4, { text: 'Should I also remove the old builds?' }),
      tool(5, 'ToolSearch'),
      tool(6, 'mcp__nimbalyst__update_session_summary'),
      msg(7, { text: 'I have recorded the session summary.' }),
    ];
    const infos = fold(messages, false);
    expect(infos[4]).toMatchObject({ kind: 'message', foldRole: 'answer', isNewGroup: true });
    expect(infos[4].fold).toMatchObject({ steps: 2 });
  });

  it('keeps the real answer visible when a system reminder forces one more reply, and folds the reminder', () => {
    const messages = [
      ...finished().slice(0, 4),
      msg(4, { text: 'Fixed the PR and pushed the repair.' }),
      msg(5, { type: 'system_message', text: '<SYSTEM_REMINDER>Call the session metadata tool now.</SYSTEM_REMINDER>' }),
      tool(6, 'mcp__nimbalyst__update_session_meta'),
      msg(7, { text: 'The metadata is updated.' }),
    ];
    const infos = fold(messages, false);
    expect(infos.map(info => info.kind)).toEqual(['message', 'hidden', 'hidden', 'hidden', 'message', 'hidden', 'hidden', 'message']);
    expect(infos[4]).toMatchObject({ foldRole: 'answer', isNewGroup: true });
    expect(infos[4].fold).toMatchObject({ steps: 2 });
    const opened = fold(messages, false, new Set(['0']));
    expect(opened[5]).toMatchObject({ kind: 'system', foldRole: 'step' });

    // A background-task notice followed by a short reply with no tools.
    const settled = [
      ...finished().slice(0, 4),
      msg(4, { text: 'No, it was not. Here are the four fixes.' }),
      msg(5, { type: 'system_message', text: '[System: background task(s) you launched have settled]', systemMessage: { systemType: 'status' } as TranscriptViewMessage['systemMessage'] }),
      msg(6, { text: 'That failure is expected.' }),
    ];
    const settledInfos = fold(settled, false);
    expect(settledInfos.map(info => info.kind)).toEqual(['message', 'hidden', 'hidden', 'hidden', 'message', 'hidden', 'message']);
    expect(settledInfos[4]).toMatchObject({ foldRole: 'answer', isNewGroup: true });
  });

  it('lists the files a turn changed, with lines per file, under its answer', () => {
    const messages = [
      ...finished().slice(0, 4),
      tool(4, 'Edit', 'completed', { file_path: 'src/chat.tsx', old_string: 'a', new_string: 'b\nc' }),
      tool(5, 'Write', 'completed', { file_path: 'src/helper.ts', content: 'x\ny\nz' }),
      tool(6, 'Edit', 'completed', { file_path: 'src/chat.tsx', old_string: 'd\ne', new_string: 'f' }),
      msg(7, { text: 'Done.' }),
    ];
    const collapsed = fold(messages, false);
    expect(collapsed[7].answerFiles).toEqual([
      { path: 'src/chat.tsx', added: 3, removed: 3 },
      { path: 'src/helper.ts', added: 3, removed: 0 },
    ]);
    const opened = fold(messages, false, new Set(['0']));
    expect(opened[7].answerFiles).toEqual(collapsed[7].answerFiles);
    expect(opened[1].foldRole).toBe('step');
    expect(opened[7].foldRole).toBe('answer');
    expect(fold(messages, false)[7].answerFiles).not.toBe(collapsed[7].answerFiles);
    expect(computeTranscriptRowInfos(messages, {
      showToolCalls: true, foldTurns: true, expandedTurns: new Set(), expandedTools: new Set(), supersededToolIndices: new Set(),
      skippedQuestionIds: new Set(), subagentContext, isWaitingForResponse: false, restartAfterIndex: -1,
    }, collapsed)[7]).toBe(collapsed[7]);
  });

  it('shows every step again once the turn is opened, with the line on the first step', () => {
    const infos = fold(finished(), false, new Set(['0']));
    expect(infos.map(info => info.kind)).toEqual(['message', 'message', 'hidden', 'hidden', 'message']);
    expect(infos[1].fold).toMatchObject({ expanded: true, steps: 2 });
    expect(infos[1].foldRole).toBe('step');
    expect(infos[4].turn).toBeNull();
    expect(infos[4].toolEntries?.map(entry => entry.index)).toEqual([2, 3]);
  });

  it('keeps a question visible inside a folded turn', () => {
    const messages = [...finished().slice(0, 4), tool(4, 'AskUserQuestion', 'running'), msg(5, { text: 'Which base should the PR use?' })];
    const infos = fold(messages, false);
    expect(infos[5].kind).toBe('message');
    expect(infos[5].toolEntries?.map(entry => entry.message.toolCall?.toolName)).toEqual(['AskUserQuestion']);
    expect(infos[5].fold?.steps).toBe(2);
  });

  it('hides a running turn\'s steps but keeps the text still streaming', () => {
    const messages = [...finished().slice(0, 4), msg(4, { text: 'Now the build.' })];
    const infos = fold(messages, true);
    expect(infos.map(info => info.kind)).toEqual(['message', 'hidden', 'hidden', 'hidden', 'message']);
    expect(infos[4].fold).toBeUndefined();
    // Opened from the live box, the running turn uses the same step timeline, with no fold line.
    const opened = fold(messages, true, new Set(['0']));
    expect([opened[1].foldRole, opened[4].foldRole]).toEqual(['step', 'step']);
    expect(opened.some(info => info.fold)).toBe(false);
  });

  it('opens an automation note on click, not on hover, so the row does not jump under the pointer', () => {
    const messages = [msg(0, { type: 'user_message', promptActor: 'system', text: 'AWM run · ui-review · turn 4' })];
    render(<Rows messages={messages} infos={infosFor(messages, null)} tick={0} />);
    const note = screen.getByRole('button', { name: /AWM run/ });
    expect(note.getAttribute('aria-expanded')).toBe('false');
    fireEvent.mouseEnter(note);
    expect(note.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(note);
    expect(note.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(note, { key: 'Enter' });
    expect(note.getAttribute('aria-expanded')).toBe('false');
  });

  it('marks only a reply received in another tab, regardless of who prompted it', () => {
    const messages = [
      ...finished(),
      msg(5, { type: 'user_message', promptActor: 'system', text: '[Runtime] Ready' }),
      msg(6, { text: 'Waiting for review.' }),
      msg(7, { type: 'user_message', promptActor: 'agent',
        text: '[Child Session Update]\nSession: "PR review" (child)\nStatus: idle\nEvent: session:completed\nLast response: Done.' }),
      tool(8, 'Read'),
      msg(9, { text: 'Tracking is fixed.' }),
      tool(10, 'mcp__nimbalyst__update_session_summary'),
      msg(11, { text: 'Waiting for CI.' }),
    ];
    const marked = (rows: TranscriptRowInfo[]) => rows.flatMap((row, i) => row.latestReply ? [i] : []);
    const away = { leftAt: messages[2].createdAt.getTime(), returnedAt: messages[11].createdAt.getTime() };
    expect(marked(fold(messages, false))).toEqual([]);
    expect(marked(fold(finished(), false, undefined, away))).toEqual([4]);
    expect(marked(fold(messages.slice(0, 7), false, undefined, away))).toEqual([6]);
    const rows = fold(messages, false, undefined, away);
    expect(marked(rows)).toEqual([9]);
    expect([4, 6, 9, 11].map(i => rows[i].kind)).toEqual(Array(4).fill('message'));
    expect(marked(fold(messages, false, new Set(['7']), away))).toEqual([9]);
    expect(marked(fold(messages, true, undefined, away))).toEqual([]);
    expect(marked(fold(messages, false, undefined, { ...away, leftAt: messages[9].createdAt.getTime() }))).toEqual([]);
    expect(marked(infosFor(messages, null))).toEqual([]);
    const next = [...messages, msg(12, { type: 'user_message', promptActor: 'human', text: 'Continue' }), msg(13, { text: 'Done' })];
    expect(marked(fold(next, false, undefined, away))).toEqual([]);
  });

  it('leaves a plain answer without steps unfolded', () => {
    const infos = fold([msg(0, { type: 'user_message', text: 'hi' }), msg(1, { text: 'Hello.' })], false);
    expect(infos[1].fold).toBeUndefined();
  });

  it('describes the running turn: the tool in flight, the step count and the newest calls', () => {
    const messages = [...finished().slice(0, 3), tool(3, 'Bash', 'running', { command: 'pnpm test' })];
    const live = describeLiveTurn(messages, 0, new Set(), 1);
    expect(live).toMatchObject({ label: 'Run command · pnpm test', steps: 2 });
    expect(live.log).toEqual([{ index: 3, text: 'Run command · pnpm test', state: 'running' }]);
    messages.push(msg(4, { text: '## Plan\n- Next I check the **build** output.' }));
    // The newest narration is on screen as text already, so the box does not echo it.
    expect(describeLiveTurn(messages, 0, new Set()).label).toBe('Thinking…');
    messages[3] = { ...messages[3], toolCall: { ...messages[3].toolCall!, status: 'completed' } };
    messages.push(tool(5, 'Bash', 'completed', { command: 'pnpm build' }));
    expect(describeLiveTurn(messages, 0, new Set()).label).toBe('Next I check the build output.');
  });
});
