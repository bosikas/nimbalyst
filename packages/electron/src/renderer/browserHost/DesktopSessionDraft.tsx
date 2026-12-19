import React, { useEffect, useRef } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { ChatAttachment } from '@nimbalyst/runtime/ai/server/types';
import { supportsSessionInstructionProfiles } from '@nimbalyst/runtime/ai/sessionInstructions';
import { AIInput, type AIInputRef } from '../components/UnifiedAI/AIInput';
import type { SessionCreationValues } from '../components/AgenticCoding/SessionPolicyControls';
import { DesktopModelControls, type ComposerOptions, type ComposerSettings } from './DesktopModelControls';

export type DraftProfile = 'standard' | 'development' | 'custom';

export interface Draft {
  prompt: string;
  images: ChatAttachment[];
  settings: ComposerSettings;
  policy?: Partial<SessionCreationValues>;
}

interface Props {
  profile: DraftProfile;
  selectProfile: (profile: DraftProfile) => void;
  hasCustom: boolean;
  draft: Draft;
  update: (change: (current: Draft) => Partial<Draft>) => void;
  prepareImageAttachment: (file: File) => Promise<ChatAttachment>;
  options?: ComposerOptions;
  busy: boolean;
  cancel: () => void;
  start: () => void;
}

export default function DesktopSessionDraft({
  profile, selectProfile, hasCustom, draft, update, options, busy, prepareImageAttachment, cancel, start,
}: Props) {
  const input = useRef<AIInputRef>(null);
  const { prompt, images, settings, policy } = draft;
  const provider = (settings.model ?? options?.defaultModel)?.split(':')[0];
  const requiresInstructions = profile === 'development' ||
    (profile === 'custom' && !!(policy?.instructionFile || policy?.skipDefaultInstructions));
  const incompatible = requiresInstructions && !!provider && !supportsSessionInstructionProfiles(provider);
  useEffect(() => { input.current?.focus(); }, [profile]);
  return <section className="desktop-session-draft">
    <div className="desktop-draft-content">
      <header>Sessions<button type="button" aria-label="Cancel" onClick={cancel} disabled={busy}><MaterialSymbol icon="close" size={16}/> Cancel</button></header>
      <h1>New session</h1>
      <div className="desktop-session-profiles" role="group" aria-label="Session instructions">
        <button type="button" disabled={busy} aria-label="Standard" aria-pressed={profile === 'standard'} onClick={() => selectProfile('standard')}>
          <MaterialSymbol icon="forum" size={16}/>Standard
        </button>
        <button type="button" disabled={busy} aria-label="Nimbalyst Development" aria-pressed={profile === 'development'} onClick={() => selectProfile('development')}>
          <MaterialSymbol icon="code" size={16}/>Nimbalyst Development
        </button>
        {hasCustom && <button type="button" disabled={busy} aria-label="Custom" aria-pressed={profile === 'custom'} onClick={() => selectProfile('custom')}>
          <MaterialSymbol icon="tune" size={16}/>Custom
        </button>}
      </div>
      <p>{profile === 'development' ? 'Use the built-in Nimbalyst instructions and skip workspace defaults for this session.'
        : profile === 'custom' ? 'Use the settings chosen in session options.'
          : 'Use the workspace instructions for this session.'}</p>
      {incompatible && <p role="alert">Choose a model that supports session instructions.</p>}
      <AIInput ref={input} value={prompt} onChange={prompt => update(() => ({ prompt }))} disabled={busy}
        onSend={() => { if (!incompatible && options && !busy) start(); }}
        remoteSession enableSlashCommands={false} placeholder="What should we work on?"
        attachments={images} prepareImageAttachment={prepareImageAttachment}
        onAttachmentAdd={image => update(current => ({ images: [...current.images, image] }))}
        onAttachmentRemove={id => update(current => ({ images: current.images.filter(image => image.id !== id) }))}
        desktopComposer={{
          start: true, saving: incompatible || !options,
          controls: openRequest => <DesktopModelControls options={options} settings={settings} profile={requiresInstructions}
            busy={busy} openRequest={openRequest} change={patch => update(current => ({ settings: { ...current.settings, ...patch } }))} />,
        }} />
    </div>
  </section>;
}
