import fs from 'node:fs';
import path from 'node:path';
import { withCredentialLock } from '../services/credentials/credentialLock';
import { preserveLegacySettingsCredentials } from './preserveLegacySettingsCredentials';
import { hardenPrivateFile, writePrivateFile } from './privateFile';

export function writeSettingsEntries(file: string, entries: Record<string, unknown>): void {
  const directory = path.dirname(file);
  const name = path.basename(file, '.json');
  hardenPrivateFile(file);
  const snapshot = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const raw = snapshot ? fs.readFileSync(file, 'utf8') : '{}';
  let existing: unknown;
  try {
    existing = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid settings in ${name}.json`);
  }
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error(`Invalid settings in ${name}.json`);
  }

  const next = { ...existing, ...structuredClone(entries) };
  preserveLegacySettingsCredentials(directory, name, next);
  writePrivateFile(file, JSON.stringify(next, null, '\t'), undefined, replace => {
    // Keep staging and fsync outside the lock. A vault migration or another
    // settings writer that changed the snapshot wins and the queue retries.
    withCredentialLock(directory, () => {
      const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (current?.ino !== snapshot?.ino || current?.ctimeNs !== snapshot?.ctimeNs ||
          current?.dev !== snapshot?.dev || current?.size !== snapshot?.size) {
        throw new Error(`Settings changed while writing ${name}.json`);
      }
      replace();
    });
  });
}
