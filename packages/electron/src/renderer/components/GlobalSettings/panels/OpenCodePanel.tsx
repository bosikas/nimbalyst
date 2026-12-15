import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { ProviderConfig } from '../../Settings/SettingsView';
import { SettingsToggle } from '../SettingsToggle';
import { AlphaBadge, SETTINGS_ALPHA_TOOLTIP } from '../../common/AlphaBadge';
import type { OpenCodeFileConfig } from '@nimbalyst/runtime/ai/server';
import type {
  OpenCodeAuthStatus,
  OpenCodeDeviceLoginChallenge,
  OpenCodeDeviceLoginStatus,
} from '../../../../shared/openCodeUsage';
import {
  hiddenGutterItemsAtom,
  toggleGutterItemHiddenAtom,
} from '../../../store/atoms/appSettings';
import {
  openCodeAuthVersionAtom,
  openCodeUsageAtom,
} from '../../../store/atoms/openCodeUsageAtoms';
import { refreshOpenCodeUsage } from '../../../store/listeners/openCodeUsageListeners';
import { OpenCodeModelsSection } from './OpenCodeModelsSection';

interface OpenCodePanelProps {
  config: ProviderConfig;
  apiKeys: Record<string, string>;
  availableModels: any[];
  loading: boolean;
  onToggle: (enabled: boolean) => void;
  onApiKeyChange: (key: string, value: string) => void;
  onModelToggle: (modelId: string, enabled: boolean) => void;
  onSelectAllModels: (selectAll: boolean) => void;
  onTestConnection: () => Promise<void>;
  onConfigChange: (updates: Partial<ProviderConfig>) => void;
  /** Directory OpenCode discovers providers for. */
  workspacePath?: string;
  onModelVisibilityToggle: (modelId: string, visible: boolean) => void;
  onSetVisibilityForModels: (modelIds: string[], visible: boolean) => void;
}

type CLIStatus = 'checking' | 'installed' | 'not-installed' | 'installing' | 'install-error';
type LMStudioStatus = 'idle' | 'configuring' | 'success' | 'error';
type AuthMethod = 'oauth' | 'apikey';

interface OpenCodeConfigReadResponse {
  success: boolean;
  config?: OpenCodeFileConfig | null;
  configPath?: string;
  error?: string;
}

interface OpenCodeConfigMergeResponse {
  success: boolean;
  config?: OpenCodeFileConfig;
  error?: string;
}

interface OpenCodeLMStudioResponse {
  success: boolean;
  config?: OpenCodeFileConfig;
  modelIds?: string[];
  error?: string;
}

export function OpenCodePanel({
  config,
  apiKeys,
  onToggle,
  onApiKeyChange,
  onTestConnection,
  workspacePath,
  onModelVisibilityToggle,
  onSetVisibilityForModels,
}: OpenCodePanelProps) {
  const [cliStatus, setCLIStatus] = useState<CLIStatus>('checking');
  const [cliVersion, setCLIVersion] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  const [openCodeConfig, setOpenCodeConfig] = useState<OpenCodeFileConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [lmStudioStatus, setLmStudioStatus] = useState<LMStudioStatus>('idle');
  const [lmStudioMessage, setLmStudioMessage] = useState<string | null>(null);

  // Usage indicator visibility (same rail gutter single source of truth as Codex & Claude)
  const hiddenGutterItems = useAtomValue(hiddenGutterItemsAtom);
  const toggleGutterItemHidden = useSetAtom(toggleGutterItemHiddenAtom);
  const usageIndicatorEnabled = !hiddenGutterItems.includes('opencode-usage');
  const setUsageIndicatorEnabled = (checked: boolean) =>
    toggleGutterItemHidden({ id: 'opencode-usage', hidden: !checked });

  // OpenCode & OpenCode Go auth state
  const authVersion = useAtomValue(openCodeAuthVersionAtom);
  const usage = useAtomValue(openCodeUsageAtom);
  const [authStatus, setAuthStatus] = useState<OpenCodeAuthStatus | null>(null);
  const [authBusy, setAuthBusy] = useState<'checking' | 'oauth' | 'apikey' | 'logout' | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [selectedAuthMethod, setSelectedAuthMethod] = useState<AuthMethod>('oauth');
  const [pendingApiKey, setPendingApiKey] = useState('');
  const [deviceChallenge, setDeviceChallenge] = useState<OpenCodeDeviceLoginChallenge | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [catalogRefreshTrigger, setCatalogRefreshTrigger] = useState(0);

  const existingBridgeBaseUrl = openCodeConfig?.provider?.lmstudio?.options?.baseURL as string | undefined;

  const [lmStudioBaseUrl, setLmStudioBaseUrl] = useState<string>('http://127.0.0.1:1234');
  const seededFromConfig = useRef(false);
  useEffect(() => {
    if (seededFromConfig.current) return;
    if (existingBridgeBaseUrl) {
      setLmStudioBaseUrl(existingBridgeBaseUrl.replace(/\/v\d+\/?$/, ''));
      seededFromConfig.current = true;
    }
  }, [existingBridgeBaseUrl]);

  const checkCLI = useCallback(async () => {
    setCLIStatus('checking');
    try {
      const result = await window.electronAPI.invoke('cli:checkInstallation', 'opencode');
      if (result?.installed) {
        setCLIVersion(result.version || null);
        setCLIStatus('installed');
      } else {
        setCLIStatus('not-installed');
      }
    } catch {
      setCLIStatus('not-installed');
    }
  }, []);

  const refreshOpenCodeConfig = useCallback(async () => {
    try {
      const response = await window.electronAPI.invoke('opencode-config:read') as OpenCodeConfigReadResponse;
      if (response.success) {
        setOpenCodeConfig(response.config ?? null);
        setConfigError(null);
      } else {
        setConfigError(response.error ?? 'Failed to read OpenCode config');
      }
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const checkAuthStatus = useCallback(async () => {
    setAuthBusy('checking');
    setAuthError(null);
    try {
      const status = await window.electronAPI.invoke('opencode-auth:check-login') as OpenCodeAuthStatus;
      setAuthStatus(status);
      if (status.error) setAuthError(status.error);
      if (status.authMethod === 'apikey') setSelectedAuthMethod('apikey');
      else if (status.authMethod === 'oauth') setSelectedAuthMethod('oauth');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Failed to check OpenCode auth status');
    } finally {
      setAuthBusy(null);
    }
  }, []);

  useEffect(() => {
    void checkCLI();
    void refreshOpenCodeConfig();
  }, [checkCLI, refreshOpenCodeConfig]);

  useEffect(() => {
    if (!config.enabled) return;
    void checkAuthStatus();
  }, [config.enabled, checkAuthStatus, authVersion]);

  // Poll pending OAuth device flow
  useEffect(() => {
    if (!deviceChallenge) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const result = await window.electronAPI.invoke(
          'opencode-auth:poll-oauth',
          deviceChallenge.id,
        ) as OpenCodeDeviceLoginStatus;
        if (!active) return;
        if (result.status === 'completed') {
          setDeviceChallenge(null);
          setAuthError(null);
          setAuthNotice('Signed in to OpenCode. Discovering models…');
          if (result.authStatus) setAuthStatus(result.authStatus);
          else await checkAuthStatus();
          await refreshOpenCodeUsage();
          setCatalogRefreshTrigger((n) => n + 1);
        } else if (result.status !== 'pending') {
          setDeviceChallenge(null);
          setAuthError(result.error ?? 'OpenCode sign-in did not complete.');
        }
      } catch (err) {
        if (!active) return;
        setDeviceChallenge(null);
        setAuthError(err instanceof Error ? err.message : 'OpenCode sign-in failed.');
      }
    }, 2000);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [deviceChallenge, checkAuthStatus]);

  const handleInstall = async () => {
    setCLIStatus('installing');
    setInstallError(null);
    try {
      await window.electronAPI.invoke('cli:install', 'opencode', {});
      await checkCLI();
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : String(err));
      setCLIStatus('install-error');
    }
  };

  const handleStartOAuth = async () => {
    setAuthBusy('oauth');
    setAuthError(null);
    setAuthNotice(null);
    try {
      const challenge = await window.electronAPI.invoke(
        'opencode-auth:start-oauth',
        { openBrowser: true },
      ) as OpenCodeDeviceLoginChallenge;
      setDeviceChallenge(challenge);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Could not start OpenCode sign-in');
    } finally {
      setAuthBusy(null);
    }
  };

  const handleCancelOAuth = async () => {
    if (!deviceChallenge) return;
    const id = deviceChallenge.id;
    setDeviceChallenge(null);
    await window.electronAPI.invoke('opencode-auth:cancel-oauth', id).catch(() => undefined);
  };

  const handleCopyDeviceCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleApiKeyLogin = async () => {
    const trimmed = pendingApiKey.trim();
    if (!trimmed) {
      setAuthError('Enter an OpenCode Go API key first.');
      return;
    }
    setAuthBusy('apikey');
    setAuthError(null);
    setAuthNotice(null);
    try {
      const result = await window.electronAPI.invoke('opencode-auth:login-apikey', trimmed) as {
        success: boolean;
        hasGoSubscription?: boolean;
        message?: string;
        error?: string;
        authStatus?: OpenCodeAuthStatus;
      };
      if (!result.success) {
        setAuthError(result.error ?? 'API key was rejected by OpenCode.');
      } else {
        setPendingApiKey('');
        onApiKeyChange('opencode', trimmed);
        setAuthNotice(result.message ?? 'Connected to OpenCode Go.');
        if (result.authStatus) setAuthStatus(result.authStatus);
        else await checkAuthStatus();
        await refreshOpenCodeUsage();
        setCatalogRefreshTrigger((n) => n + 1);
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Failed to save OpenCode API key.');
    } finally {
      setAuthBusy(null);
    }
  };

  const handleLogout = async () => {
    setAuthBusy('logout');
    setAuthError(null);
    setAuthNotice(null);
    setDeviceChallenge(null);
    try {
      const result = await window.electronAPI.invoke('opencode-auth:logout') as {
        success: boolean;
        error?: string;
      };
      if (!result.success) {
        setAuthError(result.error ?? 'Failed to sign out of OpenCode.');
      } else {
        if (apiKeys['opencode']) {
          onApiKeyChange('opencode', '');
        }
        await checkAuthStatus();
        await refreshOpenCodeUsage();
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Failed to sign out of OpenCode.');
    } finally {
      setAuthBusy(null);
    }
  };

  const persistConfigPatch = async (patch: Partial<OpenCodeFileConfig>): Promise<boolean> => {
    try {
      const response = await window.electronAPI.invoke('opencode-config:merge', patch) as OpenCodeConfigMergeResponse;
      if (response.success && response.config) {
        setOpenCodeConfig(response.config);
        setConfigError(null);
        return true;
      }
      setConfigError(response.error ?? 'Failed to update OpenCode config');
      return false;
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleModelChange = async (modelId: string) => {
    if (!modelId) {
      await persistConfigPatch({ model: null as unknown as string });
      return;
    }
    await persistConfigPatch({ model: modelId });
  };

  const handleAutoUpdateToggle = async (enabled: boolean) => {
    await persistConfigPatch({ autoupdate: enabled });
  };

  const handleConnectLMStudio = async () => {
    setLmStudioStatus('configuring');
    setLmStudioMessage(null);
    try {
      const response = await window.electronAPI.invoke('opencode-config:upsert-lmstudio', {
        baseUrl: lmStudioBaseUrl,
        modelIds: [],
        autoDiscoverModels: true,
        displayName: 'LM Studio (local)',
      }) as OpenCodeLMStudioResponse;
      if (response.success && response.config) {
        setOpenCodeConfig(response.config);
        setLmStudioStatus('success');
        const count = response.modelIds?.length ?? 0;
        setLmStudioMessage(
          `Configured ${count} ${count === 1 ? 'model' : 'models'} from LM Studio. Use "Discover models" above to add them to the picker.`
        );
      } else {
        setLmStudioStatus('error');
        setLmStudioMessage(response.error ?? 'Failed to configure LM Studio bridge');
      }
    } catch (err) {
      setLmStudioStatus('error');
      setLmStudioMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDisconnectLMStudio = async () => {
    setLmStudioStatus('configuring');
    try {
      const response = await window.electronAPI.invoke('opencode-config:remove-lmstudio') as OpenCodeConfigMergeResponse;
      if (response.success) {
        setOpenCodeConfig(response.config ?? null);
        setLmStudioStatus('idle');
        setLmStudioMessage(null);
      } else {
        setLmStudioStatus('error');
        setLmStudioMessage(response.error ?? 'Failed to remove LM Studio bridge');
      }
    } catch (err) {
      setLmStudioStatus('error');
      setLmStudioMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const selectedModel = openCodeConfig?.model ?? '';
  const lmStudioBridgeConfigured = !!openCodeConfig?.provider?.lmstudio;
  const lmStudioBridgeModelCount = openCodeConfig?.provider?.lmstudio?.models
    ? Object.keys(openCodeConfig.provider.lmstudio.models).length
    : 0;
  const autoUpdateOptedOut = openCodeConfig?.autoupdate === false;
  const isLoggedIn = Boolean(authStatus?.isLoggedIn);
  const goUsageSummary = usage?.limitsAvailable
    ? `OpenCode Go active · 5h ${Math.round(usage.rolling.utilization)}% · Weekly ${Math.round(usage.weekly.utilization)}% · Monthly ${Math.round(usage.monthly.utilization)}%`
    : usage?.notSubscribed
      ? 'No active OpenCode Go subscription on this workspace'
      : null;

  return (
    <div className="opencode-panel provider-panel flex flex-col">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)] flex items-center gap-2">
          OpenCode &amp; OpenCode Go
          <AlphaBadge size="sm" tooltip={SETTINGS_ALPHA_TOOLTIP} />
        </h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Open source coding agent with multi-model support and OpenCode Go subscription plans.
          Sign in with your OpenCode account or API key to use curated open coding models and track Go limits.
        </p>
      </div>

      <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]">
        <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">OpenCode CLI</h4>

        {cliStatus === 'checking' && (
          <p className="text-[13px] text-[var(--nim-text-muted)]">Checking for OpenCode CLI...</p>
        )}

        {cliStatus === 'installed' && (
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-[var(--nim-success)] shrink-0" />
            <span className="text-[13px] text-[var(--nim-text)]">
              Installed{cliVersion ? ` (${cliVersion})` : ''}
            </span>
          </div>
        )}

        {(cliStatus === 'not-installed' || cliStatus === 'install-error') && (
          <div>
            <p className="text-[13px] text-[var(--nim-text-muted)] mb-3 leading-relaxed">
              The OpenCode CLI is required to run the agent.
            </p>
            <button
              className="inline-flex items-center justify-center py-2 px-4 rounded-md text-sm font-medium cursor-pointer transition-all bg-[var(--nim-primary)] text-white border border-[var(--nim-primary)] hover:opacity-90"
              onClick={handleInstall}
            >
              Install OpenCode CLI
            </button>
            {installError && (
              <div className="text-xs mt-2 text-[var(--nim-error)]">
                {installError}
                <p className="mt-1 text-[var(--nim-text-muted)]">
                  Try running manually: <code className="text-[var(--nim-code-text)] bg-[var(--nim-code-bg)] px-1 rounded">npm i -g @opencode/cli</code>
                </p>
              </div>
            )}
          </div>
        )}

        {cliStatus === 'installing' && (
          <div className="flex items-center gap-2">
            <span className="text-[13px] text-[var(--nim-text-muted)]">Installing OpenCode CLI...</span>
          </div>
        )}

        <p className="text-[13px] text-[var(--nim-text-muted)] mt-3 leading-relaxed">
          See the{' '}
          <a
            href="https://opencode.ai/docs/go"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--nim-primary)] hover:underline"
          >
            OpenCode Go documentation
          </a>
          {' '}or manage plans in the{' '}
          <a
            href="https://opencode.ai/console/go"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--nim-primary)] hover:underline"
          >
            OpenCode Console
          </a>
          .
        </p>
      </div>

      <SettingsToggle
        variant="enable"
        name="Enable OpenCode"
        checked={config.enabled || false}
        onChange={onToggle}
      />

      {config.enabled && (
        <>
          <div
            data-testid="opencode-auth-section"
            className="opencode-auth-section provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]"
          >
            <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">
              OpenCode Go Sign In
            </h4>

            {isLoggedIn ? (
              <div className="status-box-success mb-3 py-3.5 px-4 rounded-lg text-[13px] flex items-center gap-3 justify-between bg-[rgba(16,185,129,0.08)] border border-[rgba(16,185,129,0.2)]">
                <div className="flex items-center gap-3 flex-1 min-w-0">
                  <span className="status-box-icon text-xl leading-none shrink-0 text-[var(--nim-success)]">✓</span>
                  <div className="status-box-content flex flex-col gap-1 flex-1 min-w-0 select-text">
                    <span className="status-box-title font-semibold text-sm text-[var(--nim-text)]">
                      {authStatus?.authMethod === 'oauth'
                        ? 'Signed in with OpenCode account'
                        : 'Signed in with OpenCode Go API key'}
                    </span>
                    {(authStatus?.email || authStatus?.orgName) && (
                      <span className="status-box-subtitle text-xs text-[var(--nim-text-muted)] truncate">
                        {[authStatus?.email, authStatus?.orgName].filter(Boolean).join(' · ')}
                      </span>
                    )}
                    {goUsageSummary && (
                      <span className="text-xs text-[var(--nim-text-muted)]">
                        {goUsageSummary}
                      </span>
                    )}
                  </div>
                </div>
                <div className="status-box-actions flex gap-2 shrink-0 flex-wrap">
                  <button
                    className="btn-small py-1.5 px-3 rounded text-xs font-medium cursor-pointer transition-all bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
                    onClick={() => { void checkAuthStatus(); void refreshOpenCodeUsage(); }}
                    disabled={authBusy !== null}
                  >
                    Refresh
                  </button>
                  <button
                    className={`btn-small py-1.5 px-3 rounded text-xs font-medium cursor-pointer transition-all bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] ${
                      config.testStatus === 'success' ? 'text-[var(--nim-success)] border-[var(--nim-success)]' : ''
                    } ${config.testStatus === 'error' ? 'text-[var(--nim-error)] border-[var(--nim-error)]' : ''}`}
                    onClick={onTestConnection}
                    disabled={config.testStatus === 'testing' || authBusy !== null}
                  >
                    {config.testStatus === 'testing' ? 'Testing…' : config.testStatus === 'success' ? 'Verified' : 'Test'}
                  </button>
                  <button
                    className="btn-small py-1.5 px-3 rounded text-xs font-medium cursor-pointer transition-all bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
                    onClick={handleLogout}
                    disabled={authBusy !== null}
                    data-testid="opencode-logout"
                  >
                    {authBusy === 'logout' ? 'Signing out…' : 'Sign out'}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="auth-method-row flex gap-2 mb-4">
                  <button
                    className={`auth-method-button flex-1 py-2.5 px-4 rounded-md text-[13px] font-medium cursor-pointer transition-all border ${
                      selectedAuthMethod === 'oauth'
                        ? 'border-2 border-[var(--nim-primary)] bg-[rgba(59,130,246,0.1)] text-[var(--nim-primary)]'
                        : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-border-focus)]'
                    }`}
                    onClick={() => { setSelectedAuthMethod('oauth'); setAuthError(null); }}
                    data-testid="opencode-auth-method-oauth"
                  >
                    OpenCode Account (Recommended)
                  </button>
                  <button
                    className={`auth-method-button flex-1 py-2.5 px-4 rounded-md text-[13px] font-medium cursor-pointer transition-all border ${
                      selectedAuthMethod === 'apikey'
                        ? 'border-2 border-[var(--nim-primary)] bg-[rgba(59,130,246,0.1)] text-[var(--nim-primary)]'
                        : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-border-focus)]'
                    }`}
                    onClick={() => { setSelectedAuthMethod('apikey'); setAuthError(null); }}
                    data-testid="opencode-auth-method-apikey"
                  >
                    OpenCode Go API Key
                  </button>
                </div>

                {selectedAuthMethod === 'oauth' && (
                  <div className="mb-3 p-4 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded-lg">
                    {deviceChallenge ? (
                      <div className="space-y-3">
                        <p className="text-xs leading-relaxed text-[var(--nim-text)]">
                          Approve sign-in in your browser using this verification code:
                        </p>
                        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-md bg-[var(--nim-bg)] border border-[var(--nim-border)] font-mono text-base font-semibold tracking-wider text-[var(--nim-text)] select-text">
                          <span data-testid="opencode-panel-device-code">{deviceChallenge.userCode}</span>
                          <button
                            type="button"
                            className="text-xs font-sans font-medium text-[var(--nim-primary)] hover:underline cursor-pointer"
                            onClick={() => void handleCopyDeviceCode(deviceChallenge.userCode)}
                          >
                            {copiedCode ? 'Copied' : 'Copy code'}
                          </button>
                        </div>
                        <p className="text-xs text-[var(--nim-text-muted)]">
                          Waiting for browser confirmation… Nimbalyst updates automatically when you approve.
                        </p>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            className="nim-btn-secondary"
                            onClick={() => void window.electronAPI.openExternal(deviceChallenge.verificationUrl)}
                          >
                            Reopen browser
                          </button>
                          <button
                            type="button"
                            className="nim-btn-secondary"
                            onClick={() => void handleCancelOAuth()}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-3">
                          Sign in with your OpenCode Console account to connect OpenCode Go, discover your Go models, and monitor 5-hour, weekly, and monthly limits.
                        </p>
                        <div className="flex gap-2">
                          <button
                            className="nim-btn-primary flex-1"
                            onClick={() => void handleStartOAuth()}
                            disabled={authBusy !== null}
                            data-testid="opencode-login-oauth"
                          >
                            {authBusy === 'oauth' ? 'Opening browser…' : 'Sign in with OpenCode'}
                          </button>
                          <button
                            className="nim-btn-secondary"
                            onClick={() => void checkAuthStatus()}
                            disabled={authBusy !== null}
                          >
                            Refresh
                          </button>
                        </div>
                        <p className="text-[11px] leading-relaxed text-[var(--nim-text-faint)] mt-2">
                          Opens your browser to approve the OpenCode device code. Saved to OpenCode&apos;s auth store so both Nimbalyst and the CLI stay signed in.
                        </p>
                      </>
                    )}
                  </div>
                )}

                {selectedAuthMethod === 'apikey' && (
                  <div className="mb-3 p-4 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded-lg">
                    <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-3">
                      Paste your OpenCode Go API key from{' '}
                      <a
                        href="https://opencode.ai/console"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[var(--nim-primary)] hover:underline"
                      >
                        opencode.ai/console
                      </a>
                      . Nimbalyst verifies it against OpenCode Go and writes it to OpenCode&apos;s auth store.
                    </p>
                    <div className="api-key-row flex gap-2 items-center">
                      <input
                        type="password"
                        value={pendingApiKey}
                        onChange={(e) => setPendingApiKey(e.target.value)}
                        onFocus={(e) => e.target.select()}
                        placeholder="Paste OpenCode Go API key"
                        className="api-key-input flex-1 py-2 px-3 rounded-md bg-[var(--nim-bg)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]"
                        data-testid="opencode-apikey-input"
                      />
                      <button
                        className="nim-btn-primary"
                        onClick={() => void handleApiKeyLogin()}
                        disabled={authBusy !== null || !pendingApiKey.trim()}
                        data-testid="opencode-login-apikey"
                      >
                        {authBusy === 'apikey' ? 'Verifying…' : 'Verify & Save'}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {authNotice && (
              <p className="text-xs text-[var(--nim-text-muted)] mt-2 select-text" data-testid="opencode-auth-notice">
                {authNotice}
              </p>
            )}
            {authError && (
              <p className="text-xs text-[var(--nim-error)] mt-2 select-text" data-testid="opencode-auth-error">
                {authError}
              </p>
            )}
            {config.testMessage && config.testStatus === 'error' && (
              <p className="text-xs text-[var(--nim-error)] mt-2 select-text">
                {config.testMessage}
              </p>
            )}
          </div>

          <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]">
            <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Usage Indicator</h4>
            <SettingsToggle
              variant="enable"
              name="Show OpenCode Go usage in gutter"
              description="Displays your 5-hour, weekly, and monthly OpenCode Go limits in the navigation rail."
              checked={usageIndicatorEnabled}
              onChange={setUsageIndicatorEnabled}
            />
          </div>

          <OpenCodeModelsSection
            workspacePath={workspacePath}
            hiddenModels={config.hiddenModels || []}
            selectedModelId={selectedModel}
            onSelectModel={(modelId) => { void handleModelChange(modelId); }}
            onVisibilityToggle={onModelVisibilityToggle}
            onSetVisibilityForModels={onSetVisibilityForModels}
            refreshTrigger={catalogRefreshTrigger}
          />

          <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]">
            <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">LM Studio integration</h4>
            <p className="text-[13px] text-[var(--nim-text-muted)] mb-3 leading-relaxed">
              Point at a running LM Studio server and Nimbalyst will query <code className="text-[var(--nim-code-text)] bg-[var(--nim-code-bg)] px-1 rounded">/v1/models</code>,
              then write a <code className="text-[var(--nim-code-text)] bg-[var(--nim-code-bg)] px-1 rounded">provider.lmstudio</code> block into your <code className="text-[var(--nim-code-text)] bg-[var(--nim-code-bg)] px-1 rounded">opencode.json</code>.
              You don&apos;t need to enable LM Studio as a separate Nimbalyst chat provider.
            </p>
            <div className="flex items-center gap-2 flex-wrap mb-2">
              <input
                data-testid="opencode-lmstudio-base-url"
                type="text"
                value={lmStudioBaseUrl}
                onChange={(e) => { setLmStudioBaseUrl(e.target.value); seededFromConfig.current = true; }}
                onFocus={(e) => e.target.select()}
                placeholder="http://127.0.0.1:1234"
                className="flex-1 min-w-[220px] py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]"
              />
              <button
                data-testid="opencode-lmstudio-connect"
                className="inline-flex items-center justify-center py-2 px-4 rounded-md text-sm font-medium cursor-pointer transition-all bg-[var(--nim-primary)] text-white border border-[var(--nim-primary)] hover:opacity-90 disabled:opacity-60 disabled:cursor-wait"
                onClick={handleConnectLMStudio}
                disabled={lmStudioStatus === 'configuring' || !lmStudioBaseUrl.trim()}
              >
                {lmStudioStatus === 'configuring' ? 'Configuring...' : (lmStudioBridgeConfigured ? 'Refresh' : 'Connect')}
              </button>
              {lmStudioBridgeConfigured && (
                <button
                  data-testid="opencode-lmstudio-disconnect"
                  className="inline-flex items-center justify-center py-2 px-4 rounded-md text-sm font-medium cursor-pointer transition-all bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)]"
                  onClick={handleDisconnectLMStudio}
                  disabled={lmStudioStatus === 'configuring'}
                >
                  Remove
                </button>
              )}
            </div>
            {lmStudioBridgeConfigured && (
              <p className="text-xs text-[var(--nim-text-muted)]">
                Bridge active with {lmStudioBridgeModelCount} {lmStudioBridgeModelCount === 1 ? 'model' : 'models'}. Select one above to use it as the default.
              </p>
            )}
            {lmStudioMessage && (
              <div className={`text-xs mt-2 ${lmStudioStatus === 'error' ? 'text-[var(--nim-error)]' : 'text-[var(--nim-text-muted)]'}`}>
                {lmStudioMessage}
              </div>
            )}
          </div>

          <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
            <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Updates</h4>
            <SettingsToggle
              variant="enable"
              name="Disable OpenCode auto-update"
              checked={autoUpdateOptedOut}
              onChange={(checked) => handleAutoUpdateToggle(!checked)}
            />
            <p className="text-xs text-[var(--nim-text-muted)] mt-2 leading-relaxed">
              When on, OpenCode will not auto-upgrade itself between sessions. Useful if you want
              version stability while debugging.
            </p>
          </div>

          {configError && (
            <div className="provider-panel-section py-2 text-xs text-[var(--nim-error)]">
              {configError}
            </div>
          )}
        </>
      )}
    </div>
  );
}
