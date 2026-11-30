type SettingsEntries = Record<string, unknown>;
export type SettingsWrites = Map<string, SettingsEntries>;

/** Keep reads immediate and retain changes until the background writer confirms them. */
export class SettingsWriteQueue {
  private pending: SettingsWrites = new Map();
  private writing?: SettingsWrites;
  private drain?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly write: (batch: SettingsWrites) => Promise<void>) {}

  set(file: string, key: string, value: unknown): void {
    this.pending.set(file, { ...this.pending.get(file), [key]: value });
    if (!this.drain) this.schedule(150);
  }

  pendingEntries(file: string): SettingsEntries {
    return { ...this.writing?.get(file), ...this.pending.get(file) };
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.drain ??= this.writePending().finally(() => {
      this.drain = undefined;
      if (this.pending.size) this.schedule(5_000);
    });
  }

  private schedule(delay: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      void this.flush().catch(error => console.error('[Settings] Background save failed', error));
    }, delay);
    this.timer.unref?.();
  }

  private async writePending(): Promise<void> {
    while (this.pending.size) {
      const batch = this.pending;
      this.writing = batch;
      this.pending = new Map();
      try {
        await this.write(batch);
      } catch (error) {
        for (const [file, entries] of batch) {
          this.pending.set(file, { ...entries, ...this.pending.get(file) });
        }
        throw error;
      } finally {
        this.writing = undefined;
      }
    }
  }
}
