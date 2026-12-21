import { describe, expect, it } from 'vitest';
import type { ConversationDraft } from './conversation-store.js';
import { draftHandoffDigest, DraftHandoffs, parseDraftRun, serializeDraftRun, spansOf, splitRun } from './draft-handoff.js';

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
    const latestStart = text.length + 2;
    const entries = [
      { revision: 5, start, digest },
      { revision: 6, start: latestStart, digest: draftHandoffDigest(second) },
    ];
    const added = (overrides: Partial<ConversationDraft> = {}): ConversationDraft => ({
      text: both, revision: 6, handoff: { id: 'stop-2', digest: draftHandoffDigest(second), start: latestStart, run: entries }, ...overrides,
    });

    it('cuts everything after the sent revision, from the one before the first passage to the one before the latest', () => {
      const handoffs = new DraftHandoffs();
      expect(handoffs.verifiedRun(added())).toEqual(entries);
      expect(handoffs.remainderAfterSend(added(), 4)).toBe(`${passage}\n\n${second}`);
      expect(handoffs.remainderAfterSend(added(), 5)).toBe(second);
      // The marker a client reads is the latest passage only, with its own base.
      expect(handoffs.describe(added())).toEqual({
        text: both, revision: 6, handoff: { id: 'stop-2', baseRevision: 5, digest: draftHandoffDigest(second) },
      });
      // The draft itself, anything older than the run and anything newer cut nothing.
      for (const sent of [3, 6, 7]) expect(handoffs.remainderAfterSend(added(), sent)).toBeUndefined();
    });

    it('cuts a run of any length at every boundary inside it, by revision and stored start alone', () => {
      const handoffs = new DraftHandoffs();
      const passages = ['Q one.', 'Q two.', 'Q three.', 'Q four.'];
      let body = 'A';
      const run = passages.map((value, index) => {
        body += '\n\n';
        const entry = { revision: 3 + index, start: body.length, digest: draftHandoffDigest(value) };
        body += value;
        return entry;
      });
      const last = run[run.length - 1]!;
      const long: ConversationDraft = { text: body, revision: last.revision, handoff: { id: 'stop-4', digest: last.digest, start: last.start, run } };
      // Revision 2 held A alone; the sent revision names the last text that left, whatever depth the run has.
      expect(handoffs.remainderAfterSend(long, 2)).toBe(passages.join('\n\n'));
      expect(handoffs.remainderAfterSend(long, 3)).toBe(passages.slice(1).join('\n\n'));
      expect(handoffs.remainderAfterSend(long, 4)).toBe(passages.slice(2).join('\n\n'));
      expect(handoffs.remainderAfterSend(long, 5)).toBe(passages[3]);
      for (const sent of [1, 6, 7]) expect(handoffs.remainderAfterSend(long, sent)).toBeUndefined();
    });

    it('believes no boundary of a run that does not describe this text, and then keeps only the latest passage, never by searching', () => {
      const handoffs = new DraftHandoffs();
      const latest = { id: 'stop-2', digest: draftHandoffDigest(second), start: latestStart };
      // A draft an older backend wrote has no run: only the revision before the latest passage is known.
      expect(handoffs.verifiedRun(added({ handoff: latest }))).toEqual([{ revision: 6, start: latestStart, digest: latest.digest }]);
      expect(handoffs.remainderAfterSend(added({ handoff: latest }), 4)).toBeUndefined();
      expect(handoffs.remainderAfterSend(added({ handoff: latest }), 5)).toBe(second);
      const [firstEntry, lastEntry] = entries as [typeof entries[number], typeof entries[number]];
      const broken = [
        // A digest, start, revision or last entry that does not fit the text or the stored provenance.
        [{ ...firstEntry, digest: draftHandoffDigest('Other.') }, lastEntry],
        [{ ...firstEntry, start: start - 1 }, lastEntry],
        [{ ...firstEntry, start: latestStart }, lastEntry],
        [{ ...firstEntry, revision: 3 }, lastEntry],
        [firstEntry, { ...lastEntry, revision: 7 }],
        [firstEntry, { ...lastEntry, start: latestStart + 1 }],
        [firstEntry, { ...lastEntry, digest: draftHandoffDigest('Other.') }],
        // A run that ends at an older revision than the draft describes the draft before it moved on, however well its text fits.
        [{ ...firstEntry, revision: 4 }, { ...lastEntry, revision: 5 }],
        [lastEntry],
        [],
      ];
      for (const run of broken) {
        const stale = added({ handoff: { ...latest, run } });
        expect(handoffs.verifiedRun(stale)).toEqual([{ revision: 6, start: latestStart, digest: latest.digest }]);
        expect(handoffs.remainderAfterSend(stale, 4)).toBeUndefined();
        expect(handoffs.remainderAfterSend(stale, 5)).toBe(second);
      }
      // Without a verified latest passage there is no run at all, however the run reads.
      expect(handoffs.verifiedRun(added({ text: `${both} more` }))).toBeUndefined();
      expect(handoffs.verifiedRun({ text: both, revision: 6 })).toBeUndefined();
    });

    it('does not believe a run whose middle passage was changed, even when the first and last still fit', () => {
      const handoffs = new DraftHandoffs();
      const third = 'The third passage.';
      const body = `${both}\n\n${third}`;
      const run = [...entries, { revision: 7, start: both.length + 2, digest: draftHandoffDigest(third) }];
      const draft = (value: string): ConversationDraft => ({
        text: value, revision: 7, handoff: { id: 'stop-3', digest: draftHandoffDigest(third), start: both.length + 2, run },
      });
      expect(handoffs.remainderAfterSend(draft(body), 5)).toBe(`${second}\n\n${third}`);
      // The words of the middle passage differ, so its digest no longer matches and only the latest passage is trusted.
      const changed = `${text}\n\nThe second Passage.\n\n${third}`;
      expect(handoffs.remainderAfterSend(draft(changed), 6)).toBe(third);
      for (const sent of [4, 5]) expect(handoffs.remainderAfterSend(draft(changed), sent)).toBeUndefined();
      // The same when only what separates the passages was changed: the words and digests still fit, the boundary is not a blank line.
      const typedOver = body.replace(`${passage}\n\n${second}`, `${passage}\n ${second}`);
      expect(typedOver).not.toBe(body);
      expect(handoffs.remainderAfterSend(draft(typedOver), 6)).toBe(third);
      for (const sent of [4, 5]) expect(handoffs.remainderAfterSend(draft(typedOver), sent)).toBeUndefined();
    });
  });

  describe('the stored run', () => {
    const digests = ['a', 'b', 'c'].map(draftHandoffDigest);
    const entry = (revision: number, start: number, index = 0) => ({ revision, start, digest: digests[index]! });

    it('reads back exactly what was written and nothing but the three fields of each entry', () => {
      const run = [entry(3, 4, 0), entry(4, 9, 1), entry(5, 14, 2)];
      expect(parseDraftRun(serializeDraftRun(run))).toEqual(run);
      expect(JSON.parse(serializeDraftRun([{ ...run[0]!, extra: 'x' } as never]))).toEqual([run[0]]);
      expect(parseDraftRun(JSON.stringify([{ ...run[0], extra: 'x' }]))).toEqual([run[0]]);
    });

    it('treats anything else as no run: bad JSON, another shape, a repeat, a revision that goes back or a boundary closer than a blank line', () => {
      const bad: Array<string | null> = [
        null, '', 'not json', '{}', '[]', '"x"', '[1]', '[null]',
        JSON.stringify([{ revision: 0, start: 0, digest: digests[0] }]),
        JSON.stringify([{ revision: 3.5, start: 4, digest: digests[0] }]),
        JSON.stringify([{ revision: 3, start: -1, digest: digests[0] }]),
        JSON.stringify([{ revision: 3, start: 4, digest: 'abc' }]),
        JSON.stringify([{ revision: '3', start: 4, digest: digests[0] }]),
        JSON.stringify([entry(3, 4), entry(3, 9, 1)]),
        JSON.stringify([entry(5, 4), entry(3, 9, 1)]),
        JSON.stringify([entry(3, 4), entry(4, 5, 1)]),
        JSON.stringify([entry(3, 4), entry(4, 4, 1)]),
        JSON.stringify([entry(3, 4), { revision: 4, start: 9 }]),
      ];
      for (const stored of bad) expect(parseDraftRun(stored)).toBeUndefined();
      // The shortest legal gap, a blank line, is a boundary.
      expect(parseDraftRun(JSON.stringify([entry(3, 4), entry(4, 6, 1)]))).toHaveLength(2);
    });

    it('reads a jump in the revisions as Dan\'s edit and links nothing across it', () => {
      // A revision between the two entries is not one the backend wrote, and where the later passage starts is then unrelated.
      expect(parseDraftRun(JSON.stringify([entry(3, 40), entry(5, 9, 1)]))).toEqual([entry(3, 40), entry(5, 9, 1)]);
      expect(parseDraftRun(JSON.stringify([entry(3, 4), entry(5, 4, 1), entry(6, 4, 2)]))).toBeUndefined();
    });

    it('splits a run at every jump and names the revisions each chain covers, oldest first', () => {
      const run = [entry(2, 6, 0), entry(3, 12, 1), entry(6, 30, 2), entry(9, 0, 0), entry(10, 8, 1)];
      expect(splitRun(run)).toEqual({ earlier: run.slice(0, 3), chain: run.slice(3) });
      expect(splitRun(run.slice(0, 3))).toEqual({ earlier: run.slice(0, 2), chain: run.slice(2, 3) });
      expect(splitRun(run.slice(0, 2))).toEqual({ earlier: [], chain: run.slice(0, 2) });
      expect(splitRun([])).toEqual({ earlier: [], chain: [] });
      // `base` is the revision the first passage was added to. A passage that is the whole draft was added to nothing.
      expect(spansOf(run)).toEqual([{ base: 1, last: 3 }, { base: 5, last: 6 }, { base: 9, last: 10 }]);
      expect(spansOf([entry(2, 0)])).toEqual([{ base: 2, last: 2 }]);
      expect(spansOf([])).toEqual([]);
    });
  });

  describe('for passages with Dan\'s own edit between them', () => {
    const edited = 'Anna, see you at 5 and also bring the invoice';
    const second = 'The second passage.';
    const body = `${edited}\n\n${second}`;
    const secondStart = edited.length + 2;
    const entries = [
      { revision: 2, start, digest },
      { revision: 4, start: secondStart, digest: draftHandoffDigest(second) },
    ];
    const draft = (run: typeof entries | null = entries): ConversationDraft => ({
      text: body, revision: 4, handoff: { id: 'stop-2', digest: draftHandoffDigest(second), start: secondStart, ...(run ? { run } : {}) },
    });

    it('reads only the chain after the edit as text, and never believes the earlier one against the words that replaced it', () => {
      const handoffs = new DraftHandoffs();
      expect(handoffs.verifiedRun(draft())).toEqual([entries[1]]);
      // Only the revision before the passage, the one Dan's edit made, names a text the draft still contains.
      expect(handoffs.remainderAfterSend(draft(), 3)).toBe(second);
      for (const sent of [1, 2, 4]) expect(handoffs.remainderAfterSend(draft(), sent)).toBeUndefined();
      // The chain before the edit stays in the stored run as the evidence of which of its revisions were composites.
      expect(spansOf(entries)).toEqual([{ base: 1, last: 2 }, { base: 3, last: 4 }]);
    });

    it('gives the same answer whether the run before the edit is missing or no longer fits anything', () => {
      const handoffs = new DraftHandoffs();
      expect(handoffs.remainderAfterSend(draft(null), 3)).toBe(second);
      expect(handoffs.remainderAfterSend(draft([{ ...entries[0]!, digest: draftHandoffDigest('Other.') }, entries[1]!]), 3)).toBe(second);
    });
  });
});
