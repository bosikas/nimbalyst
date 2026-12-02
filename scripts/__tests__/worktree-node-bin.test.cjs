const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const shims = path.resolve(__dirname, '../../packages/electron/build/worktree-node-bin');

test('npm installs missing worktree dependencies locally before the first test', { skip: process.platform === 'win32' }, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-node-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const main = path.join(temp, 'main');
  const checkout = path.join(temp, 'checkout');
  const bin = path.join(temp, 'bin');
  fs.mkdirSync(main);
  fs.mkdirSync(bin);
  const git = (...args) => execFileSync('git', args, { cwd: main, stdio: 'pipe' });
  git('init');
  fs.mkdirSync(path.join(main, 'nested'));
  fs.writeFileSync(path.join(main, 'nested/package.json'), '{}');
  fs.writeFileSync(path.join(main, 'nested/package-lock.json'), JSON.stringify({
    packages: { '': {}, 'node_modules/react': { version: '18.3.1' } },
  }));
  git('add', 'nested');
  git('-c', 'user.name=Worktree Test', '-c', 'user.email=worktree@example.test', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Fixture');
  git('worktree', 'add', '--detach', checkout, 'HEAD');
  const donor = path.join(main, 'nested/node_modules/react');
  fs.mkdirSync(donor, { recursive: true });
  fs.writeFileSync(path.join(donor, 'package.json'), '{"version":"18.3.1"}');
  const modules = path.join(checkout, 'nested/node_modules');
  fs.mkdirSync(modules);
  fs.symlinkSync(donor, path.join(modules, 'react'));
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
printf '%s\\n' "$*"
if [ "$1" = ci ]; then
  rm -f node_modules/react
  mkdir -p node_modules/react
  printf '{"version":"18.3.1"}' > node_modules/react/package.json
fi
`, { mode: 0o755 });
  const env = { ...process.env, PATH: [shims, bin, process.env.PATH].join(path.delimiter) };
  const npm = cwd => execFileSync('npm', ['test'], { cwd, env, encoding: 'utf8' });
  const project = path.join(checkout, 'nested');
  assert.equal(npm(path.join(main, 'nested')), 'test\n');
  assert.equal(npm(project), 'ci --prefer-offline --include=dev\ntest\n');
  assert.equal(npm(project), 'test\n');
  assert.equal(fs.realpathSync(path.join(modules, 'react')), path.join(fs.realpathSync(project), 'node_modules/react'));
  assert.ok(fs.existsSync(path.join(donor, 'package.json')));
  fs.rmSync(path.join(modules, 'react'), { recursive: true });
  assert.equal(execFileSync('npm', ['--prefix', 'nested', 'test'], { cwd: checkout, env, encoding: 'utf8' }),
    'ci --prefer-offline --include=dev\n--prefix nested test\n');
  fs.rmSync(modules, { recursive: true });
  fs.writeFileSync(path.join(project, 'package-lock.json'), '{"packages":{"":{}}}');
  assert.equal(npm(project), 'test\n');
});
