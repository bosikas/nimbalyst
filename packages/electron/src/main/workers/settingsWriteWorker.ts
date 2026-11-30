import { workerData } from 'node:worker_threads';
import type { SettingsWrites } from '../utils/settingsWriteQueue';
import { writeSettingsEntries } from '../utils/writeSettingsEntries';

for (const [file, entries] of workerData as SettingsWrites) writeSettingsEntries(file, entries);
