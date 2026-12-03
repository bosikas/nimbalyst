// Keep the identifier valid for stored transcripts and approval records.
export const LEGACY_GEMINI_PROVIDER = 'antigravity-gemini-agent';
export const LEGACY_GEMINI_RETIRED = 'Legacy Gemini was retired. Choose Antigravity CLI for a new session or update the workflow’s pinned model.';

export function isLegacyGeminiModel(model?: string | null): boolean {
  return model?.startsWith(`${LEGACY_GEMINI_PROVIDER}:`) ?? false;
}

export function assertProviderCanRun(provider?: string | null, model?: string | null): void {
  if (provider === LEGACY_GEMINI_PROVIDER || isLegacyGeminiModel(model)) {
    throw new Error(LEGACY_GEMINI_RETIRED);
  }
}
