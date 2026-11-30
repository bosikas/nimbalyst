import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sessionCreationPolicy } from '@nimbalyst/runtime/ai/sessionPolicy';
import { codexProjectRoot } from '@nimbalyst/runtime/ai/server/providers/codex/codexSessionHome';

/** Keep the review profile and lifecycle policy when the parent runs OpenCode or Vibe. */
export async function loadPrReviewPreset(workspace: string, parentProvider: string) {
  const root = await codexProjectRoot(workspace);
  const file = path.join(root, '.nimbalyst', 'pr-review.json');
  const value = JSON.parse(await readFile(file, 'utf8'));
  if (!value || typeof value.model !== 'string' || !/^openai-codex:[\w.-]+$/.test(value.model)
    || typeof value.effortLevel !== 'string' || !value.effortLevel.trim()
    || typeof value.instructionFile !== 'string' || !value.instructionFile.trim()
    || !['read-only', 'workspace'].includes(value.permissions)
    || typeof value.generateSummary !== 'boolean' || !Number.isInteger(value.autoArchiveAfterMinutes)
    || !Array.isArray(value.startupSkills) || !value.startupSkills.every((s: unknown) => typeof s === 'string' && s.trim())) {
    throw new Error(`Invalid PR review preset in ${file}. Check model, effortLevel, instructionFile, permissions, generateSummary, autoArchiveAfterMinutes and startupSkills.`);
  }
  const inheritProvider = parentProvider === 'opencode' || parentProvider === 'mistral-vibe';
  return {
    ...sessionCreationPolicy(value),
    inheritModel: inheritProvider,
    model: inheritProvider ? undefined : value.model as string,
    effortLevel: inheritProvider ? undefined : value.effortLevel as string,
    codexPermissions: inheritProvider ? undefined : value.permissions as 'read-only' | 'workspace',
    instructionFile: path.resolve(root, value.instructionFile),
    skipDefaultInstructions: !inheritProvider,
    readOnlyReview: inheritProvider && value.permissions === 'read-only',
    startupSkills: value.startupSkills as string[], reporting: 'final' as const,
  };
}
