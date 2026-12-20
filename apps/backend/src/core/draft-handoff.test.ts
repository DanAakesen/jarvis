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
});
