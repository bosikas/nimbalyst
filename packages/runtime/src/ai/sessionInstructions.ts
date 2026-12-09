export const NIMBALYST_DEVELOPMENT_PROFILE = 'builtin:nimbalyst-development';
export const NIMBALYST_DEVELOPMENT_INSTRUCTIONS = {
  instructionFile: NIMBALYST_DEVELOPMENT_PROFILE,
  skipDefaultInstructions: true,
} as const;

export function usesGeminiSessionProfiles(provider?: string | null): boolean {
  return provider === 'antigravity-acp';
}

export function supportsSessionInstructionProfiles(provider?: string | null, sessionType?: string): boolean {
  return sessionType !== 'claude-code-cli'
    && (usesGeminiSessionProfiles(provider) || ['openai-codex', 'openai-codex-acp', 'claude-code', 'mistral-vibe', 'opencode'].includes(provider ?? ''));
}

/** Whether the built-in profile is enabled, or null if another instruction choice is in use. */
export function readDevelopmentProfile(metadata?: Record<string, unknown>): boolean | null {
  const snapshot = metadata?.instructionSnapshot as Partial<SessionInstructionSnapshot> | undefined;
  if (snapshot?.path === NIMBALYST_DEVELOPMENT_PROFILE) return true;
  return snapshot || metadata?.skipDefaultInstructions === true ? null : false;
}

/** Startup choices. Omission preserves native repository instructions. */
export interface SessionInstructionOptions {
  instructionFile?: string;
  nativeMultiAgent?: boolean;
  skipDefaultInstructions?: boolean;
}

export interface SessionInstructionSnapshot {
  path: string;
  content: string;
  sha256: string;
}
