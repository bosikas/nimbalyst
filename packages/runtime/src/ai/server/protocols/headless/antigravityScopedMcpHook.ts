import { dirname, join } from 'node:path';
import { writeAntigravityProfileFile } from './antigravityProfileFiles';

export interface AntigravityMcpGrant {
  name: string;
  enabledTools?: string[];
  disabledTools?: string[];
}

// agy may expose parent ACP tools to subagents even with inheritMcp disabled.
// Check the transcribed native call before agy executes or delegates it.
const script = `const fs = require('node:fs');
const path = require('node:path');
const forceAsk = { decision: 'force_ask' };
const deny = { decision: 'deny', reason: 'This subagent is not allowed to use that MCP tool.' };
let result = deny;
try {
  const { grants, names } = JSON.parse(fs.readFileSync(path.join(__dirname, process.argv[2] + '.json'), 'utf8'));
  const { toolCall } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { name, args } = toolCall;
  let server = args?.ServerName;
  let tool = args?.ToolName;
  if (name.startsWith('mcp_')) {
    const qualified = name.slice(4);
    server = names.find(server => qualified.startsWith(server + '_'));
    tool = server && qualified.slice(server.length + 1);
  }
  const grant = grants.find(grant => grant.name === server);
  if (typeof tool === 'string' && tool && grant &&
      (!grant.enabledTools || grant.enabledTools.includes(tool)) &&
      !grant.disabledTools?.includes(tool)) result = forceAsk;
} catch {
  // An unrecognized MCP call is outside the profile's grants.
}
process.stdout.write(JSON.stringify(result));
`;

function command(scriptPath: string, key: string): string {
  if (process.platform === 'win32') {
    return `set "ELECTRON_RUN_AS_NODE=1" && "${process.execPath}" "${scriptPath}" ${key}`;
  }
  const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
  return `ELECTRON_RUN_AS_NODE=1 ${quote(process.execPath)} ${quote(scriptPath)} ${key}`;
}

export async function writeAntigravityScopedMcpHook(
  directory: string,
  key: string,
  grants: AntigravityMcpGrant[],
  exposedServers: string[],
): Promise<string> {
  const config = join(directory, `${key}.json`);
  const scriptPath = join(dirname(config), 'check-mcp.cjs');
  const names = [...new Set([...exposedServers, ...grants.map(grant => grant.name)])]
    .sort((left, right) => right.length - left.length);
  await writeAntigravityProfileFile(config, JSON.stringify({
    grants: grants.map(({ name, enabledTools, disabledTools }) => ({ name, enabledTools, disabledTools })),
    names,
  }));
  await writeAntigravityProfileFile(scriptPath, script);
  const hook = join(directory, `${key}-hooks.json`);
  await writeAntigravityProfileFile(hook, JSON.stringify({
    'nimbalyst-subagent-mcp': {
      PreToolUse: [{ matcher: 'call_mcp_tool|mcp_.*', hooks: [{ type: 'command', command: command(scriptPath, key) }] }],
    },
  }));
  return hook;
}
