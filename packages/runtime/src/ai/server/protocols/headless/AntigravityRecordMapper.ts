import type { ProtocolEvent } from '../ProtocolInterface';
import { mapGrokAcpSessionUpdate } from './GrokBuildRecordMapper';
import { mapVibeSessionUpdate } from './MistralVibeRecordMapper';

export function normalizeAntigravityToolInput(input: Record<string, unknown>): Record<string, unknown> {
  // agy uses Path for native file tools, including Edit permission requests.
  return typeof input.Path === 'string' && !input.file_path
    ? { ...input, file_path: input.Path }
    : input;
}

export function mapAntigravitySessionUpdate(update: Record<string, unknown>, workspacePath: string): ProtocolEvent[] {
  if (update.sessionUpdate === 'usage_update') return mapVibeSessionUpdate(update);
  if (update.sessionUpdate === 'tool_call' && (update.kind === 'edit' || update.kind === 'read')) {
    const rawInput = update.rawInput;
    return mapGrokAcpSessionUpdate({
      ...update,
      title: update.kind === 'edit' ? 'Edit' : 'Read',
      rawInput: rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? normalizeAntigravityToolInput(rawInput as Record<string, unknown>)
        : rawInput,
    }, workspacePath);
  }
  return mapGrokAcpSessionUpdate(update, workspacePath);
}
