import React, { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { isAgentProvider, shouldBlockStartedSessionProviderSwitch, type AIModel } from '@nimbalyst/runtime/ai/server/types';
import { LEGACY_GEMINI_PROVIDER } from '@nimbalyst/runtime/ai/server/providerRetirement';
import { registerClaudeCustomModelsFromCatalog } from '@nimbalyst/runtime/ai/claudeCustomModels';
import { supportsSessionInstructionProfiles } from '@nimbalyst/runtime/ai/sessionInstructions';
import { selectSupportedEffortLevel } from '@nimbalyst/runtime/ai/server/effortLevels';
import {
  EFFORT_LEVELS, parseEffortLevel, getAvailableEffortLevels, getProviderDisplayName, parseModelInfo,
  supportsEffortLevel, supportsThinkingToggle, type EffortLevel, type ThinkingMode,
} from '../utils/modelUtils';
import { sessionProcessingAtom, sessionStoreAtom } from '../store/atoms/sessions';

function providerName(id: string) {
  switch (id) {
    case 'openai-codex': return 'Codex';
    case 'openai-codex-acp': return 'Codex ACP';
    case 'opencode': return 'OpenCode';
    case 'mistral-vibe': return 'Vibe';
    default: return getProviderDisplayName(id);
  }
}

export interface ComposerOptions {
  grouped: Record<string, AIModel[]>;
  providerLabels?: Record<string, string>;
  defaultModel?: string;
  defaultEffortLevel?: EffortLevel;
  defaultThinkingMode?: ThinkingMode;
}

export interface ComposerSettings {
  model?: string;
  effortLevel?: EffortLevel;
  mode?: 'agent' | 'planning';
  thinkingMode?: ThinkingMode;
}

export function useComposerOptions(command: (channel: string) => Promise<ComposerOptions>) {
  const [options, setOptions] = useState<ComposerOptions>();
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false;
    void command('sessions:composer-options').then(response => {
      if (disposed) return;
      registerClaudeCustomModelsFromCatalog(Object.values(response.grouped).flat());
      setOptions(response);
    }).catch(cause => {
      if (!disposed) setError(cause.message);
    });
    return () => { disposed = true; };
  }, [command]);
  return { options, error };
}

interface Props {
  options?: ComposerOptions;
  settings: ComposerSettings;
  change: (patch: ComposerSettings) => void;
  startedProvider?: string;
  processing?: boolean;
  profile?: boolean;
  busy?: boolean;
  openRequest?: number;
}

export function DesktopModelControls({ options, settings, change, startedProvider, processing, profile, busy, openRequest }: Props) {
  const [open, setOpen] = useState<'model' | 'settings' | null>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (openRequest && !trigger.current?.disabled) {
      setOpen('model');
      trigger.current?.focus();
    }
  }, [openRequest]);
  const models = Object.values(options?.grouped ?? {}).flat();
  const id = settings.model ?? options?.defaultModel;
  const current = models.find(model => model.id === id);
  const info = parseModelInfo(id);
  const provider = current?.provider ?? info?.providerId ?? startedProvider;
  const locked = startedProvider === 'claude-code-cli' || startedProvider === 'openai-realtime';
  function name(model: AIModel) {
    return (options?.providerLabels?.[model.provider] ?? providerName(model.provider)) + ' · ' + model.name;
  }
  const label = current ? name(current) : info ? providerName(info.providerId) + ' · ' + info.shortModelName : 'Host default';
  const levels = current?.effortLevels
    ? EFFORT_LEVELS.filter(({ key }) => current.effortLevels?.includes(key))
    : supportsEffortLevel(id) ? getAvailableEffortLevels(id) : [];
  const thinking = current?.supportsThinkingOff ?? supportsThinkingToggle(id);
  const effort = settings.effortLevel ?? options?.defaultEffortLevel;
  const effective = effort && levels.length ? selectSupportedEffortLevel(effort, levels.map(level => level.key)) : undefined;
  const effortLabel = (key?: EffortLevel) => key === 'xhigh' ? 'Extra high' : levels.find(level => level.key === key)?.label;
  const off = thinking && (settings.thinkingMode ?? options?.defaultThinkingMode) === 'disabled';
  const mode = settings.mode ?? 'agent';
  const supportsMode = isAgentProvider(provider) && provider !== 'claude-code-cli';
  const summary = [levels.length > 1 && !off && (effortLabel(effective) ?? 'Effort'), supportsMode && (mode === 'planning' ? 'Planning' : 'Agent')].filter(Boolean).join(' · ') || (thinking ? 'Thinking' : '');
  const available = models.filter(model => !model.unavailable && model.provider !== LEGACY_GEMINI_PROVIDER &&
    (!profile || supportsSessionInstructionProfiles(model.provider)) &&
    !shouldBlockStartedSessionProviderSwitch(startedProvider, model.provider, !!startedProvider));

  function row(title: string, choices: React.ReactNode) {
    return <div className="desktop-model-row" role="group" aria-label={title}><span>{title}</span><div>{choices}</div></div>;
  }
  function option(text: string, selected: boolean, patch: ComposerSettings, disabled = false) {
    return <button type="button" key={patch.model ?? text} aria-pressed={selected} aria-disabled={disabled || busy}
      onClick={() => { if (!disabled && !busy && !selected) change(patch); }}>{text}</button>;
  }
  return <div className="desktop-model-controls" onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(null);
      (open === 'model' ? trigger : settingsTrigger).current?.focus();
    }
  }}>
    <div className="desktop-model-summary">
      <button type="button" ref={trigger} aria-label="Choose model" title={label} aria-expanded={open === 'model'} disabled={locked}
        onClick={() => setOpen(open === 'model' ? null : 'model')}>
        <MaterialSymbol icon="smart_toy" size={15} /><span>{label}</span>
        {!locked && <MaterialSymbol icon={open === 'model' ? 'expand_less' : 'expand_more'} size={15} />}
      </button>
      {!locked && summary && <button type="button" ref={settingsTrigger} aria-expanded={open === 'settings'} onClick={() => setOpen(open === 'settings' ? null : 'settings')}>
        {processing && 'Next turn · '}{summary}
      </button>}
    </div>
    {open && <div className="desktop-model-choices" data-picker={open} aria-busy={busy}>
      {open === 'model' ? <>
        {row('Model', available.length ? available.map(model =>
          option(name(model), model.id === id, { model: model.id }, processing && model.id !== id))
          : <span>{options ? 'No compatible models available' : 'Loading models…'}</span>)}
        {processing && available.length > 1 && <p className="desktop-model-note">Model changes are available after this turn.</p>}
      </> : <>
        {levels.length > 1 && row('Effort', levels.map(({ key }) => option(effortLabel(key)!, effective === key, { effortLevel: key }, off)))}
        {supportsMode && row('Mode', [option('Agent', mode === 'agent', { mode: 'agent' }), option('Planning', mode === 'planning', { mode: 'planning' })])}
        {thinking && row('Thinking', [
          option('Automatic', !settings.thinkingMode, { thinkingMode: undefined }),
          option('On', settings.thinkingMode === 'enabled', { thinkingMode: 'enabled' }),
          option('Off', settings.thinkingMode === 'disabled', { thinkingMode: 'disabled' }),
        ])}
      </>}
    </div>}
  </div>;
}

export function SessionModelControls({ sessionId, ...props }: Pick<Props, 'options' | 'change' | 'busy' | 'openRequest'> & { sessionId: string }) {
  const session = useAtomValue(sessionStoreAtom(sessionId));
  const processing = useAtomValue(sessionProcessingAtom(sessionId));
  if (!session) return null;
  return <DesktopModelControls {...props} processing={processing}
    startedProvider={session.messages.length || processing ? session.provider : undefined}
    settings={{
      model: session.model, mode: session.mode === 'planning' ? 'planning' : 'agent',
      effortLevel: session.metadata?.effortLevel ? parseEffortLevel(session.metadata.effortLevel) : undefined,
      thinkingMode: session.metadata?.thinkingMode === 'enabled' || session.metadata?.thinkingMode === 'disabled'
        ? session.metadata.thinkingMode : undefined,
    }} />;
}
