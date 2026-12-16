import { vi } from 'vitest';

interface ManualTimerHandle {
  dueAt: number;
  callback: () => void;
  unref: ReturnType<typeof vi.fn>;
}

export class ManualIdleScheduler {
  private now = 0;
  private readonly handles = new Set<ManualTimerHandle>();
  readonly setTimeout = vi.fn((callback: () => void, delayMs: number) => {
    const handle: ManualTimerHandle = {
      dueAt: this.now + delayMs,
      callback,
      unref: vi.fn(),
    };
    this.handles.add(handle);
    return handle as unknown as ReturnType<typeof setTimeout>;
  });
  readonly clearTimeout = vi.fn((handle: ReturnType<typeof setTimeout>) => {
    this.handles.delete(handle as unknown as ManualTimerHandle);
  });

  advanceBy(delayMs: number): void {
    this.now += delayMs;
    const due = [...this.handles]
      .filter((handle) => handle.dueAt <= this.now)
      .sort((a, b) => a.dueAt - b.dueAt);
    for (const handle of due) {
      if (!this.handles.delete(handle)) continue;
      handle.callback();
    }
  }

  get lastHandle(): ManualTimerHandle | undefined {
    return [...this.handles].at(-1);
  }
}
