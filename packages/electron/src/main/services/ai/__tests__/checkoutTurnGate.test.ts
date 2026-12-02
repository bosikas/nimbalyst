// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_WORKTREE_POLICY } from '../../../../shared/worktreePolicy';
import { CheckoutTurnGate } from '../checkoutTurnGate';

const writer = (sessionId: string) => ({ sessionId, readOnly: false, policy: DEFAULT_WORKTREE_POLICY });

describe('shared checkout turn admission', () => {
  it('lets separate checkouts run while delivering a shared writer only after release', async () => {
    const gate = new CheckoutTurnGate();
    const parent = await gate.acquire('/project/task', writer('parent'));
    const wake = vi.fn();
    const unsubscribe = gate.onChildWaiting('parent', wake);
    const childDispatched = vi.fn();
    const child = gate.acquire('/project/task', { ...writer('child'), parentId: 'parent' }).then(release => {
      childDispatched();
      return release;
    });
    const independent = await gate.acquire('/project/independent', writer('sibling'));

    expect(wake).toHaveBeenCalledOnce();
    expect(gate.blocksChild('parent')).toBe(true);
    expect(childDispatched).not.toHaveBeenCalled();
    parent();
    const releaseChild = await child;
    expect(gate.blocksChild('parent')).toBe(false);
    expect(childDispatched).toHaveBeenCalledOnce();
    unsubscribe();
    releaseChild();
    independent();
  });

  it('admits read-only workers concurrently unless they require a quiet checkout', async () => {
    const gate = new CheckoutTurnGate();
    const active = await gate.acquire('/project', writer('writer'));
    const concurrent = await gate.acquire('/project', { ...writer('reader'), readOnly: true });
    const waiting = vi.fn();
    const quiet = gate.acquire('/project', {
      ...writer('quiet'), readOnly: true, policy: { ...DEFAULT_WORKTREE_POLICY, parallelReaders: false },
    }, waiting);
    expect(waiting).toHaveBeenCalledOnce();
    active();
    const quietRelease = await quiet;
    quietRelease();
    concurrent();
  });

  it('supports disabling writer locking and cancelling a blocked request', async () => {
    const gate = new CheckoutTurnGate();
    const policy = { ...DEFAULT_WORKTREE_POLICY, lockWriters: false };
    const first = await gate.acquire('/project', { ...writer('first'), policy });
    const second = await gate.acquire('/project', { ...writer('second'), policy });
    const waiting = gate.acquire('/project', writer('waiting'));
    const rejected = expect(waiting).rejects.toThrow('Stopped while waiting');
    expect(gate.cancelWaiting('waiting')).toBe(true);
    await rejected;
    first();
    second();
  });
});
