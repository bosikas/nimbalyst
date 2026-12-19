import React, { useCallback, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { PanelTool } from './browserRequest';
import { useBrowserRefresh } from './useBrowserRefresh';

interface Allocation {
  observed: number | null;
  ceiling: number | null;
}
interface Desk {
  pump?: { ready: boolean };
  kill?: { on: boolean };
  launches?: Allocation;
  tokens?: Allocation;
  configRev?: number;
}
interface Status {
  ok: boolean;
  projection?: {
    v: number;
    kind: string;
    audience: string;
    stale: boolean;
    data: { desk?: Desk; killAction?: unknown };
  };
}

async function readCapacity(tool: PanelTool, signal?: AbortSignal) {
  const { ok, projection } = await tool<Status>('awm.run_status', {}, signal);
  const desk = projection?.data?.desk;
  if (!ok || projection?.kind !== 'run_status' || projection.audience !== 'panel' || projection.stale || !desk) {
    throw new Error('AWM status unavailable');
  }
  // A descriptor, when present, belongs to the panel's own action flow.
  // Never synthesize a replacement for a signed or disabled panel action.
  return { ...desk, version: projection.v, panelOnly: projection.data.killAction != null };
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
function Budget({ label, value, meter }: { label: string; value?: Allocation; meter?: boolean }) {
  if (!value || value.observed == null || !Number.isFinite(value.observed)) return null;
  const { observed, ceiling } = value;
  return <span className="browser-host-budget">
    {label}
    <strong>{compact.format(observed)}{ceiling != null && ' / ' + compact.format(ceiling)}</strong>
    {meter && ceiling != null && ceiling > 0 && <progress aria-label={label} value={observed} max={ceiling} />}
  </span>;
}

export function DesktopCapacity({ tool, open }: { tool: PanelTool; open: () => void }) {
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof readCapacity>>>();
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  const [busy, setBusy] = useState(false);
  const pending = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => pending.current?.abort(), [tool]);
  const [feedback, setFeedback] = useState('');
  const load = useCallback((signal: AbortSignal) => readCapacity(tool, signal), [tool]);
  const error = useBrowserRefresh(load, setSnapshot, 15000, revision);
  const desk = error ? undefined : snapshot;
  const paused = desk?.kill?.on;
  const action = paused ? 'Resume' : 'Pause all';
  const state = paused || desk?.pump?.ready === false ? 'paused' : desk?.pump?.ready ? 'active' : undefined;

  async function changeAdmission() {
    if (pending.current || !desk || desk.panelOnly || typeof paused !== 'boolean') return;
    if (!window.confirm(paused ? 'Resume AWM and allow queued work to start?' :
      'Pause all new AWM work? Running work can finish.')) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setFeedback('');
    try {
      // Bind the confirmed intent to the configuration the user actually saw.
      const current = await readCapacity(tool, controller.signal);
      if (controller.signal.aborted) return;
      if (current.panelOnly || current.configRev !== desk.configRev || current.version !== desk.version || current.kill?.on !== paused) {
        throw new Error('AWM changed. Check its status and try again.');
      }
      const result = await tool<{ ok: boolean; rejection?: { message?: string } }>('awm.kill_switch', {
        v: desk.version, requestId: crypto.randomUUID(), expectedRev: desk.configRev, args: { enabled: !paused },
      }, controller.signal);
      if (!result.ok) throw new Error(result.rejection?.message || 'AWM declined the change.');
    } catch (cause) {
      setFeedback(cause instanceof Error ? cause.message : 'AWM change failed.');
    } finally {
      pending.current = null;
      setBusy(false);
      setSnapshot(undefined);
      refresh();
    }
  }

  return <>
    <button className="browser-host-desk-status" data-state={state} type="button" aria-label="Open AWM controls" onClick={open} title="Open AWM controls">
      AWM {state ?? (error ? 'unavailable' : 'controls')} <MaterialSymbol icon="expand_less" size={14} />
    </button>
    <Budget label="Runs today" value={desk?.launches} />
    <Budget label="Coding tokens" value={desk?.tokens} meter />
    {desk && !desk.panelOnly && typeof paused === 'boolean' && Number.isSafeInteger(desk.configRev) && Number.isSafeInteger(desk.version) &&
      <button type="button" aria-label={action} disabled={busy} onClick={() => void changeAdmission()}>
        <MaterialSymbol icon={paused ? 'play_arrow' : 'pause'} size={15} />{action}
      </button>}
    {feedback && <span role="alert">{feedback}</span>}
  </>;
}
