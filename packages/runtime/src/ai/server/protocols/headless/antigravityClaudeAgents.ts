import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parse } from 'yaml';
import type { MCPServerConfig } from '../ProtocolInterface';
import { writeAntigravityProfileFile } from './antigravityProfileFiles';
import { writeAntigravityScopedMcpHook, type AntigravityMcpGrant } from './antigravityScopedMcpHook';

const nativeTools: Readonly<Record<string, string>> = {
  Agent: 'invoke_subagent',
  Bash: 'run_command',
  Edit: 'edit_file',
  Glob: 'find_by_name',
  Grep: 'grep_search',
  MultiEdit: 'edit_file',
  Read: 'read_file',
  Task: 'invoke_subagent',
  WebFetch: 'search_web',
  WebSearch: 'search_web',
  Write: 'write_file',
};

interface ClaudeAgent {
  name: string;
  description: string;
  body: string;
  tools?: string[];
  disabledTools: string[];
  skills?: string[];
  mcp?: unknown[];
}

function toolList(value: unknown): string[] | undefined {
  if (typeof value === 'string') return value.split(',').map(name => name.trim()).filter(Boolean);
  return Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : undefined;
}

export async function readAntigravityClaudeAgents(workspace: string, userHome: string): Promise<ClaudeAgent[]> {
  const agents = new Map<string, ClaudeAgent>();
  for (const root of [userHome, workspace]) {
    const directory = join(root, '.claude', 'agents');
    const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const file of files.sort()) {
      if (!file.endsWith('.md')) continue;
      const source = await readFile(join(directory, file), 'utf8');
      const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source);
      if (!match) continue;
      let frontmatter: Record<string, unknown> | null;
      try {
        frontmatter = parse(match[1]);
      } catch {
        continue;
      }
      const name = frontmatter?.name ?? basename(file, '.md');
      if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(name)) continue;
      if (typeof frontmatter?.description !== 'string' || !frontmatter.description.trim()) continue;
      agents.set(name, {
        name, description: frontmatter.description, body: match[2],
        tools: toolList(frontmatter.tools),
        disabledTools: toolList(frontmatter.disallowedTools) ?? [],
        skills: toolList(frontmatter.skills),
        mcp: Array.isArray(frontmatter.mcpServers) ? frontmatter.mcpServers : undefined,
      });
    }
  }
  return [...agents.values()];
}

function collectMcp(
  profile: ClaudeAgent,
  available: Record<string, MCPServerConfig>,
  scoped: boolean,
) {
  const servers = new Map<string, MCPServerConfig>();
  const selectedTools = new Map<string, string[]>();
  for (const grant of profile.tools ?? []) {
    const match = /^mcp__(.+?)__(.+)$/.exec(grant);
    if (!match) continue;
    const [, name, tool] = match;
    if (!selectedTools.has(name)) selectedTools.set(name, []);
    selectedTools.get(name)!.push(tool);
  }
  const containsRestrictions = scoped || profile.mcp !== undefined || profile.tools !== undefined
    || profile.disabledTools.some(tool => tool.startsWith('mcp__'));
  if (!containsRestrictions) return undefined;
  const entries = profile.mcp ?? (profile.tools ? [...selectedTools.keys()] : Object.keys(available));
  for (const entry of entries) {
    const inline = entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.entries(entry) : [];
    const name = typeof entry === 'string' ? entry : inline.length === 1 ? inline[0][0] : undefined;
    if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) continue;
    if (profile.tools && !selectedTools.has(name)) continue;
    const config = Object.hasOwn(available, name) ? available[name]
      : !scoped && inline[0]?.[1] && typeof inline[0][1] === 'object' ? inline[0][1] as MCPServerConfig : undefined;
    if (config && !config.disabled) servers.set(name, config);
  }
  return [...servers].flatMap<AntigravityMcpGrant & Record<string, unknown>>(([name, config]) => {
    const grants = selectedTools.get(name);
    const enabledTools = grants?.filter(tool => tool !== '*');
    const disabledTools = profile.disabledTools.flatMap(tool => {
      const prefix = `mcp__${name}__`;
      return tool.startsWith(prefix) ? [tool.slice(prefix.length)] : [];
    });
    if (disabledTools.includes('*')) return [];
    const restrictions = {
      ...(enabledTools?.length && !grants?.includes('*') ? { enabledTools } : {}),
      ...(disabledTools.length ? { disabledTools } : {}),
    };
    if (typeof config.command === 'string' && config.command) {
      return [{ name, command: config.command, args: config.args, env: config.env, ...restrictions }];
    }
    if (typeof config.url !== 'string' || config.type === 'sse' || config.oauth) return [];
    return [{ name, serverUrl: config.url, headers: config.headers, ...restrictions }];
  });
}

export async function writeAntigravityClaudeAgents(
  directory: string,
  profiles: ClaudeAgent[],
  available: Record<string, MCPServerConfig>,
  scoped: boolean,
  approvalHook?: string,
  loadSkills?: (names: readonly string[]) => Promise<string[]>,
): Promise<string[]> {
  const nativeFiles = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const written = new Set<string>();
  for (const profile of profiles) {
    const imported = `nimbalyst-claude-${profile.name}`;
    const filename = `${imported}.md`;
    if (nativeFiles.some(entry => (entry.name === filename && entry.isSymbolicLink()) || entry.name === imported)) continue;
    const mcpServers = collectMcp(profile, available, scoped);
    const disabled = new Set(profile.disabledTools.map(tool => nativeTools[tool]));
    const tools = [...new Set([...(profile.tools ?? Object.keys(nativeTools))
      .filter(tool => !disabled.has(nativeTools[tool]))
      .flatMap(tool => Object.hasOwn(nativeTools, tool) ? [nativeTools[tool]] : []), 'send_message'])];
    const skills = profile.skills ? await loadSkills?.(profile.skills) : undefined;
    const mcpHook = mcpServers && await writeAntigravityScopedMcpHook(
      join(directory, '..', 'nimbalyst-agent-hooks'), imported, mcpServers, Object.keys(available),
    );
    const hooks = [approvalHook, mcpHook].filter(Boolean);
    const fields = {
      name: imported, description: profile.description, mainAgent: false, subagent: true, tools,
      ...(mcpServers ? { mcpServers, inheritMcp: false } : {}),
      ...(skills ? { skills, inheritCustomizations: false } : {}),
      ...(hooks.length ? { hooks } : {}),
    };
    const frontmatter = Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
    await writeAntigravityProfileFile(join(directory, filename), `---\n${frontmatter}\n---\n${profile.body}`);
    written.add(filename);
  }
  for (const entry of nativeFiles) {
    if (!entry.isFile() || !/^nimbalyst-claude-[\w-]+\.md$/.test(entry.name) || written.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if ((await lstat(path)).isFile()) await rm(path, { force: true });
  }
  return [...written].map(file => basename(file, '.md'));
}
