import type { GuidanceProfile } from '@nimbalyst/runtime/ai/builtInGuidance';
import type { StartupPromptPreview } from '@nimbalyst/runtime/ai/startupPromptSections';
import type { StartupPreviewProvider } from './StartupPromptPreview';

/** What a session's startup prompt depends on, as session creation would record it. */
export interface StartupPromptRequest {
  provider: StartupPreviewProvider;
  workspacePath: string;
  hasOutOfBandNaming: boolean;
  guidanceProfile?: GuidanceProfile;
  directive?: string;
  instructionSnapshot?: { path: string; content: string } | null;
  skipDefaultInstructions?: boolean;
  readOnly?: boolean;
  worktreePath?: string;
}
export type StartupPromptPreviewer = (request: StartupPromptRequest) => Promise<StartupPromptPreview>;

let previewer: StartupPromptPreviewer | null = null;

/** Installed by the guidance handlers, which own the Settings state the preview reads. */
export function setStartupPromptPreviewer(next: StartupPromptPreviewer | null): void {
  previewer = next;
}

export function getStartupPromptPreviewer(): StartupPromptPreviewer {
  if (!previewer) throw new Error('Startup prompt preview is unavailable');
  return previewer;
}
