import { describe, expect, it } from 'vitest';
import { boundedConfirmation, durableChange, MAX_ACTION_CONFIRMATION_CHARACTERS } from './action-outcome.js';

const said = 'Updated the meeting title.';

describe('durableChange: only a confirmed change may become a receipt', () => {
  it.each([
    ['a write that completed', { status: 'completed', detail: 'Saved.' }],
    ['a result with no status', { id: 'abc' }],
    ['a vault write that produced a commit', { commit: 'abc123' }],
    ['a result that is not an object', 'ok'],
    ['an event that was created', { status: 'completed', changed: true }],
  ])('counts %s as a change', (_label, result) => {
    expect(durableChange(result, said)).toEqual({ changed: true, confirmation: said });
  });

  it.each([
    ['a conflict', { status: 'conflict', conflicts: [{ eventId: 'event-1' }] }],
    ['an idempotent no-op', { status: 'completed', changed: false, detail: 'Already matches.' }],
    ['an unchanged result', { unchanged: true }],
    ['a replay', { replayed: true }],
    ['a duplicate', { duplicate: true }],
    ['a refused write', { status: 'declined' }],
    ['an unverified write', { status: 'unverified' }],
    ['a partial result with no items', { status: 'partial' }],
    ['a result that still needs approval', { status: 'needs_approval' }],
    ['a result awaiting confirmation', { status: 'Awaiting confirmation' }],
    ['a vault write with no commit', { commit: null }],
    ['a batch where nothing completed', { status: 'completed', items: [{ status: 'conflict' }, { status: 'failed' }] }],
  ])('does not count %s', (_label, result) => {
    expect(durableChange(result, said)).toEqual({ changed: false });
  });

  it('names only the completed items of a mixed batch, and says that others were not completed', () => {
    const change = durableChange({
      status: 'completed',
      items: [
        { status: 'completed', summary: 'Team sync' },
        { status: 'conflict', summary: 'Design review' },
        { status: 'completed', title: 'Lunch' },
      ],
    }, 'All three events were created.');
    expect(change).toMatchObject({ changed: true });
    const text = change.changed ? change.confirmation : '';
    expect(text).toContain('2 of 3 requested changes were completed');
    expect(text).toContain('"Team sync"');
    expect(text).toContain('"Lunch"');
    expect(text).toContain('1 was not completed');
    expect(text).not.toContain('Design review');
    expect(text).not.toContain('All three');
  });

  it('keeps the confirmation of a batch that fully completed', () => {
    expect(durableChange({ status: 'completed', items: [{ status: 'completed' }, { status: 'completed' }] }, 'Created both events.'))
      .toEqual({ changed: true, confirmation: 'Created both events.' });
  });

  it('leaves out an item title that looks like a secret', () => {
    const secret = `ghp_${'A'.repeat(36)}`;
    const change = durableChange({ items: [{ status: 'completed', summary: secret }, { status: 'conflict', summary: 'Other' }] }, said);
    const text = change.changed ? change.confirmation : '';
    expect(text).not.toContain(secret);
    expect(text).toContain('1 of 2 requested changes were completed');
  });
});

describe('boundedConfirmation', () => {
  it('keeps a short confirmation and clips a long one to a single bullet', () => {
    expect(boundedConfirmation(`  ${said}  `)).toBe(said);
    const clipped = boundedConfirmation('x'.repeat(5_000));
    expect(Array.from(clipped)).toHaveLength(MAX_ACTION_CONFIRMATION_CHARACTERS);
    expect(clipped.endsWith('…')).toBe(true);
  });
});
