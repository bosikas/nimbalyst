import type { TranscriptViewMessage } from '../../../ai/server/types';
import { isInteractiveWidgetTool } from '../../../ai/server/interactivePromptTools';
import { isToolLikeMessage } from './messageTypeHelpers';
import { describeToolActivity, isBookkeepingTool, isToolActivityError } from './toolActivity';

export interface LiveTurnLogLine {
  index: number;
  text: string;
  state: 'running' | 'error' | 'done';
}

export interface LiveTurnStatus {
  /** One line naming what the agent is doing now; '' when nothing has happened yet. */
  label: string;
  steps: number;
  /** The newest tool calls, oldest first. */
  log: LiveTurnLogLine[];
}

const lastLine = (text: string): string => {
  const lines = text.split('\n').map(line => line.replace(/^\s*(?:[#>*-]+|\d+\.)\s*/, '').trim()).filter(Boolean);
  const line = (lines[lines.length - 1] ?? '').replace(/[*_`]/g, '');
  return line.length > 160 ? line.slice(0, 160) + '…' : line;
};

const toolLine = (message: TranscriptViewMessage): string => {
  const { title, target } = describeToolActivity([{ message, isExpanded: false }]);
  return target ? `${title} · ${target}` : title;
};

/**
 * Status of the running turn that follows `promptIndex`: the newest narration
 * line or the tool still in flight, the step count, and the last few calls.
 * Presentation only; reads the same messages the transcript renders.
 */
export function describeLiveTurn(
  messages: readonly TranscriptViewMessage[],
  promptIndex: number,
  supersededToolIndices: ReadonlySet<number>,
  limit = 5
): LiveTurnStatus {
  const tools: number[] = [];
  let lastText = -1;
  for (let k = promptIndex + 1; k < messages.length; k++) {
    const message = messages[k];
    if (isToolLikeMessage(message)) {
      if (message.toolCall && !supersededToolIndices.has(k) && !isInteractiveWidgetTool(message.toolCall.toolName) && !isBookkeepingTool(message.toolCall.toolName)) tools.push(k);
    } else if (message.type === 'assistant_message' && message.text?.trim()) {
      lastText = k;
    }
  }
  const lastTool = tools.length > 0 ? tools[tools.length - 1] : -1;
  const toolRunning = lastTool >= 0 && messages[lastTool].toolCall?.status === 'running';
  // The newest narration already shows in the chat as the turn's text, so the
  // box does not repeat it; it repeats an older one only when steps followed.
  const label = lastTool > lastText && toolRunning ? toolLine(messages[lastTool])
    : lastText > lastTool ? 'Thinking…'
    : lastText >= 0 ? lastLine(messages[lastText].text ?? '')
    : lastTool >= 0 ? toolLine(messages[lastTool]) : '';
  return {
    label,
    steps: tools.length,
    log: tools.slice(-limit).map(index => {
      const message = messages[index];
      return {
        index,
        text: toolLine(message),
        state: isToolActivityError(message) ? 'error' : message.toolCall?.status === 'running' ? 'running' : 'done',
      };
    }),
  };
}
