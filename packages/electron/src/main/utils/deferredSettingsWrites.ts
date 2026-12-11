import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { SettingsWriteQueue, type SettingsWrites } from './settingsWriteQueue';

function writeInWorker(batch: SettingsWrites): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(__dirname, 'settingsWriteWorker.js'), { workerData: batch });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(`Settings worker exited with code ${code}`));
    });
  });
}

export const workspaceSettingsWrites = new SettingsWriteQueue(writeInWorker);
export const featureUsageWrites = new SettingsWriteQueue(writeInWorker);
export const extensionSettingsWrites = new SettingsWriteQueue(writeInWorker);

export async function flushDeferredSettingsWrites(): Promise<void> {
  const results = await Promise.allSettled([
    workspaceSettingsWrites.flush(),
    featureUsageWrites.flush(),
    extensionSettingsWrites.flush(),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      console.error('[Settings] Unable to flush pending settings', result.reason);
    }
  }
}
