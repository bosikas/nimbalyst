import { describe, expect, it } from 'vitest';
import { openCodeSessionToolRules } from '../openCodeSessionToolRules';

describe('openCodeSessionToolRules', () => {
  it('sends no rules for a session without limits', () => {
    expect(openCodeSessionToolRules(['nimbalyst', 'github'], undefined, false)).toBeUndefined();
  });

  it('denies provisioned servers outside the allowlist by sanitized tool prefix, keeping core', () => {
    expect(openCodeSessionToolRules(['nimbalyst', 'nimbalyst-awm', 'my.server', 'github'], ['github'], false))
      .toEqual({ 'nimbalyst-awm_*': false, 'my_server_*': false });
  });

  it('denies edit, bash and subagents for read-only', () => {
    expect(openCodeSessionToolRules([], undefined, true)).toEqual({ edit: false, bash: false, task: false });
  });
});
