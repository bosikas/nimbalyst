import type { SessionMeta } from "@nimbalyst/runtime/ai/adapters/sessionStore";

/** Normalize the lightweight IPC list into the renderer registry. */
export function sessionListMetadata(
  s: Partial<SessionMeta> & Pick<SessionMeta, "id" | "createdAt" | "updatedAt">,
  workspacePath: string
): SessionMeta {
  return {
    id: s.id,
    ...(s.remoteHostDeviceId && { remoteHostDeviceId: s.remoteHostDeviceId }),
    title: s.title || "Untitled Session",
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(typeof s.lastPromptAt === "number" && { lastPromptAt: s.lastPromptAt }),
    provider: s.provider || "claude",
    model: s.model,
    externalSource: s.externalSource,
    externalLastActivityAt: s.externalLastActivityAt,
    sessionType: s.sessionType || "session",
    agentRole: s.agentRole || "standard",
    createdBySessionId: s.createdBySessionId || null,
    coordinatorSessionId: s.coordinatorSessionId ?? null,
    messageCount: s.messageCount || 0,
    workspaceId: workspacePath,
    isArchived: s.isArchived || false,
    isPinned: s.isPinned || false,
    parentSessionId: s.parentSessionId || null,
    worktreeId: s.worktreeId || null,
    childCount: s.childCount || 0,
    descendantCount: s.descendantCount || 0,
    uncommittedCount: s.uncommittedCount || 0,
    ...(s.userWorkstream === true && { userWorkstream: true }),
    ...(s.ownerExtensionId && { ownerExtensionId: s.ownerExtensionId }),
    // Kanban board phase and tags from metadata JSONB
    ...(s.phase && { phase: s.phase }),
    ...(s.tags && { tags: s.tags }),
    // Linked tracker item IDs from metadata JSONB
    ...(s.linkedTrackerItemIds && {
      linkedTrackerItemIds: s.linkedTrackerItemIds,
    }),
    ...(s.contextUsage && { contextUsage: s.contextUsage }),
    ...(s.workSummary && { workSummary: s.workSummary }),
    generateSummary: s.generateSummary ?? true,
    autoArchiveAfterMinutes: s.autoArchiveAfterMinutes ?? 0,
    ...(s.agentRole && { agentRole: s.agentRole }),
    ...(s.coordinatorSessionId !== undefined && { coordinatorSessionId: s.coordinatorSessionId }),
    ...(s.createdBySessionId !== undefined && {
      createdBySessionId: s.createdBySessionId,
    }),
  };
}
