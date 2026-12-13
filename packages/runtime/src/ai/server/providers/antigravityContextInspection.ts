import type { ProtocolMessage, ProtocolSession } from '../protocols/ProtocolInterface';
import type { PreparedContextRequest } from './preparedContextInspection';

const latest = new Map<string, {
  request: PreparedContextRequest;
  instructions?: string;
  acceptedModel?: string;
  nativeSessionId: string;
}>();
const retainedSessions = 64;
const retainedCharacters = 16384;

export function recordAntigravityPreparedContext(
  session: ProtocolSession,
  message: ProtocolMessage,
  systemPrompt: string | undefined,
  attachmentCount: number,
  nativeInstructions = false,
): void {
  if (!message.sessionId) return;
  const guidance = systemPrompt ?? '';
  const request: PreparedContextRequest = {
    measuredAt: Date.now(),
    scope: 'Last Nimbalyst-prepared Antigravity CLI request, before native processing. Sizes are UTF-8 text bytes.',
    categories: [
      {
        name: 'Nimbalyst guidance',
        bytes: Buffer.byteLength(guidance),
        reason: nativeInstructions
          ? 'Appended natively to Antigravity system prompt via ACP _meta.antigravity.systemPrompt.append.'
          : 'Prepared as an ACP resource for this prompt (fallback for older Antigravity CLI versions).',
      },
      {
        name: 'User input and document additions',
        bytes: Buffer.byteLength(message.content),
        reason: 'Current input and document context included in the ACP text block.',
      },
    ],
    configuredMcpServers: session.deliveredMcpServerCount ?? 0,
    attachments: attachmentCount,
    nativeContext: 'Antigravity CLI assembles its system prompt, rules, native skills, lazy MCP tool catalog, and conversation history after receiving the ACP request.',
  };
  const instructions = guidance.length > retainedCharacters
    ? guidance.slice(0, retainedCharacters) + '\n[Preview truncated]'
    : guidance || undefined;

  latest.delete(message.sessionId);
  latest.set(message.sessionId, {
    request,
    instructions,
    acceptedModel: session.appliedModel,
    nativeSessionId: session.id,
  });
  if (latest.size > retainedSessions) latest.delete(latest.keys().next().value!);
}

export function readAntigravityPreparedContext(sessionId: string) {
  return latest.get(sessionId);
}
