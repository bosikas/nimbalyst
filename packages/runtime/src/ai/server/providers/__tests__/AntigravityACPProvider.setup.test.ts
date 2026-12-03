// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { ANTIGRAVITY_AUTH_MESSAGE, ANTIGRAVITY_INSTALL_MESSAGE, AntigravityACPProtocol } from '../../protocols/AntigravityACPProtocol';
import { AntigravityACPProvider } from '../AntigravityACPProvider';

const noLoaders = {
  mcpConfigLoader: null,
  shellEnvironmentLoader: null,
  enhancedPathLoader: null,
  executablePathLoader: null,
};

afterEach(() => {
  vi.restoreAllMocks();
  AntigravityACPProvider.configureLoaders(noLoaders);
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
