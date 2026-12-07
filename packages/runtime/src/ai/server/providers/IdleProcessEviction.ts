/** Releases an idle transport while preserving its provider's session metadata. */
export class IdleProcessEviction {
  private timer?: ReturnType<typeof setTimeout>;
  private activeStreams = 0;
  private disposed = false;

  constructor(private readonly evict: () => void) {}

  async *track<T>(stream: AsyncIterableIterator<T>): AsyncIterableIterator<T> {
    this.clearTimer();
    this.activeStreams++;
    try {
      yield* stream;
    } finally {
      this.activeStreams--;
      if (!this.disposed && this.activeStreams === 0) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.evict();
        }, 60_000);
        this.timer.unref?.();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
