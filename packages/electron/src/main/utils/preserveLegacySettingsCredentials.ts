import { readLegacySettings, visitLegacyCredentials } from '../services/credentials/legacyProviderCredentials';

export function preserveLegacySettingsCredentials(directory: string, name: string, value: Record<string, any>): void {
  if (name !== 'ai-settings' && name !== 'workspace-settings') return;

  const existing = readLegacySettings(directory, name).credentials;
  // Only the verified vault migration may remove a pending legacy copy.
  for (const old of existing) {
    let target = value;
    for (const part of old.location.slice(0, -1)) target = target[part] ??= {};
    const field = old.location[old.location.length - 1];
    if (target[field] === undefined) target[field] = old.value;
  }
  if (visitLegacyCredentials(name, value).some(next => !existing.some(old =>
    old.name === next.name && old.workspacePath === next.workspacePath && old.value === next.value
  ))) {
    throw new Error('Provider credentials must be written through secure storage');
  }
}
