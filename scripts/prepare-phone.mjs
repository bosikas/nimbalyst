// Run from the checkout on the PC that serves the workspace. No changes to Serve or the source config.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

export function phoneConfig(base, workspacePath, status) {
  const name = status.Self?.DNSName?.replace(/\.$/, '');
  if (status.BackendState !== 'Running' || !name || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(name))
    throw Error('Sign in to Tailscale on this PC and enable MagicDNS first.');
  if (!isAbsolute(workspacePath)) throw Error('Choose an absolute workspace path.');
  const entries = Array.isArray(base) ? base : [base];
  if (entries.some(entry => entry.phoneOrigin || entry.port === 17866))
    throw Error('Phone access or port 17866 is already configured.');
  return [...entries, { workspacePath, port: 17866, phoneOrigin: 'https://' + name, token: randomBytes(32).toString('hex') }];
}

async function prepare() {
  const [source, workspace, dest] = process.argv.slice(2);
  if (!source || !workspace || !dest) throw Error('Usage: node scripts/prepare-phone.mjs SOURCE WORKSPACE NEW_CONFIG');
  const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' }));
  const base = JSON.parse(await readFile(source, 'utf8'));
  const config = phoneConfig(base, await realpath(workspace), status);
  await writeFile(dest, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log('Prepared a private config for ' + config.at(-1).phoneOrigin);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  prepare().catch(error => {
    console.error(error instanceof SyntaxError ? 'Invalid configuration or Tailscale response.' : error.message);
    process.exitCode = 1;
  });
