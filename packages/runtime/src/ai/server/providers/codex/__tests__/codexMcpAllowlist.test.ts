import { describe, expect, it } from 'vitest';
import { codexConfigMcpServerNames, codexServersOutsideAllowlist } from '../codexMcpAllowlist';

describe('codexConfigMcpServerNames', () => {
  it('reads bare-key and quoted server tables, including sub-tables, once each', () => {
    const raw = [
      '[mcp_servers.github]',
      'command = "gh"',
      '[mcp_servers.github.env]',
      '[mcp_servers."context-mode"]',
      '  [ mcp_servers.linear ]',
      '[mcp_servers."has space"]',
      '[profiles.mcp_servers.fake]',
      '# [mcp_servers.commented]',
    ].join('\n');
    expect(codexConfigMcpServerNames(raw)).toEqual(['github', 'context-mode', 'linear']);
  });
});

describe('codexServersOutsideAllowlist', () => {
  it('disables nothing without an allowlist', () => {
    expect(codexServersOutsideAllowlist(['github'], undefined)).toEqual([]);
  });

  it('keeps core nimbalyst and allowlisted names, verbatim or underscore form', () => {
    expect(codexServersOutsideAllowlist(['nimbalyst', 'github', 'nimbalyst-awm', 'my_server', 'linear'], ['nimbalyst-awm', 'my.server', 'linear']))
      .toEqual(['github']);
  });
});
