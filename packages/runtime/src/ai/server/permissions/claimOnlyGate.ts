/**
 * Claim-only turns (AWM T4, SPEC 4.1): while a session holds a claim-only
 * gate, its PreToolUse hook allows exactly one bound tool alias with exactly
 * the bound arguments and denies every other tool call, native or MCP, so no
 * edit, command or other mutation can run before the claim is answered.
 *
 * The gate lives in session metadata (written by the host's extension
 * session service), so it survives a host restart. The runtime reads it
 * through a loader the host installs; a failed read denies.
 */
export interface ClaimOnlyGate {
  tool: string;
  args: Record<string, unknown>;
}

export type ClaimOnlyGateLoader = (sessionId: string) => Promise<ClaimOnlyGate | null>;

let loader: ClaimOnlyGateLoader | null = null;

export function setClaimOnlyGateLoader(next: ClaimOnlyGateLoader | null): void {
  loader = next;
}

export function isClaimOnlyGateInstalled(): boolean {
  return loader !== null;
}

/** Key-order-independent JSON, for comparing tool arguments exactly. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map(k => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const decision = (permissionDecision: 'deny', permissionDecisionReason: string) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision, permissionDecisionReason },
});

/**
 * A deny decision for a gated session's call, or null when the call may go on
 * through the ordinary permission checks: the session has no claim-only gate
 * (ordinary turns are unchanged), or the call is exactly the bound claim. The
 * gate never grants anything the ordinary checks would refuse.
 */
export async function claimOnlyPreToolDecision(sessionId: string, toolName: unknown, toolInput: unknown) {
  if (!loader) return null;
  let gate: ClaimOnlyGate | null;
  try {
    gate = await loader(sessionId);
  } catch {
    return decision('deny', 'Claim-only turn: the gate could not be read, so no tool may run.');
  }
  if (!gate) return null;
  if (toolName === gate.tool && canonicalJson(toolInput ?? {}) === canonicalJson(gate.args)) return null;
  return decision('deny', `Claim-only turn: only ${gate.tool} with the bound arguments may run before the claim is answered.`);
}
