import { EventEmitter } from 'node:events';
import type { WorktreePolicy } from '../../../shared/worktreePolicy';

interface Turn {
  sessionId: string;
  parentId?: string | null;
  readOnly: boolean;
  policy: WorktreePolicy;
}

interface Waiter extends Turn {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
}

interface Checkout {
  active: Set<Turn>;
  waiting: Waiter[];
}

export class CheckoutTurnGate {
  private readonly checkouts = new Map<string, Checkout>();
  private readonly changes = new EventEmitter();

  acquire(key: string, turn: Turn, onWait?: () => void): Promise<() => void> {
    let checkout = this.checkouts.get(key);
    if (!checkout) {
      checkout = { active: new Set(), waiting: [] };
      this.checkouts.set(key, checkout);
    }

    return new Promise((resolve, reject) => {
      const waiter = { ...turn, resolve, reject };
      checkout.waiting.push(waiter);
      this.drain(key, checkout);
      if (checkout.waiting.includes(waiter)) {
        onWait?.();
        if (turn.parentId) this.changes.emit(turn.parentId);
      }
    });
  }

  private conflicts(left: Turn, right: Turn): boolean {
    if (left.sessionId === right.sessionId) return true;
    if (left.readOnly && right.readOnly) return false;
    if (!left.readOnly && !right.readOnly) return left.policy.lockWriters || right.policy.lockWriters;
    return !left.policy.parallelReaders || !right.policy.parallelReaders;
  }

  private drain(key: string, checkout: Checkout): void {
    while (checkout.waiting.length) {
      const index = checkout.waiting.findIndex((entry, position) =>
        (position === 0 || (entry.readOnly && [...checkout.active].some(turn => !turn.readOnly)))
        && [...checkout.active].every(turn => !this.conflicts(turn, entry)),
      );
      if (index < 0) break;
      const [entry] = checkout.waiting.splice(index, 1);
      checkout.active.add(entry);
      entry.resolve(() => {
        if (checkout.active.delete(entry)) this.drain(key, checkout);
      });
    }
    if (!checkout.active.size && !checkout.waiting.length) this.checkouts.delete(key);
  }

  cancelWaiting(sessionId: string): boolean {
    let cancelled = false;
    for (const [key, checkout] of this.checkouts) {
      const waiting = checkout.waiting.filter(turn => turn.sessionId === sessionId);
      if (!waiting.length) continue;
      checkout.waiting = checkout.waiting.filter(turn => turn.sessionId !== sessionId);
      for (const turn of waiting) turn.reject(new Error('Stopped while waiting for checkout access.'));
      this.drain(key, checkout);
      cancelled = true;
    }
    return cancelled;
  }

  blocksChild(sessionId: string): boolean {
    for (const checkout of this.checkouts.values()) {
      const active = [...checkout.active].find(turn => turn.sessionId === sessionId);
      if (active && checkout.waiting.some(turn => turn.parentId === sessionId && this.conflicts(active, turn))) {
        return true;
      }
    }
    return false;
  }

  onChildWaiting(sessionId: string, wake: () => void): () => void {
    this.changes.on(sessionId, wake);
    return () => this.changes.off(sessionId, wake);
  }
}

export const checkoutTurnGate = new CheckoutTurnGate();
