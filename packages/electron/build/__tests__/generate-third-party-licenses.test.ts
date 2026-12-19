// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const { walkDependencyTree, serializeInventory, loadApprovals, applyApprovals } = require_('../generate-third-party-licenses.js');

function collect(includeOptionalDependencies: boolean): string[] {
  const packages = {
    'packages/example': {
      dependencies: { required: '1.0.0' },
      optionalDependencies: { optional: '1.0.0' },
    },
    'node_modules/required': {
      version: '1.0.0',
      dependencies: { transitive: '1.0.0' },
      optionalDependencies: { platformOnly: '1.0.0' },
    },
    'node_modules/optional': {
      version: '1.0.0',
      dependencies: { optionalTransitive: '1.0.0' },
    },
    'node_modules/transitive': { version: '1.0.0' },
    'node_modules/platformOnly': { version: '1.0.0' },
    'node_modules/optionalTransitive': { version: '1.0.0' },
  };
  const collected = new Map();

  walkDependencyTree(
    'packages/example',
    packages,
    new Set(),
    collected,
    includeOptionalDependencies,
  );

  return [...collected.values()]
    .map((record) => record.name)
    .sort();
}

describe('third-party license dependency traversal', () => {
  it('retains identical audit bytes across repeated checks but emits changed license evidence', () => {
    const old = { generatedAt: 'earlier', packages: [{ name: 'example', license: 'MIT' }] };
    const text = JSON.stringify(old, null, 2) + '\n';
    expect(serializeInventory({ ...old, generatedAt: 'later' }, text)).toBe(text);
    const updated = { generatedAt: 'later', packages: [{ name: 'example', license: 'GPL-3.0' }] };
    expect(JSON.parse(serializeInventory(updated, text))).toEqual(updated);
    expect(JSON.parse(serializeInventory(updated, 'invalid metadata'))).toEqual(updated);
  });
  it('includes direct optional dependencies of a packaged workspace', () => {
    expect(collect(true)).toEqual([
      'optional',
      'optionalTransitive',
      'required',
      'transitive',
    ]);
  });

  it('does not include optional platform packages from transitive dependencies', () => {
    expect(collect(true)).not.toContain('platformOnly');
  });
});

describe('versioned license exceptions', () => {
  it('keeps the web-push source available and requires a new review if the version or license changes or the notice is missing', () => {
    const reviewed = {
      name: 'web-push', version: '3.6.7', selectedLicense: 'MPL-2.0',
      licenseFiles: [{ text: 'MPL notice' }], reviewRequired: true, approvalReason: null,
    };
    const changed = [
      { ...reviewed, version: '3.6.8' },
      { ...reviewed, selectedLicense: 'GPL-3.0' },
      { ...reviewed, licenseFiles: [] },
    ];
    applyApprovals([reviewed, ...changed], loadApprovals());
    expect(reviewed.reviewRequired).toBe(false);
    expect(reviewed.approvalReason).toContain('https://registry.npmjs.org/web-push/-/web-push-3.6.7.tgz');
    for (const record of changed) expect(record.reviewRequired).toBe(true);
  });
});
