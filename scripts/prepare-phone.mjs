// Run from the checkout on the PC that serves the workspace. No changes to Serve or the source config.
import { randomBytes } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

export function phoneConfig(base, workspacePath) {
  if (!isAbsolute(workspacePath)) throw Error('Choose an absolute workspace path.');
  const entries = Array.isArray(base) ? base : [base];
  if (entries.some(entry => entry.managePhone || entry.phoneOrigin || entry.port === 17866))
    throw Error('Phone access or port 17866 is already configured.');
  return [...entries, { workspacePath, port: 17866, managePhone: true, token: randomBytes(32).toString('hex') }];
}

async function prepare() {
  const [source, workspace, dest] = process.argv.slice(2);
  if (!source || !workspace || !dest) throw Error('Usage: node scripts/prepare-phone.mjs SOURCE WORKSPACE NEW_CONFIG');
  const base = JSON.parse(await readFile(source, 'utf8'));
  const config = phoneConfig(base, await realpath(workspace));
  await writeFile(dest, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log('Prepared private phone settings. Finish setup in Nimbalyst under Mobile App.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  prepare().catch(error => {
    console.error(error instanceof SyntaxError ? 'Invalid configuration or Tailscale response.' : error.message);
    process.exitCode = 1;
  });
