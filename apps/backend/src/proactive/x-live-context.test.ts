import { expect, it, vi } from 'vitest';
import { createLiveXContext } from './x-live-context.js';

it('makes live text available only for its matched event until first use or expiry', () => {
  vi.useFakeTimers();
  const context = createLiveXContext();
  const event = { source: 'x', kind: 'watch.matched', detail: { postId: '23' } };
  try {
    context.offer('23', 'One-time source wording');
    expect(context.take([{ ...event, source: 'mail' }])).toEqual([]);
    expect(context.take([event]).join(' ')).toContain('One-time source wording');
    expect(context.take([event]).join(' ')).not.toContain('One-time source wording');
    context.offer('23', 'A different wording');
    vi.advanceTimersByTime(15 * 60_000);
    expect(context.take([event]).join(' ')).toContain('contents are unverified');
  } finally { context.clear(); vi.useRealTimers(); }
});
