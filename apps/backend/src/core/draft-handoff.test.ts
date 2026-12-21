import { describe, expect, it } from 'vitest';
import type { ConversationDraft } from './conversation-store.js';
import { draftHandoffDigest, DraftHandoffs } from './draft-handoff.js';

const passage = 'The passage.';
const digest = draftHandoffDigest(passage);
const text = 'To: Anna\n\nSee you at 5\n\nThe passage.';
const start = 'To: Anna\n\nSee you at 5'.length + 2;
const stored = (revision: number, overrides: Partial<ConversationDraft> = {}): ConversationDraft => ({
  text, revision, handoff: { id: 'stop-1', digest, start }, ...overrides,
});

describe('DraftHandoffs', () => {
  it('serves the marker for exactly the revision the store wrote it with, and never the boundary', () => {
    const handoffs = new DraftHandoffs();
    expect(handoffs.describe(stored(5))).toEqual({ text, revision: 5, handoff: { id: 'stop-1', baseRevision: 4, digest } });
    expect(JSON.stringify(handoffs.describe(stored(5)))).not.toContain('start');
    // The store attaches nothing to a revision it did not write with it, so a later or typed-back draft has no marker.
    expect(handoffs.describe({ text, revision: 6 })).toEqual({ text, revision: 6 });
    expect(handoffs.describe({ text: 'x', revision: 0, handoff: { id: 's', digest, start: 0 } })).toEqual({ text: 'x', revision: 0 });
  });

  it('vouches for a passage only when the text from the stored boundary is exactly the digested passage', () => {
    const handoffs = new DraftHandoffs();
    expect(handoffs.passageOf(stored(5))).toMatchObject({ passage, start });
    expect(handoffs.passageOf(stored(5, { text: `${text} more` }))).toBeUndefined();
    expect(handoffs.passageOf(stored(5, { text: `Typed first\n\n${text}` }))).toBeUndefined();
    expect(handoffs.passageOf(stored(5, { handoff: { id: 'stop-1', digest, start: start - 1 } }))).toBeUndefined();
    expect(handoffs.passageOf(stored(5, { handoff: { id: 'stop-1', digest, start: text.length + 1 } }))).toBeUndefined();
    expect(handoffs.passageOf(stored(5, { handoff: { id: 'stop-1', digest: draftHandoffDigest('Other.'), start } }))).toBeUndefined();
    expect(handoffs.passageOf({ text: passage, revision: 5, handoff: { id: 'stop-1', digest, start: 0 } })).toMatchObject({ passage, start: 0 });
  });

  it('cuts the passage only at the stored boundary, for the one revision it was added to, and never by searching', () => {
    const handoffs = new DraftHandoffs();
    expect(handoffs.remainderAfterSend(stored(5), 4)).toBe(passage);
    // A different sent revision, other words, a moved boundary or no stored provenance cut nothing.
    expect(handoffs.remainderAfterSend(stored(5), 3)).toBeUndefined();
    expect(handoffs.remainderAfterSend(stored(5, { text: `${text} more` }), 4)).toBeUndefined();
    expect(handoffs.remainderAfterSend({ text, revision: 5 }, 4)).toBeUndefined();
    // A passage that is the whole draft has no earlier text to cut.
    expect(handoffs.remainderAfterSend({ text: passage, revision: 5, handoff: { id: 'stop-1', digest, start: 0 } }, 4)).toBeUndefined();
  });
});
