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

  describe('for passages added one after another', () => {
    const second = 'The second passage.';
    const both = `${text}\n\n${second}`;
    const runStart = start;
    const run = { base: 4, start: runStart, digest: draftHandoffDigest(`${passage}\n\n${second}`) };
    const latestStart = text.length + 2;
    const added = (overrides: Partial<ConversationDraft> = {}): ConversationDraft => ({
      text: both, revision: 6, handoff: { id: 'stop-2', digest: draftHandoffDigest(second), start: latestStart, run }, ...overrides,
    });

    it('cuts the whole run for the revision before its first passage and the latest passage for the revision before that one', () => {
      const handoffs = new DraftHandoffs();
      expect(handoffs.verifiedRun(added())).toEqual({ base: 4, start: runStart });
      expect(handoffs.remainderAfterSend(added(), 4)).toBe(`${passage}\n\n${second}`);
      expect(handoffs.remainderAfterSend(added(), 5)).toBe(second);
      // The marker a client reads is the latest passage only, with its own base.
      expect(handoffs.describe(added())).toEqual({
        text: both, revision: 6, handoff: { id: 'stop-2', baseRevision: 5, digest: draftHandoffDigest(second) },
      });
      // Other revisions, including one between the boundaries of a longer run, cut nothing.
      for (const sent of [3, 6]) expect(handoffs.remainderAfterSend(added(), sent)).toBeUndefined();
    });

    it('falls back to the latest passage alone when the run is missing or does not describe this text, never by searching', () => {
      const handoffs = new DraftHandoffs();
      const latest = { id: 'stop-2', digest: draftHandoffDigest(second), start: latestStart };
      // A draft an older backend wrote has no run: only the revision before the latest passage is known.
      expect(handoffs.verifiedRun(added({ handoff: latest }))).toEqual({ base: 5, start: latestStart });
      expect(handoffs.remainderAfterSend(added({ handoff: latest }), 4)).toBeUndefined();
      expect(handoffs.remainderAfterSend(added({ handoff: latest }), 5)).toBe(second);
      // A run whose digest, start or base does not fit the text is not believed.
      for (const bad of [{ ...run, digest: draftHandoffDigest('Other.') }, { ...run, start: runStart - 1 }, { ...run, start: latestStart + 1 }, { ...run, base: 6 }]) {
        expect(handoffs.remainderAfterSend(added({ handoff: { ...latest, run: bad } }), 4)).toBeUndefined();
      }
      // Without a verified latest passage there is no run at all, however the run reads.
      expect(handoffs.verifiedRun(added({ text: `${both} more` }))).toBeUndefined();
      expect(handoffs.verifiedRun({ text: both, revision: 6 })).toBeUndefined();
    });
  });
});
