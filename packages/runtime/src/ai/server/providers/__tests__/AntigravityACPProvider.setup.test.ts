// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { ANTIGRAVITY_AUTH_MESSAGE, ANTIGRAVITY_INSTALL_MESSAGE, AntigravityACPProtocol } from '../../protocols/AntigravityACPProtocol';
import { AntigravityACPProvider } from '../AntigravityACPProvider';
import { HeadlessCliAgentProvider } from '../HeadlessCliAgentProvider';
import { MistralVibeACPProtocol } from '../../protocols/MistralVibeACPProtocol';
import { MistralVibeProvider } from '../MistralVibeProvider';

const noLoaders = {
  mcpConfigLoader: null,
  shellEnvironmentLoader: null,
  enhancedPathLoader: null,
  executablePathLoader: null,
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  AntigravityACPProvider.configureLoaders(noLoaders);
});

it.each([
  ['Antigravity', AntigravityACPProvider, AntigravityACPProtocol],
  ['Mistral Vibe', MistralVibeProvider, MistralVibeACPProtocol],
] as const)('%s releases the ACP child after idle time and cancels eviction while a turn is open', async (_name, Provider, Protocol) => {
  vi.useFakeTimers();
  vi.spyOn(HeadlessCliAgentProvider.prototype, 'sendMessage').mockImplementation(async function* () {
    yield { type: 'text', content: 'turn output' };
  });
  const destroy = vi.spyOn(Protocol.prototype, 'destroy');
  const provider = new Provider();
  const first = provider.sendMessage('first');
  await first.next();
  await first.next();
  await vi.advanceTimersByTimeAsync(59_000);
  expect(destroy).not.toHaveBeenCalled();

  const second = provider.sendMessage('second');
  await second.next();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(destroy).not.toHaveBeenCalled();
  await second.next();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(destroy).toHaveBeenCalledOnce();

  const third = provider.sendMessage('third');
  await third.next();
  await third.next();
  provider.destroy();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(destroy).toHaveBeenCalledTimes(2);
});

it('discovers and checks the account catalog with no Nimbalyst key', async () => {
  AntigravityACPProvider.configureLoaders({ ...noLoaders, executablePathLoader: () => '/test/agy' });
  const catalog = [{ id: 'antigravity-acp:flash', name: 'Flash', provider: 'antigravity-acp' }] as const;
  const discover = vi.spyOn(AntigravityACPProtocol.prototype, 'discoverModels').mockResolvedValue([...catalog]);

  await expect(AntigravityACPProvider.getModels(undefined, '/project')).resolves.toEqual(catalog);
  await expect(AntigravityACPProvider.checkSetup(undefined, '/project')).resolves.toBeUndefined();
  expect(discover.mock.calls).toEqual([['/project'], ['/project']]);
});

it('surfaces CLI installation separately from a missing Google sign-in', async () => {
  const resolve = vi.spyOn(AntigravityACPProvider.prototype as unknown as { resolveExecutable(): string | undefined }, 'resolveExecutable');
  resolve.mockReturnValueOnce(undefined);
  await expect(AntigravityACPProvider.checkSetup()).rejects.toThrow(ANTIGRAVITY_INSTALL_MESSAGE);

  resolve.mockReturnValue('/test/agy');
  vi.spyOn(AntigravityACPProtocol.prototype, 'discoverModels').mockRejectedValue(new Error(ANTIGRAVITY_AUTH_MESSAGE));
  await expect(AntigravityACPProvider.checkSetup()).rejects.toThrow(ANTIGRAVITY_AUTH_MESSAGE);
});
