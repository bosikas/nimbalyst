import React, { useCallback, useState } from 'react';
import type { AIModel } from '@nimbalyst/runtime/ai/server/types';
import type { AIInputProps } from './AIInput';
import { ModeTag } from './ModeTag';
import { ModelSelector } from './ModelSelector';
import { EffortLevelSelector } from './EffortLevelSelector';
import { ThinkingModeSelector } from './ThinkingModeSelector';
import { OpenCodeRoleSelector } from './OpenCodeRoleSelector';
import { ContextUsageDisplay } from './ContextUsageDisplay';
import { ActionPromptsDropdown } from './ActionPromptsDropdown';
import type { ActionPickerSettings } from '../../store/atoms/actionPrompts';
import { HelpTooltip } from '../../help';

type MenuName = 'model' | 'effort' | 'actions';

interface AIInputControlsProps
  extends Pick<
    AIInputProps,
    | 'phoneComposer'
    | 'onModeChange'
    | 'provider'
    | 'mode'
    | 'onModelChange'
    | 'readOnlyModel'
    | 'currentModel'
    | 'sessionHasMessages'
    | 'currentProvider'
    | 'readOnlyModelTitle'
    | 'onOpenCodeRoleChange'
    | 'workspacePath'
    | 'openCodeRole'
    | 'developmentProfile'
    | 'isLoading'
    | 'showEffortLevel'
    | 'onEffortLevelChange'
    | 'effortLevel'
    | 'reasoningControlsDisabled'
    | 'reasoningControlsDisabledTitle'
    | 'showThinkingToggle'
    | 'onThinkingModeChange'
    | 'thinkingMode'
    | 'onLaunchActionInNewSession'
    | 'tokenUsage'
    | 'sessionId'
  > {
  modelPickerOpenRequest: number;
  focusInput: () => void;
  onActionInsert: (body: string, picker?: ActionPickerSettings) => void;
}

export function AIInputControls({
  sessionId,
  phoneComposer,
  onModeChange,
  provider,
  mode,
  onModelChange,
  readOnlyModel,
  currentModel,
  sessionHasMessages,
  currentProvider,
  readOnlyModelTitle,
  onOpenCodeRoleChange,
  workspacePath,
  openCodeRole = null,
  developmentProfile,
  isLoading,
  showEffortLevel,
  onEffortLevelChange,
  effortLevel,
  reasoningControlsDisabled,
  reasoningControlsDisabledTitle,
  showThinkingToggle,
  onThinkingModeChange,
  thinkingMode,
  onLaunchActionInNewSession,
  tokenUsage,
  modelPickerOpenRequest,
  focusInput,
  onActionInsert,
}: AIInputControlsProps) {
  const [activeMenu, setActiveMenu] = useState<MenuName | null>(null);
  const [reasoningModels, setReasoningModels] = useState<AIModel[]>([]);
  const handleModelCatalog = useCallback((grouped: Record<string, AIModel[]>) => {
    setReasoningModels([...(grouped['mistral-vibe'] ?? []), ...(grouped['antigravity-acp'] ?? []), ...(grouped.opencode ?? [])]);
  }, []);
  const usesCatalogReasoning = currentModel?.startsWith('mistral-vibe:') || currentModel?.startsWith('antigravity-acp:') ||
    currentModel?.startsWith('opencode:');
  const reasoningModel = usesCatalogReasoning ? reasoningModels.find((model) => model.id === currentModel) : undefined;
  const showEffort = usesCatalogReasoning ? (reasoningModel?.effortLevels?.length ?? 0) > 1 : showEffortLevel;
  const showThinking = usesCatalogReasoning ? reasoningModel?.supportsThinkingOff : showThinkingToggle;
  const thinkingOff = Boolean(reasoningModel?.supportsThinkingOff && thinkingMode === 'disabled');
  const effortDisabled = reasoningControlsDisabled || thinkingOff;
  const menus: MenuName[] = [];
  if (onModelChange && !readOnlyModel && currentProvider !== 'openai-realtime')
    menus.push('model');
  if (
    showEffort &&
    onEffortLevelChange &&
    effortLevel &&
    !effortDisabled
  )
    menus.push('effort');
  if (!phoneComposer && workspacePath) menus.push('actions');

  const menuProps = (name: MenuName) => ({
    open: activeMenu === name,
    onOpenChange: (open: boolean) =>
      setActiveMenu((current) =>
        open ? name : current === name ? null : current
      ),
  });

  // React portal events bubble through this controls row. Capture before a
  // menu handles the key so one keypress can only switch one menu.
  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (!activeMenu || !(event.target as Element).closest('[role="menu"]'))
      return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setActiveMenu(null);
      focusInput();
    } else if (
      event.key === 'Tab' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      const index = menus.indexOf(activeMenu);
      if (index < 0 || menus.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      setActiveMenu(
        menus[(index + (event.shiftKey ? -1 : 1) + menus.length) % menus.length]
      );
    }
  };

  return (
    <div
      className="ai-input-controls"
      onKeyDownCapture={handleKeyDown}
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '8px',
      }}
    >
      {!phoneComposer && onModeChange && provider === 'claude-code' && mode && (
        <ModeTag mode={mode} onModeChange={onModeChange} />
      )}

      {(onModelChange || (readOnlyModel && currentModel)) && (
        <span style={{ display: 'inline-flex' }}>
          <ModelSelector
            {...menuProps('model')}
            currentModel={currentModel || ''}
            onCatalogChange={handleModelCatalog}
            onModelChange={(modelId) => {
              onModelChange?.(modelId);
              focusInput();
            }}
            sessionHasMessages={sessionHasMessages}
            currentProvider={currentProvider}
            readOnly={!onModelChange && readOnlyModel}
            readOnlyTitle={readOnlyModelTitle}
            openRequest={modelPickerOpenRequest}
            onKeyboardDismiss={() => focusInput()}
          />
        </span>
      )}
      {!phoneComposer && onOpenCodeRoleChange && workspacePath && (
        <OpenCodeRoleSelector
          workspacePath={workspacePath}
          role={openCodeRole}
          onRoleChange={onOpenCodeRoleChange}
          currentModel={currentModel}
          onModelChange={onModelChange}
          turnActive={isLoading}
        />
      )}
      {!phoneComposer && developmentProfile && (
        <button
          type="button"
          className="ai-input-development-profile border border-[var(--nim-border)] px-2 text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] aria-pressed:bg-[var(--nim-bg-selected)] aria-pressed:text-[var(--nim-text)] disabled:opacity-60"
          aria-pressed={developmentProfile.enabled}
          aria-busy={developmentProfile.saving}
          disabled={developmentProfile.saving}
          title="Use the bundled Nimbalyst development instructions for this session"
          onClick={() => developmentProfile.onChange(!developmentProfile.enabled)}
        >
          Nimbalyst development
        </button>
      )}
      {showEffort && onEffortLevelChange && effortLevel && (
        <EffortLevelSelector
          {...menuProps('effort')}
          level={effortLevel}
          onLevelChange={(level) => {
            onEffortLevelChange(level);
            focusInput();
          }}
          disabled={effortDisabled}
          disabledTitle={thinkingOff ? 'Enable thinking to adjust effort' : reasoningControlsDisabledTitle}
          modelId={currentModel}
          supportedLevels={reasoningModel?.effortLevels}
        />
      )}
      {showThinking && onThinkingModeChange && thinkingMode && (
        <ThinkingModeSelector
          mode={thinkingMode}
          onModeChange={onThinkingModeChange}
          disabled={reasoningControlsDisabled}
          disabledTitle={reasoningControlsDisabledTitle}
        />
      )}
      {!phoneComposer && workspacePath && (
        <HelpTooltip testId="action-prompts-dropdown">
          <span style={{ display: 'inline-flex' }}>
            <ActionPromptsDropdown
              {...menuProps('actions')}
              workspacePath={workspacePath}
              onInsert={onActionInsert}
              onLaunchNewSession={onLaunchActionInNewSession}
            />
          </span>
        </HelpTooltip>
      )}
      {/* Show token usage for all providers - displays "--" if no data yet */}
      {!phoneComposer && <ContextUsageDisplay
        sessionId={sessionId}
        provider={currentProvider ?? provider}
        inputTokens={tokenUsage?.inputTokens || 0}
        outputTokens={tokenUsage?.outputTokens || 0}
        cacheReadInputTokens={tokenUsage?.cacheReadInputTokens || 0}
        cacheCreationInputTokens={tokenUsage?.cacheCreationInputTokens || 0}
        totalTokens={tokenUsage?.totalTokens || 0}
        contextWindow={tokenUsage?.contextWindow || 0}
        categories={tokenUsage?.categories}
        currentContext={tokenUsage?.currentContext}
      />}
    </div>
  );
}
