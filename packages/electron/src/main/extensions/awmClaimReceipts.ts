import { extensionServerConfigKey } from '@nimbalyst/runtime/ai/server/services/mcpTopology';
import { getBackendTools, isBackendToolVisibleTo, type BackendToolDefinition } from '../mcp/backendToolRegistry';
import { sameWorkspaceIdentity } from '../utils/workspaceIdentity';

/**
 * T4 host evidence for AWM writer claims: which Backlog tools an AWM-owned
 * session can call, and what the conditional claim tool actually answered when
 * that session called it. Receipts are in memory only; a host restart loses
 * them, and AWM treats a missing receipt as uncertain and reconciles.
 */
export const AWM_EXTENSION_ID = 'com.marius.awm';
const BACKLOG_EXTENSION_ID = 'com.marius.backlog';
const CLAIM_METHOD = 'claim_if_status';
const PER_SESSION = 16;
const MAX_SESSIONS = 1024;

export type ClaimToolReceipt = {
  seq: number; at: string; tool: string; args: Record<string, unknown>; isError: boolean; text: string; answer?: unknown;
};
const journal = new Map<string, { workspacePath: string; receipts: ClaimToolReceipt[] }>();
let seq = 0;

export const isClaimTool = (entry: BackendToolDefinition) =>
  entry.extensionId === BACKLOG_EXTENSION_ID && entry.method === CLAIM_METHOD;

/** The name the model calls: the extension's MCP server key plus the sanitized tool name. */
export const modelToolName = (entry: BackendToolDefinition) =>
  `mcp__${extensionServerConfigKey(entry.extensionId.split('.').pop()!)}__${entry.name.replace(/\./g, '_')}`;

/** Backlog tools registered in this workspace and visible to a session owned by `ownerExtensionId`. */
export function backlogToolsFor(workspacePath: string, ownerExtensionId: string | null): string[] {
  return getBackendTools(workspacePath)
    .filter((t) => t.extensionId === BACKLOG_EXTENSION_ID && isBackendToolVisibleTo(t, ownerExtensionId))
    .map(modelToolName)
    .sort();
}

/** Called by the backend tool handler after an AWM-owned agent session's claim tool call returns. */
export function recordClaimToolCall(
  sessionId: string, workspacePath: string, entry: BackendToolDefinition,
  args: Record<string, unknown>, text: string, isError: boolean,
): void {
  let answer: unknown;
  if (!isError) { try { answer = JSON.parse(text); } catch { /* raw text stays in the receipt */ } }
  const slot = journal.get(sessionId) ?? { workspacePath, receipts: [] };
  journal.delete(sessionId);
  slot.receipts.push({ seq: ++seq, at: new Date().toISOString(), tool: modelToolName(entry),
    args: structuredClone(args), isError, text, ...(answer !== undefined ? { answer } : {}) });
  if (slot.receipts.length > PER_SESSION) slot.receipts.shift();
  journal.set(sessionId, slot);
  if (journal.size > MAX_SESSIONS) journal.delete(journal.keys().next().value!);
}

/** Model names of the conditional claim tools a session owned by `ownerExtensionId` can call here. */
export function claimToolNamesFor(workspacePath: string, ownerExtensionId: string | null): string[] {
  return getBackendTools(workspacePath)
    .filter((t) => isClaimTool(t) && isBackendToolVisibleTo(t, ownerExtensionId))
    .map(modelToolName);
}

export function claimReceiptsFor(sessionId: string, workspacePath: string): ClaimToolReceipt[] {
  const slot = journal.get(sessionId);
  return slot && sameWorkspaceIdentity(slot.workspacePath, workspacePath) ? structuredClone(slot.receipts) : [];
}

/** Test-only. */
export function _resetClaimReceipts(): void { journal.clear(); seq = 0; }
