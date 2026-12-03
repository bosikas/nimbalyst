// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { __resetHeadlessAgentAvailabilityForTests } from '../../services/ai/headlessAgentAvailability';
import { getDefaultAIModel, setDefaultAIModel } from '../store';

const { settings } = vi.hoisted(() => ({ settings: new Map<string, unknown>() }));
vi.mock('electron-store', () => ({
  default: class {
    path = '/mock/path/settings.json';
    get(key: string) { return settings.get(key); }
    set(key: string, value: unknown) { settings.set(key, value); }
  },
}));

afterEach(() => {
  settings.clear();
  __resetHeadlessAgentAvailabilityForTests();
});

it('defaults to signed-in Antigravity without saving a model preference', () => {
  __resetHeadlessAgentAvailabilityForTests({ 'antigravity-acp': { installed: true, signedIn: true } });
  expect(getDefaultAIModel()).toBe('antigravity-acp:default');
  expect(settings.has('defaultAIModel')).toBe(false);
  setDefaultAIModel('openai-codex-acp:gpt-test');
  expect(getDefaultAIModel()).toBe('openai-codex-acp:gpt-test');
});

it('leaves the fallback alone when signed out or opted out', () => {
  __resetHeadlessAgentAvailabilityForTests({ 'antigravity-acp': { installed: true, signedIn: false } });
  expect(getDefaultAIModel()).toBeUndefined();
  __resetHeadlessAgentAvailabilityForTests({ 'antigravity-acp': { installed: true, signedIn: true } });
  settings.set('providerSettings.antigravity-acp', { enabled: false });
  expect(getDefaultAIModel()).toBeUndefined();
  settings.set('providerSettings.antigravity-acp', { enabled: true, hiddenModels: ['antigravity-acp:default'] });
  expect(getDefaultAIModel()).toBeUndefined();
});
