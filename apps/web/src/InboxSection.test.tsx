import { fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { InboxSection } from './InboxSection';

afterEach(() => vi.unstubAllGlobals());

it('lists Jarvis Inbox items and filters by explicit scope without classifying legacy entries', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    const items = url.includes('scope=work')
      ? [{ id: '11111111', path: 'Inbox/Work idea.md', title: 'Work idea', excerpt: 'Plan', scope: 'work', closed: false }]
      : [
        { id: '11111111', path: 'Inbox/Work idea.md', title: 'Work idea', excerpt: 'Plan', scope: 'work', closed: false },
        { id: '22222222', path: 'Inbox/Old idea.md', title: 'Old idea', excerpt: '', closed: false },
      ];
    return new Response(JSON.stringify({ items, truncated: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  render(<InboxSection backendUrl="https://api.example.test" getAccessToken={async () => 'fixture'} />);

  expect(await screen.findByText('Old idea')).not.toBeNull();
  expect(screen.getByText('Unscoped')).not.toBeNull();
  fireEvent.change(screen.getByLabelText('Scope'), { target: { value: 'work' } });
  expect(await screen.findByText('Work idea')).not.toBeNull();
  expect(screen.queryByText('Old idea')).toBeNull();
  expect(requests.some((url) => url.endsWith('/inbox/items?scope=work&limit=200'))).toBe(true);
});

it('shows a retry after a failed request and recovers when the retry succeeds', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ items: [
      { id: '33333333', path: 'Inbox/Recovered.md', title: 'Recovered item', excerpt: 'Available again', closed: false },
    ], truncated: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  render(<InboxSection backendUrl="https://api.example.test" getAccessToken={async () => 'fixture'} />);

  expect(await screen.findByRole('alert')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Recovered item')).not.toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('ignores stale responses when the owner changes filters quickly', async () => {
  const pending = new Map<string, (response: Response) => void>();
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new Promise<Response>((resolve) => pending.set(url, resolve));
  }));
  render(<InboxSection backendUrl="https://api.example.test" getAccessToken={async () => 'fixture'} />);

  const waitForRequest = async (suffix: string) => {
    await waitFor(() => expect([...pending.keys()].some((url) => url.endsWith(suffix))).toBe(true));
    return [...pending.entries()].find(([url]) => url.endsWith(suffix))![1];
  };
  const all = await waitForRequest('/inbox/items?limit=200');
  fireEvent.change(screen.getByLabelText('Scope'), { target: { value: 'work' } });
  const work = await waitForRequest('/inbox/items?scope=work&limit=200');
  fireEvent.change(screen.getByLabelText('Scope'), { target: { value: 'personal' } });
  const personal = await waitForRequest('/inbox/items?scope=personal&limit=200');

  const response = (title: string, id: string) => new Response(JSON.stringify({ items: [
    { id, path: `Inbox/${title}.md`, title, excerpt: '', closed: false },
  ], truncated: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  await act(async () => { personal(response('Personal item', '44444444')); });
  await screen.findByText('Personal item');
  await act(async () => { work(response('Stale work item', '55555555')); all(response('Stale all item', '66666666')); });
  expect(screen.getByText('Personal item')).not.toBeNull();
  expect(screen.queryByText('Stale work item')).toBeNull();
  expect(screen.queryByText('Stale all item')).toBeNull();
});
