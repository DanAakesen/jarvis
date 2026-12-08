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

it('keeps semantic candidates transient and refuses a paid refetch when candidate text is unavailable', () => {
  const context = createLiveXContext();
  const candidate = { source: 'x', kind: 'watch.matched', detail: { postId: '42', semanticReviewCandidate: true } };
  try {
    context.offer('42', 'A cafe changed its winter opening hours.');
    const text = context.take([candidate]).join(' ');
    expect(text).toContain('A cafe changed its winter opening hours.');
    expect(text).toContain('do not call search_x to retrieve it again');
    const unavailable = context.take([candidate]).join(' ');
    expect(unavailable).toContain('source text is unavailable');
    expect(unavailable).toContain('Do not call search_x to fetch it');
    const restarted = createLiveXContext();
    try {
      expect(restarted.take([candidate]).join(' ')).toContain('leave this candidate quiet');
    } finally { restarted.clear(); }
  } finally { context.clear(); }
});

it('marks a semantic candidate as unreviewable only while its latest review had no text', () => {
  const context = createLiveXContext();
  const candidate = { source: 'x', kind: 'watch.matched', detail: { postId: '77', semanticReviewCandidate: true } };
  const ordinary = { source: 'x', kind: 'watch.matched', detail: { postId: '78' } };
  try {
    expect(context.textUnavailable('77')).toBe(false);
    context.take([candidate, ordinary]);
    expect(context.textUnavailable('77')).toBe(true);
    expect(context.textUnavailable('78')).toBe(false);
    context.offer('77', 'A later replay supplied the wording again.');
    expect(context.textUnavailable('77')).toBe(false);
    context.take([candidate]);
    expect(context.textUnavailable('77')).toBe(false);
    context.take([candidate]);
    expect(context.textUnavailable('77')).toBe(true);
    context.clear();
    expect(context.textUnavailable('77')).toBe(false);
  } finally { context.clear(); }
});
