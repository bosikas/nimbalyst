// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  AI_PROVIDER_TYPES,
  isAgentProvider,
  shouldBlockStartedSessionProviderSwitch,
  resolveClaudeCodeModelVariant,
} from '../types';
import { ModelIdentifier } from '../ModelIdentifier';
import { ClaudeCodeProvider } from '../providers/ClaudeCodeProvider';
import { ClaudeCodeCliProvider } from '../providers/ClaudeCodeCliProvider';
import { ClaudeProvider } from '../providers/ClaudeProvider';
import { ProviderFactory } from '../ProviderFactory';

/**
 * Phase 0 wiring for the subscription/CLI Claude provider `claude-code-cli`
 * (NIM-805 / NIM-806). This is the new provider ID that runs the genuine
 * `claude` CLI on the user's subscription, alongside `claude-code` (Agent SDK,
 * API billing). It mirrors the openai-codex / openai-codex-acp precedent and
 * shares the Claude model variant namespace.
 */
describe('claude-code-cli provider wiring (Phase 0)', () => {
  it('is a registered provider type', () => {
    expect((AI_PROVIDER_TYPES as readonly string[]).includes('claude-code-cli')).toBe(true);
  });

  it('is treated as an agent provider', () => {
    expect(isAgentProvider('claude-code-cli')).toBe(true);
  });

  it('locks billing: cannot switch between claude-code and claude-code-cli once a session has messages', () => {
    // Switching across the billing axis mid-session must be blocked.
    expect(shouldBlockStartedSessionProviderSwitch('claude-code', 'claude-code-cli', true)).toBe(true);
    expect(shouldBlockStartedSessionProviderSwitch('claude-code-cli', 'claude-code', true)).toBe(true);
    // No messages yet -> creation-time choice is allowed.
    expect(shouldBlockStartedSessionProviderSwitch('claude-code', 'claude-code-cli', false)).toBe(false);
  });

  describe('model identifiers share the Claude variant namespace', () => {
    it('parses claude-code-cli variants', () => {
      const id = ModelIdentifier.parse('claude-code-cli:opus');
      expect(id.provider).toBe('claude-code-cli');
      expect(id.model).toBe('opus');
      expect(id.baseVariant).toBe('opus');
      expect(id.isExtendedContext).toBe(false);
    });

    it('supports the -1m extended-context suffix', () => {
      const id = ModelIdentifier.parse('claude-code-cli:sonnet-1m');
      expect(id.baseVariant).toBe('sonnet');
      expect(id.isExtendedContext).toBe(true);
    });

    it('supports fable-1m — the only way to get the 1M window on Fable through the CLI', () => {
      const id = ModelIdentifier.parse('claude-code-cli:fable-1m');
      expect(id.baseVariant).toBe('fable');
      expect(id.isExtendedContext).toBe(true);
    });

    it('rejects invalid variants', () => {
      expect(() => ModelIdentifier.parse('claude-code-cli:not-a-variant')).toThrow('Invalid Claude Code variant');
    });

    it('has a parseable default model', () => {
      const id = ModelIdentifier.getDefaultModelId('claude-code-cli');
      // Default is plain opus, not opus-1m: we never silently send paid 1M context.
      expect(id).toBe('claude-code-cli:opus');
      expect(() => ModelIdentifier.parse(id)).not.toThrow();
    });
  });

  it.each([
    ['claude-code', ClaudeCodeProvider],
    ['claude-code-cli', ClaudeCodeCliProvider],
  ] as const)('lists and routes Opus and Sonnet 5.6 separately from 5.5 for %s', async (provider, catalog) => {
    const models = await catalog.getModels();
    const sonnet = `${provider}:sonnet-5-6`;
    expect(models.find(model => model.id === sonnet)).toMatchObject({ contextWindow: 1_000_000 });
    expect(resolveClaudeCodeModelVariant(sonnet, 'opus')).toBe('claude-sonnet-5-6');
    for (const suffix of ['', '-1m']) {
      const id = `${provider}:opus-5-6${suffix}`;
      expect(models.find(model => model.id === id)).toMatchObject({
        name: expect.stringContaining('Opus 5.6'),
        contextWindow: 1_000_000,
      });
      expect(resolveClaudeCodeModelVariant(id, 'opus')).toBe(suffix ? 'claude-opus-5-6[1m]' : 'claude-opus-5-6');
    }
    expect(resolveClaudeCodeModelVariant(`${provider}:opus-5-5`, 'opus')).toBe('claude-opus-5-5');
  });

  it.each(['opus', 'sonnet'])('lists and accepts %s 5.6 in Claude Chat', family => {
    const id = `claude:claude-${family}-5-6`;
    expect(ClaudeProvider.getModels().find(model => model.id === id)).toMatchObject({ contextWindow: 1_000_000 });
    expect(ClaudeProvider.isModelAllowed(id)).toBe(true);
    expect(ClaudeProvider.supportsTemperature(`claude-${family}-5-6`)).toBe(false);
  });

  describe('resolveClaudeCodeModelVariant accepts claude-code-cli', () => {
    it('resolves a plain variant', () => {
      expect(resolveClaudeCodeModelVariant('claude-code-cli:opus', 'opus')).toBe('claude-opus-5-5');
    });

    it('appends the [1m] beta marker for extended context', () => {
      expect(resolveClaudeCodeModelVariant('claude-code-cli:sonnet-1m', 'opus')).toBe('claude-sonnet-5-5[1m]');
    });

    it('passes custom gateway models through verbatim and still rejects unknown ids', () => {
      expect(resolveClaudeCodeModelVariant('claude-code:custom/Fast', 'opus')).toBe('Fast');
      expect(resolveClaudeCodeModelVariant('claude-code:custom/opus-1m', 'opus')).toBe('opus-1m');
      expect(() => resolveClaudeCodeModelVariant('claude-code:Fast', 'opus')).toThrow(/Unsupported Claude Agent model/);
    });
  });

  it('the factory can construct a claude-code-cli provider', () => {
    const provider = ProviderFactory.createProvider('claude-code-cli', 'wiring-test-session') as unknown as {
      getProviderName(): string;
    };
    expect(provider).toBeTruthy();
    expect(provider.getProviderName()).toBe('claude-code-cli');
    ProviderFactory.destroyProvider('wiring-test-session', 'claude-code-cli');
  });
});
