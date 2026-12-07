import { useCallback, useEffect, useState } from 'react';
import { proactiveJson, proactiveRequest } from './proactive-data';

interface ScopeProps {
  backendUrl: string | null;
  getAccessToken: () => Promise<string>;
}

export type InboxScope = 'work' | 'personal';
export interface InboxListItem {
  id: string;
  title: string;
  path: string;
  excerpt: string;
  scope?: InboxScope;
  date?: string;
  closed: boolean;
}

type InboxResponse = { items: InboxListItem[]; truncated: boolean };
type LoadState = 'loading' | 'loaded' | 'error';

function isInboxResponse(value: unknown): value is InboxResponse {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.items) && typeof record.truncated === 'boolean' && record.items.every((item) => {
    if (!item || typeof item !== 'object') return false;
    const row = item as Record<string, unknown>;
    return typeof row.id === 'string' && typeof row.title === 'string' && typeof row.path === 'string' &&
      typeof row.excerpt === 'string' && typeof row.closed === 'boolean' &&
      (row.scope === undefined || row.scope === 'work' || row.scope === 'personal') &&
      (row.date === undefined || typeof row.date === 'string');
  });
}

export function InboxSection({ backendUrl, getAccessToken }: ScopeProps) {
  const [scope, setScope] = useState<'all' | InboxScope>('all');
  const [items, setItems] = useState<InboxListItem[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [state, setState] = useState<LoadState>('loading');
  const [requestId, setRequestId] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    setState('loading');
    const query = scope === 'all' ? '?limit=200' : `?scope=${scope}&limit=200`;
    try {
      const response = await proactiveRequest(backendUrl, getAccessToken, `/inbox/items${query}`, { signal });
      if (response.status === 401) throw new Error('Your sign-in has expired.');
      const value: unknown = await proactiveJson(response);
      if (!isInboxResponse(value)) throw new Error('Invalid inbox response.');
      if (signal.aborted) return;
      setItems(value.items);
      setTruncated(value.truncated);
      setState('loaded');
    } catch {
      if (!signal.aborted) setState('error');
    }
  }, [backendUrl, getAccessToken, scope]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, requestId]);

  return <section className="proactive-block inbox-section" aria-labelledby="proactive-inbox-heading">
    <h2 id="proactive-inbox-heading">Inbox</h2>
    <div className="inbox-toolbar">
      <label htmlFor="proactive-inbox-scope">Scope</label>
      <select id="proactive-inbox-scope" value={scope} onChange={(event) => setScope(event.target.value as typeof scope)}>
        <option value="all">All</option>
        <option value="work">Work</option>
        <option value="personal">Personal</option>
      </select>
      <button className="secondary-button" type="button" disabled={state === 'loading'}
        onClick={() => setRequestId((value) => value + 1)}>Refresh</button>
    </div>
    {state === 'loading' && <p role="status">Loading Inbox…</p>}
    {state === 'error' && <p role="alert">Inbox could not be loaded. <button className="ghost-button" type="button"
      onClick={() => setRequestId((value) => value + 1)}>Retry</button></p>}
    {state === 'loaded' && items.length === 0 && <p>No open Inbox items in this scope.</p>}
    {state === 'loaded' && items.length > 0 && <ul className="inbox-list">
      {items.map((item) => <li key={item.id}>
        <div><h3>{item.title}</h3><p>{item.excerpt || 'No note text.'}</p></div>
        <span>{item.scope ? item.scope === 'work' ? 'Work' : 'Personal' : 'Unscoped'}</span>
      </li>)}
    </ul>}
    {state === 'loaded' && truncated && <p>Showing the first page of Inbox items.</p>}
  </section>;
}
