import React, { useEffect, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { PanelTool } from './browserRequest';

interface Ticket {
  key: string;
  title: string;
  description?: string;
  status?: string;
}

// Backlog owns its editor and selected issue. Search only reads the panel's
// list and item endpoints, leaving its filters, open sheet and drafts intact.
export function DesktopTickets({ tool, query, open, openItem }: {
  tool: PanelTool; query: string; open: () => void; openItem?: (key: string) => void;
}) {
  const [results, setResults] = useState<Ticket[]>();
  const [selected, setSelected] = useState<Ticket>();
  const [detail, setDetail] = useState<Ticket>();
  const preview = React.useRef<HTMLButtonElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError(false);
    if (selected) {
      preview.current?.focus();
      void tool<Ticket>('backlog.panel_item', { key: selected.key }, signal).then(ticket => {
        if (signal.aborted) return;
        if (ticket.key === selected.key) setDetail(ticket);
        else setError(true);
      }).catch(() => { if (!signal.aborted) setError(true); });
    } else if (!results) {
      void tool<{ items: Ticket[] }>('backlog.panel_list', { q: query, status: 'all', limit: 10 }, signal)
        .then(reply => {
          if (signal.aborted) return;
          if (!Array.isArray(reply.items)) setError(true);
          else setResults(reply.items);
        }).catch(() => { if (!signal.aborted) setError(true); });
    }
    return () => controller.abort();
  }, [tool, query, selected, results]);

  if (selected) return <section className="browser-host-ticket" aria-label="Ticket preview">
    <button ref={preview} type="button" className="browser-host-destination" onClick={() => { setSelected(undefined); setDetail(undefined); }}>
      <MaterialSymbol icon="arrow_back" size={16} />Results
    </button>
    <strong>{selected.key} · {selected.title}</strong>
    <button type="button" className="browser-host-destination" onClick={open}>Open Backlog</button>
    <p className="select-text">{error ? 'Ticket unavailable' : detail ? detail.description || detail.status : 'Loading ticket…'}</p>
  </section>;
  if (error || !results || !results.length) return <span role="status">
    {error ? 'Backlog search unavailable' : results ? 'No matching tickets' : 'Searching Backlog…'}
  </span>;
  return <>{results.map(ticket =>
    <button type="button" className="browser-host-destination" key={ticket.key} aria-label={ticket.key + ' · ' + ticket.title}
      onClick={() => openItem ? openItem(ticket.key) : setSelected(ticket)}>
      <MaterialSymbol icon="checklist" size={16} /><span>{ticket.key} · {ticket.title}</span>
    </button>)}</>;
}
