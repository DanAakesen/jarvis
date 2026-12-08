import { describe, expect, it } from 'vitest';
import { about, clipGraphemes, intentOf, type ToolReceipt } from '../core/tool-receipt.js';
import { boundedConfirmation, MAX_ACTION_CONFIRMATION_CHARACTERS, receiptOutcome, unconfirmedOutcome } from './action-outcome.js';

/** A declaration for an invented tool: only a result that says `saved: true` is a change. */
const receipt: ToolReceipt = {
  intent: input => `save ${about('note', input.title)}`,
  changed: (result, input) => (result.saved === true ? `I saved ${about('note', input.title)}.` : undefined),
};
const input = { title: 'Weekly plan' };
const saved = 'I saved the note "Weekly plan".';

describe('receiptOutcome: a receipt needs a positive, tool-declared signal', () => {
  it('turns a result the declaration recognises into a plain-language confirmation', () => {
    expect(receiptOutcome(receipt, input, { status: 'completed', saved: true })).toEqual({ kind: 'changed', confirmation: saved });
    expect(receiptOutcome(receipt, input, { saved: true })).toEqual({ kind: 'changed', confirmation: saved });
  });

  it.each([
    ['a result with no sign of a change', { id: 'abc' }],
    ['a completed status the declaration does not recognise', { status: 'completed' }],
    ['a result that is not an object', 'ok'],
    ['an empty result', undefined],
  ])('makes no claim for %s', (_label, result) => {
    expect(receiptOutcome(receipt, input, result)).toEqual({ kind: 'unchanged' });
  });

  it.each([
    ['a conflict', { status: 'conflict', saved: true }],
    ['a comment that was already posted', { status: 'commented', saved: true, alreadyPosted: true }],
    ['a project that was already added', { status: 'completed', saved: true, alreadyAdded: true }],
    ['an item that already existed', { saved: true, created: false }],
    ['a plain pending status', { status: 'pending', saved: true }],
    ['a queued status', { status: 'Queued', saved: true }],
    ['a request that needs details', { saved: true, needsDetails: true }],
    ['a result that needs approval', { status: 'needs_approval', saved: true }],
    ['a result awaiting confirmation', { status: 'Awaiting confirmation', saved: true }],
    ['an idempotent no-op', { status: 'completed', changed: false, saved: true }],
    ['an unchanged result', { unchanged: true, saved: true }],
    ['a replay', { replayed: true, saved: true }],
    ['a duplicate', { duplicate: true, saved: true }],
    ['a refused write', { status: 'declined', saved: true }],
    ['a vault write with no commit', { commit: null, saved: true }],
    ['a batch where nothing completed', { items: [{ status: 'conflict' }, { status: 'failed' }], saved: true }],
  ])('does not claim a change for %s, even when the declaration would', (_label, result) => {
    expect(receiptOutcome(receipt, input, result)).toEqual({ kind: 'unchanged' });
  });

  it.each([
    ['partial', { status: 'partial', saved: true }],
    ['unverified', { status: 'unverified' }],
    ['unknown', { status: 'Unknown' }],
    ['a batch with an unverified item', { items: [{ status: 'conflict' }, { status: 'unverified' }] }],
  ])('says honestly that a %s result may have happened and should be checked', (_label, result) => {
    const outcome = receiptOutcome(receipt, input, result);
    expect(outcome.kind).toBe('unconfirmed');
    const text = outcome.kind === 'unchanged' ? '' : outcome.confirmation;
    expect(text).toContain('could not confirm');
    expect(text).toContain('please check');
    expect(text).not.toMatch(/\b(done|completed)\b/i);
  });

  it('treats a declaration that cannot read the result as unconfirmed, never as done', () => {
    const broken: ToolReceipt = { intent: () => 'save a note', changed: () => { throw new Error('unexpected shape'); } };
    expect(receiptOutcome(broken, {}, { saved: true })).toMatchObject({ kind: 'unconfirmed' });
  });

  it('names only the completed items of a mixed batch, says that others were not completed and asks for a check', () => {
    const outcome = receiptOutcome(receipt, {}, {
      items: [
        { status: 'completed', summary: 'Team sync' },
        { status: 'conflict', summary: 'Design review' },
        { status: 'completed', title: 'Lunch' },
      ],
    });
    expect(outcome.kind).toBe('unconfirmed');
    const text = outcome.kind === 'unchanged' ? '' : outcome.confirmation;
    expect(text).toContain('2 of 3 requested changes');
    expect(text).toContain('"Team sync"');
    expect(text).toContain('"Lunch"');
    expect(text).toContain('1 was not completed');
    expect(text).not.toContain('Design review');
  });

  it('lets the declaration speak for a batch that fully completed', () => {
    expect(receiptOutcome(receipt, input, { saved: true, items: [{ status: 'completed' }, { status: 'completed' }] }))
      .toEqual({ kind: 'changed', confirmation: saved });
  });

  it('leaves out an item title that looks like a secret', () => {
    const secret = `ghp_${'A'.repeat(36)}`;
    const outcome = receiptOutcome(receipt, {}, { items: [{ status: 'completed', summary: secret }, { status: 'conflict', summary: 'Other' }] });
    const text = outcome.kind === 'unchanged' ? '' : outcome.confirmation;
    expect(text).not.toContain(secret);
    expect(text).toContain('1 of 2 requested changes');
  });
});

describe('unconfirmedOutcome', () => {
  it('says what was attempted and that it may have happened, and does not name an internal tool', () => {
    const { confirmation } = unconfirmedOutcome(receipt, input);
    expect(confirmation).toBe('I tried to save the note "Weekly plan", but I could not confirm that it went through. It may have happened, so please check.');
  });

  it('falls back to a generic phrase when the arguments cannot be read', () => {
    const throwing: ToolReceipt = { intent: () => { throw new Error('bad input'); }, changed: () => undefined };
    expect(intentOf(throwing, 'not an object')).toBe('make a change for you');
    expect(unconfirmedOutcome(throwing, null).confirmation).toContain('make a change for you');
  });
});

describe('boundedConfirmation', () => {
  it('keeps a short confirmation and clips a long one to a single bullet', () => {
    expect(boundedConfirmation(`  ${saved}  `)).toBe(saved);
    const clipped = boundedConfirmation('x'.repeat(5_000));
    expect(Array.from(clipped)).toHaveLength(MAX_ACTION_CONFIRMATION_CHARACTERS);
    expect(clipped.endsWith('…')).toBe(true);
  });

  it('never splits a surrogate pair or an emoji sequence when it shortens', () => {
    const family = '👨‍👩‍👧';
    const clipped = clipGraphemes(`ab${family.repeat(10)}`, 5);
    expect(clipped).toBe(`ab${family.repeat(2)}…`);
    expect(clipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(boundedConfirmation('😀'.repeat(1_000))).toBe(`${'😀'.repeat(MAX_ACTION_CONFIRMATION_CHARACTERS - 1)}…`);
  });
});
