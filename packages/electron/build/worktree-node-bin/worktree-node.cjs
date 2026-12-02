#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const managers = {
  npm: { directory: '--prefix', locks: ['npm-shrinkwrap.json', 'package-lock.json'], install: ['ci', '--prefer-offline', '--include=dev'] },
  pnpm: { directory: '--dir', locks: ['pnpm-lock.yaml'], install: ['install', '--frozen-lockfile', '--prefer-offline', '--prod=false'] },
  yarn: { directory: '--cwd', locks: ['yarn.lock'], install: ['install', '--frozen-lockfile'] },
  bun: { directory: '--cwd', locks: ['bun.lock', 'bun.lockb'], install: ['install', '--frozen-lockfile'] },
};

function linkedWorktree(start) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const git = path.join(dir, '.git');
    if (fs.existsSync(git)) {
      if (!fs.statSync(git).isFile()) return null;
      const result = spawnSync('git', ['rev-parse', '--absolute-git-dir', '--git-common-dir'], {
        cwd: dir,
        encoding: 'utf8',
      });
      if (result.status !== 0) return null;
      const [gitDir, commonDir] = result.stdout.trim().split('\n');
      return gitDir !== path.resolve(dir, commonDir) ? { root: dir, gitDir } : null;
    }
    if (dir === path.dirname(dir)) return null;
  }
}

function findProject(start, root, manager) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const lock = managers[manager].locks.map(name => path.join(dir, name)).find(file => fs.existsSync(file));
    const manifest = path.join(dir, 'package.json');
    if (lock && fs.existsSync(manifest)) return { dir, lock, manifest };
    // A package managed by a different tool must not inherit an outer lockfile.
    if (Object.entries(managers).some(([name, config]) =>
      name !== manager && config.locks.some(file => fs.existsSync(path.join(dir, file))))) return null;
    if (dir === root) return null;
  }
}

function run(binary, args, options = {}) {
  const result = spawnSync(binary, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function checkLocalModules(dir, root) {
  const modules = path.join(dir, 'node_modules');
  const stat = fs.lstatSync(modules, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink()) {
    throw new Error(`${modules} is a symlink. Move it aside before preparing this worktree.`);
  }
  for (const entry of fs.readdirSync(modules, { withFileTypes: true })) {
    const target = path.join(modules, entry.name);
    const packages = entry.isDirectory() && entry.name.startsWith('@')
      ? fs.readdirSync(target, { withFileTypes: true }).filter(item => item.isSymbolicLink())
        .map(item => path.join(target, item.name))
      : entry.isSymbolicLink() ? [target] : [];
    for (const packagePath of packages) {
      let resolved;
      try {
        resolved = fs.realpathSync(packagePath);
      } catch {
        return false;
      }
      const relative = path.relative(root, resolved);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
    }
  }
  return true;
}

function npmTreeMatchesLock(dir, entries) {
  return Object.entries(entries).every(([name, entry]) => {
    if (!name || entry.optional || entry.link || !entry.version) return true;
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, name, 'package.json'), 'utf8')).version === entry.version;
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
      throw error;
    }
  });
}

async function prepare(binary, manager, project, worktree) {
  const { dir, lock, manifest } = project;
  const key = createHash('sha256').update(worktree.gitDir).update('\0').update(dir).digest('hex');
  const cache = path.join(os.tmpdir(), `nimbalyst-node-${process.getuid()}`);
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const cacheStat = fs.lstatSync(cache);
  if (!cacheStat.isDirectory() || cacheStat.uid !== process.getuid() || (cacheStat.mode & 0o077)) {
    throw new Error(`Invalid dependency setup cache at ${cache}.`);
  }
  const marker = path.join(cache, key);
  const fingerprint = createHash('sha256').update(fs.readFileSync(lock)).update(fs.readFileSync(manifest)).digest('hex');
  const npmEntries = manager === 'npm' ? JSON.parse(fs.readFileSync(lock, 'utf8')).packages : undefined;
  const npmNeedsModules = npmEntries && Object.keys(npmEntries).some(name => name.startsWith('node_modules/'));
  const localTree = () => checkLocalModules(dir, worktree.root);
  const ready = () => {
    const local = localTree();
    if (npmEntries) {
      return (!npmNeedsModules || local) && npmTreeMatchesLock(dir, npmEntries);
    }
    return (local || (manager === 'yarn' && fs.existsSync(path.join(dir, '.pnp.cjs')))) &&
      fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === fingerprint;
  };
  if (ready()) return 0;

  const lease = marker + '.installing';
  const deadline = Date.now() + 600_000;
  while (true) {
    try {
      fs.mkdirSync(lease);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for dependency setup at ${lease}`);
      await delay(250);
    }
  }
  try {
    if (ready()) return 0;
    const declared = JSON.parse(fs.readFileSync(manifest, 'utf8')).packageManager;
    const args = manager === 'yarn' && /^yarn@[2-9]/.test(declared)
      ? ['install', '--immutable'] : managers[manager].install;
    const status = run(binary, args, {
      cwd: dir,
      env: { ...process.env, NIMBALYST_NODE_INSTALLING: '1' },
    });
    if (status === 0) {
      if (npmEntries ? !ready() : !localTree() && !(manager === 'yarn' && fs.existsSync(path.join(dir, '.pnp.cjs')))) {
        throw new Error(`The install did not produce local dependencies in ${dir}.`);
      }
      fs.writeFileSync(marker, fingerprint);
    }
    return status;
  } finally {
    fs.rmdirSync(lease);
  }
}

async function main() {
  const manager = path.basename(process.argv[1]);
  const args = process.argv.slice(2);
  const shimDir = fs.realpathSync(path.dirname(process.argv[1]));
  const binary = (process.env.PATH ?? '').split(path.delimiter).map(dir => path.join(dir, manager))
    .find(file => {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.realpathSync(path.dirname(file)) !== shimDir && fs.realpathSync(file) !== __filename;
      } catch {
        return false;
      }
    });
  if (!binary) throw new Error(`Cannot find ${manager} on PATH.`);
  const flag = managers[manager].directory;
  const cwdArg = args[0] === flag ? args[1] : args[0]?.startsWith(flag + '=') ? args[0].slice(flag.length + 1) : undefined;
  const command = cwdArg === undefined ? args : args.slice(args[0] === flag ? 2 : 1);
  const script = ['run', 'run-script'].includes(command[0]) ? command[1] : command[0];
  if (!process.env.NIMBALYST_NODE_INSTALLING && /^(build|test)(:|$)/.test(script ?? '')) {
    const cwd = fs.realpathSync(path.resolve(cwdArg ?? '.'));
    const worktree = linkedWorktree(cwd);
    const project = worktree && findProject(cwd, worktree.root, manager);
    if (project) {
      const status = await prepare(binary, manager, project, worktree);
      if (status !== 0) return status;
    }
  }
  return run(binary, args);
}

main().then(status => { process.exitCode = status; }, error => {
  console.error(`Worktree dependency setup: ${error.message}`);
  process.exitCode = 1;
});
