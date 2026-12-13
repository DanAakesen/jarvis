import { expect, it, vi } from 'vitest';
import { createLiveXContext, LIVE_X_TEXT_LIFETIME_MS, MAX_QUOTED_X_POST_CHARS, trimQuotedPostText } from './x-live-context.js';

it('keeps live text for its matched event through repeated reads until its lifetime ends, then frees it', () => {
  vi.useFakeTimers();
  const context = createLiveXContext();
  const event = { source: 'x', kind: 'watch.matched', detail: { postId: '23' } };
  try {
    context.offer('23', 'Source wording');
    expect(context.take([{ ...event, source: 'mail' }])).toEqual([]);
    // A wake that read the text and then failed leaves it for the retry (#2226).
    expect(context.take([event]).join(' ')).toContain('Source wording');
    expect(context.take([event]).join(' ')).toContain('Source wording');
    // A replay inside the lifetime neither replaces the text nor extends it.
    vi.advanceTimersByTime(LIVE_X_TEXT_LIFETIME_MS - 1);
    context.offer('23', 'A different wording');
    expect(context.take([event]).join(' ')).toContain('Source wording');
    vi.advanceTimersByTime(1);
    expect(context.scoringText('23')).toBeUndefined();
    expect(context.take([event]).join(' ')).toContain('contents are unverified');
  } finally { context.clear(); vi.useRealTimers(); }
});

it('measures the lifetime on the injected clock, keeps a semantic candidate for its retry and refuses a paid refetch once the text is gone', () => {
  let at = 0;
  const context = createLiveXContext(() => at);
  const candidate = { source: 'x', kind: 'watch.matched', detail: { postId: '42', semanticReviewCandidate: true } };
  try {
    context.offer('42', 'A cafe changed its winter opening hours.');
    const text = context.take([candidate]).join(' ');
    expect(text).toContain('A cafe changed its winter opening hours.');
    expect(text).toContain('do not call search_x to retrieve it again');
    at += LIVE_X_TEXT_LIFETIME_MS - 1;
    expect(context.take([candidate]).join(' ')).toContain('A cafe changed its winter opening hours.');
    expect(context.textUnavailable('42')).toBe(false);
    at += 1;
    const unavailable = context.take([candidate]).join(' ');
    expect(unavailable).toContain('source text is unavailable');
    expect(unavailable).toContain('Do not call search_x to fetch it');
    expect(context.textUnavailable('42')).toBe(true);
    // Text is held in memory only: a restarted process has none, by design.
    const restarted = createLiveXContext();
    try {
      expect(restarted.take([candidate]).join(' ')).toContain('leave this candidate quiet');
    } finally { restarted.clear(); }
  } finally { context.clear(); }
});

it('marks a semantic candidate as unreviewable only while its latest review had no text, and never from a rehearsal', () => {
  const context = createLiveXContext();
  const candidate = { source: 'x', kind: 'watch.matched', detail: { postId: '77', semanticReviewCandidate: true } };
  const ordinary = { source: 'x', kind: 'watch.matched', detail: { postId: '78' } };
  try {
    expect(context.textUnavailable('77')).toBe(false);
    context.peek([candidate]);
    expect(context.textUnavailable('77')).toBe(false);
    context.take([candidate, ordinary]);
    expect(context.textUnavailable('77')).toBe(true);
    expect(context.textUnavailable('78')).toBe(false);
    context.offer('77', 'A later replay supplied the wording again.');
    expect(context.textUnavailable('77')).toBe(false);
    context.take([candidate]);
    expect(context.textUnavailable('77')).toBe(false);
    context.clear();
    expect(context.textUnavailable('77')).toBe(false);
  } finally { context.clear(); }
});

it('includes bounded, labelled quoted post text, drops credential markers and trims only quoted text on request', () => {
  const context = createLiveXContext();
  const event = { source: 'x', kind: 'watch.matched', detail: { postId: '91', semanticReviewCandidate: true } };
  const secretEvent = { source: 'x', kind: 'watch.matched', detail: { postId: '92', semanticReviewCandidate: true } };
  try {
    context.offer('91', 'Comment on an announcement.', 'Q'.repeat(MAX_QUOTED_X_POST_CHARS + 400));
    const [section] = context.take([event]);
    expect(section).toBeDefined();
    expect(section).toContain('"quotedPost":{"text":"');
    const jsonPart = section!.slice(section!.indexOf('{'));
    const parsed = JSON.parse(jsonPart) as { text: string; quotedPost?: { text: string } };
    expect(parsed.text).toBe('Comment on an announcement.');
    expect(Array.from(parsed.quotedPost!.text).length).toBeLessThanOrEqual(MAX_QUOTED_X_POST_CHARS);

    const trimmed = trimQuotedPostText(section!, 500);
    expect(trimmed.savedBytes).toBeGreaterThanOrEqual(500);
    expect(Buffer.byteLength(section!, 'utf8') - Buffer.byteLength(trimmed.section, 'utf8')).toBe(trimmed.savedBytes);
    const trimmedParsed = JSON.parse(trimmed.section.slice(trimmed.section.indexOf('{'))) as { text: string; quotedPost?: { text: string } };
    expect(trimmedParsed.text).toBe('Comment on an announcement.');
    expect(trimmedParsed.quotedPost!.text.endsWith('…')).toBe(true);

    context.offer('92', 'Normal primary wording.', 'Leaked api_key=dummyvalue12345678 inside quote');
    const [secretSection] = context.take([secretEvent]);
    expect(secretSection).toContain('Normal primary wording.');
    expect(secretSection).not.toContain('quotedPost');
  } finally { context.clear(); }
});
