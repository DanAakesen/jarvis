import { describe, expect, it } from 'vitest';
import { draftHandoffDigest, DraftHandoffs } from './draft-handoff.js';

const marker = { id: 'stop-1', baseRevision: 4, digest: draftHandoffDigest('The passage.') };

describe('DraftHandoffs', () => {
  it('serves the marker only on the one revision a single added passage made', () => {
    const handoffs = new DraftHandoffs();
    expect(handoffs.record('Owner', marker, 6)).toBe(false);
    expect(handoffs.record('Owner', marker, 4)).toBe(false);
    expect(handoffs.describe('owner', { text: 'x', revision: 5 })).toEqual({ text: 'x', revision: 5 });

    expect(handoffs.record('Owner', marker, 5)).toBe(true);
    expect(handoffs.describe('owner', { text: 'x', revision: 5 })).toEqual({ text: 'x', revision: 5, handoff: marker });
    expect(handoffs.describe('someone else', { text: 'x', revision: 5 })).toEqual({ text: 'x', revision: 5 });
    // A revision is never reused: a later one is a different draft, and the marker does not come back for it or the one before.
    expect(handoffs.describe('owner', { text: 'x!', revision: 6 })).toEqual({ text: 'x!', revision: 6 });
    expect(handoffs.describe('owner', { text: 'x', revision: 5 })).toEqual({ text: 'x', revision: 5 });
  });

  it('cuts the passage only at the boundary it recorded, for exactly the revision it made, and never by searching', () => {
    const handoffs = new DraftHandoffs();
    const text = 'To: Anna\n\nSee you at 5\n\nThe passage.';
    const start = 'To: Anna\n\nSee you at 5'.length + 2;
    handoffs.record('Owner', marker, 5, start);
    expect(handoffs.passageOf('owner', { text, revision: 5 })).toMatchObject({ passage: 'The passage.', start });
    // The wire marker carries no boundary.
    expect(JSON.stringify(handoffs.describe('owner', { text, revision: 5 }))).not.toContain('start');
    expect(handoffs.remainderAfterSend('owner', { text, revision: 5 }, 4)).toBe('The passage.');
    // A different sent revision, a later revision with the same words, other words, or a moved boundary cut nothing.
    expect(handoffs.remainderAfterSend('owner', { text, revision: 5 }, 3)).toBeUndefined();
    expect(handoffs.remainderAfterSend('owner', { text, revision: 6 }, 4)).toBeUndefined();
    expect(handoffs.remainderAfterSend('owner', { text: `${text} more`, revision: 5 }, 4)).toBeUndefined();
    expect(handoffs.remainderAfterSend('owner', { text: `Typed first\n\n${text}`, revision: 5 }, 4)).toBeUndefined();
    expect(handoffs.remainderAfterSend('someone else', { text, revision: 5 }, 4)).toBeUndefined();
    // A handoff recorded without a boundary is shown to clients but never used to cut.
    handoffs.record('Other', marker, 5);
    expect(handoffs.remainderAfterSend('other', { text, revision: 5 }, 4)).toBeUndefined();
    // A passage that is the whole draft has no earlier text to cut.
    handoffs.record('Whole', marker, 5, 0);
    expect(handoffs.passageOf('whole', { text: 'The passage.', revision: 5 })).toMatchObject({ passage: 'The passage.', start: 0 });
    expect(handoffs.remainderAfterSend('whole', { text: 'The passage.', revision: 5 }, 4)).toBeUndefined();
  });
});
