import type { ProviderConfig } from '../../Settings/SettingsView';
import { SettingsToggle } from '../SettingsToggle';

interface AntigravityACPPanelProps {
  config: ProviderConfig;
  apiKeys: Record<string, string>;
  hasSavedApiKey?: boolean;
  onToggle: (enabled: boolean) => void;
  onApiKeyChange: (provider: string, value: string) => void;
  onTestConnection: () => Promise<void>;
}

export function AntigravityACPPanel({
  config, apiKeys, hasSavedApiKey, onToggle, onApiKeyChange, onTestConnection,
}: AntigravityACPPanelProps) {
  const apiKey = apiKeys['antigravity-acp'] ?? '';
  return (
    <div className="provider-panel antigravity-acp-panel flex flex-col gap-4">
      <h3 className="text-xl font-semibold">Google Antigravity CLI</h3>
      <p className="text-sm text-[var(--nim-text-muted)]">
        Install the official Antigravity CLI on this computer and run <code>agy acp --login</code> to sign in with Google.
        Nimbalyst uses your Antigravity CLI login and Google AI subscription.
      </p>
      <SettingsToggle variant="enable" name="Enable Antigravity CLI" checked={config.enabled} onChange={onToggle} />
      {config.enabled && (
        <div className="flex flex-col items-start gap-2">
          <button
            type="button"
            className="rounded border border-[var(--nim-border)] px-3 py-2"
            disabled={config.testStatus === 'testing'}
            onClick={() => void onTestConnection()}
          >
            {config.testStatus === 'testing' ? 'Checking setup…' : 'Check setup'}
          </button>
          {config.testMessage && <p role="status" className="text-sm">{config.testMessage}</p>}
          <details className="w-full text-sm">
            <summary className="cursor-pointer">Optional Gemini API key override</summary>
            <div className="mt-2 flex flex-col items-start gap-2">
              <label htmlFor="antigravity-acp-key">Gemini API key</label>
              <input
                id="antigravity-acp-key"
                className="w-full rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] px-3 py-2"
                type="password"
                autoComplete="off"
                placeholder={hasSavedApiKey ? 'Key saved' : 'Enter a Gemini API key'}
                value={apiKey}
                onChange={(event) => onApiKeyChange('antigravity-acp', event.target.value)}
              />
              {(hasSavedApiKey || apiKey) && (
                <button type="button" onClick={() => onApiKeyChange('antigravity-acp', '')}>
                  Clear key and use Google sign-in
                </button>
              )}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
