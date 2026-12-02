import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MCP_CORE } from '../../services/mcpTopology';

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * MCP server names declared as `[mcp_servers.<name>]` tables in a Codex
 * config.toml. Codex loads these itself, next to the servers Nimbalyst passes,
 * so an MCP allowlist has to switch them off explicitly. Only bare-key names
 * are returned: they are the only ones a `-c mcp_servers.<name>.enabled=false`
 * override can address unquoted on both Codex transports.
 */
export function codexConfigMcpServerNames(raw: string): string[] {
  const names = new Set<string>();
  for (const match of raw.matchAll(/^\s*\[\s*mcp_servers\.("?)([^"\].\s]+)\1\s*[\].]/gm)) {
    if (BARE_KEY.test(match[2])) names.add(match[2]);
  }
  return [...names];
}

export function readCodexConfigMcpServerNames(codexHome?: string): string[] {
  try {
    const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    return codexConfigMcpServerNames(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Config.toml servers to disable for a session with an MCP allowlist. A name
 * matches the allowlist verbatim or in the underscore form Nimbalyst gives
 * passed servers. No allowlist disables nothing.
 */
export function codexServersOutsideAllowlist(
  configured: readonly string[],
  allowlist: readonly string[] | undefined,
): string[] {
  if (!allowlist) return [];
  const allowed = new Set([MCP_CORE, ...allowlist].flatMap(name => [name, name.replace(/[^A-Za-z0-9_-]+/g, '_')]));
  return configured.filter(name => !allowed.has(name));
}
