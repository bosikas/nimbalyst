import { AISessionsRepository } from "@nimbalyst/runtime/storage/repositories/AISessionsRepository";
import { getSessionStateManager } from "@nimbalyst/runtime/ai/server/SessionStateManager";
import { ProviderFactory } from "@nimbalyst/runtime/ai/server/ProviderFactory";
import { sessionInbox } from "../../services/ai/sessionInboxService";
import { MAX_INBOX_WAIT_MS } from "../../services/ai/sessionInbox";
import { extractCodexTurnMetadataFromRequest } from "./codexToolCallResolver";

export async function handleConsumeSessionInbox(
  sessionId: string | undefined,
  request: {
    params: {
      arguments?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    };
  },
  signal?: AbortSignal
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const args = request.params.arguments ?? {};
  const waitMs = args.waitMs;
  if (
    !sessionId ||
    Object.keys(args).some((key) => key !== "checkpointId" && key !== "waitMs") ||
    typeof args.checkpointId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(args.checkpointId) ||
    (waitMs !== undefined && (typeof waitMs !== "number" || !Number.isInteger(waitMs) ||
      waitMs < 0 || waitMs > MAX_INBOX_WAIT_MS))
  )
    throw new Error(
      `consume_session_inbox requires a checkpointId (1-100 letters, digits, underscores or hyphens) and accepts optional waitMs (0-${MAX_INBOX_WAIT_MS}). It is bound to the calling session.`
    );
  const session = await AISessionsRepository.get(sessionId);
  const state = getSessionStateManager().getSessionState(sessionId);
  if (!session?.workspacePath || state?.status !== "running")
    throw new Error(
      "Inbox consumption requires a running turn; finish interactive input first"
    );
  const native = extractCodexTurnMetadataFromRequest(request);
  const toolUseId = request.params._meta?.["claudecode/toolUseId"];
  // Vibe's MCP request carries no native tool ID. Use the live ACP session
  // ID, which is available before its asynchronous database update completes.
  const identity = session.provider === "mistral-vibe"
    ? { vibeSessionId: ProviderFactory.getProvider("mistral-vibe", sessionId)?.getProviderSessionData?.(sessionId)?.providerSessionId }
    : {
        toolUseId: typeof toolUseId === "string" ? toolUseId : undefined,
        nativeTurnId: native?.turnId,
        nativeThreadId: native?.threadId,
      };
  if (!identity.vibeSessionId && !identity.nativeTurnId && !identity.toolUseId)
    throw new Error("This provider has no verifiable inbox tool invocation");
  const text = await sessionInbox.consume(sessionId, session.workspacePath, {
    checkpointId: args.checkpointId,
    waitMs,
    signal,
    ...identity,
  });
  return { content: [{ type: "text", text }] };
}
