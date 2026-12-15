// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';
import { BaseAgentProvider } from '../BaseAgentProvider';
import { CopilotCLIProvider } from '../CopilotCLIProvider';

describe('CopilotCLIProvider session ID capture', () => {
  afterEach(() => {
    CopilotCLIProvider.setCopilotPathLoader(null);
    CopilotCLIProvider.setEnhancedPathLoader(null);
    CopilotCLIProvider.setShellEnvironmentLoader(null);
    BaseAgentProvider.setTrustChecker(null as any);
    vi.restoreAllMocks();
  });

  it('persists provider session ID before turn 1 runs even if the turn errors', async () => {
    vi.spyOn(AISessionsRepository, 'get').mockResolvedValue(null);
    vi.spyOn(CopilotCLIProvider as any, 'isCopilotInstalled').mockReturnValue(true);
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' as any }));
    CopilotCLIProvider.setCopilotPathLoader(() => process.execPath);
    const protocol = {
      platform: 'copilot-cli',
      setCopilotPath: vi.fn(),
      setProcessEnv: vi.fn(),
      createSession: vi.fn().mockResolvedValue({ id: 'copilot-session-1', platform: 'copilot-cli' }),
      resumeSession: vi.fn(),
      sendMessage: vi.fn().mockImplementation(async function* () {
        throw new Error('turn 1 crashed');
      }),
    };

    const provider = new CopilotCLIProvider({ protocol: protocol as any });
    const received = vi.fn();
    provider.on('session:providerSessionReceived', received);
    await provider.initialize({ model: 'copilot-cli:gpt-5' });

    const chunks = [];
    for await (const chunk of provider.sendMessage('hello', undefined, 'copilot-err', [], process.cwd())) {
      chunks.push(chunk);
    }

    expect(chunks.some((c) => c.type === 'error')).toBe(true);
    expect(provider.getProviderSessionData('copilot-err').providerSessionId).toBe('copilot-session-1');
    expect(received).toHaveBeenCalledWith({
      sessionId: 'copilot-err',
      providerSessionId: 'copilot-session-1',
    });
  });
});
