export interface ProtocolSessionIdleScheduler {
  setTimeout(callback: () => void, timeoutMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

// Keep the conversation ID in the provider. Only the live process expires.
export class ProtocolSessionIdle {
  private readonly active = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly expire: (id: string, timeoutMs: number) => void,
    private readonly scheduler: ProtocolSessionIdleScheduler = { setTimeout, clearTimeout },
    private readonly timeoutMs = 60_000,
  ) {}

  begin(id: string): void {
    this.cancel(id);
    this.active.set(id, (this.active.get(id) ?? 0) + 1);
  }

  end(id: string, keepWarm: boolean): void {
    const count = this.active.get(id);
    if (!count) return;
    if (count > 1) {
      this.active.set(id, count - 1);
      return;
    }
    this.active.delete(id);
    if (!keepWarm || !Number.isFinite(this.timeoutMs) || this.timeoutMs < 0) return;
    const timer = this.scheduler.setTimeout(() => {
      if (this.timers.get(id) !== timer) return;
      this.timers.delete(id);
      this.expire(id, this.timeoutMs);
    }, this.timeoutMs);
    this.timers.set(id, timer);
    (timer as { unref?: () => void }).unref?.();
  }

  cancel(id: string): void {
    const timer = this.timers.get(id);
    if (timer === undefined) return;
    this.timers.delete(id);
    this.scheduler.clearTimeout(timer);
  }

  forget(id: string): void {
    this.cancel(id);
    this.active.delete(id);
  }

  clear(): void {
    for (const id of this.timers.keys()) this.cancel(id);
    this.active.clear();
  }
}
