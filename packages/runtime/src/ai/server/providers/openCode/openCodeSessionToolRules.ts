import { MCP_CORE } from '../../services/mcpTopology';

/** OpenCode's MCP tool id segment: `catalog.ts` `sanitize` (v1.19). */
function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Session tool rules for OpenCode's prompt `tools` field. OpenCode stores them
 * as the session's permission ruleset (`{ permission, action, pattern: '*' }`),
 * evaluated after agent and config rules, and drops denied tools from the
 * model's tool list. That makes them per-session, unlike MCP registration,
 * which is per server and directory.
 *
 * - MCP allowlist: every Nimbalyst-provisioned server outside the allowlist is
 *   denied by its tool prefix (`<server>_*`). Core `nimbalyst` stays.
 * - Read-only: `edit` (also covers write and patch), `bash` and `task` are denied.
 *
 * Returns undefined when neither applies, so other sessions send no rules.
 */
export function openCodeSessionToolRules(
  provisionedServers: readonly string[],
  allowlist: readonly string[] | undefined,
  readOnly: boolean,
): Record<string, boolean> | undefined {
  const rules: Record<string, boolean> = {};
  if (allowlist) {
    const allowed = new Set([MCP_CORE, ...allowlist]);
    for (const name of provisionedServers) {
      if (!allowed.has(name)) rules[`${sanitize(name)}_*`] = false;
    }
  }
  if (readOnly) {
    rules.edit = false;
    rules.bash = false;
    // Subagents run in their own sessions, outside these rules.
    rules.task = false;
  }
  return Object.keys(rules).length > 0 ? rules : undefined;
}
