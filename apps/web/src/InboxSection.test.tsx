import { fireEvent, render, screen } from '@testing-library/react';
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
