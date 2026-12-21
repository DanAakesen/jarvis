import { describe, expect, it } from 'vitest';
import { about, clipGraphemes, type ToolReceipt } from '../core/tool-receipt.js';
import { boundedConfirmation, classifyResultStatus, MAX_ACTION_CONFIRMATION_CHARACTERS, receiptOutcome, unconfirmedOutcome } from './action-outcome.js';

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
  });

  it.each([
    ['a result with no sign of a change', { id: 'abc' }],
    ['a completed status the declaration does not recognise', { status: 'completed' }],
    ['no result at all', undefined],
    ['a conflict', { status: 'conflict', saved: true }],
    ['a comment that was already posted', { status: 'commented', saved: true, alreadyPosted: true }],
    ['a project that was already added', { status: 'completed', saved: true, alreadyAdded: true }],
    ['an item that already existed', { saved: true, created: false }],
    ['a plain pending status', { status: 'pending', saved: true }],
    ['a request that needs details', { saved: true, needsDetails: true }],
    ['a result that needs approval', { status: 'needs_approval', saved: true }],
    ['an idempotent no-op', { status: 'completed', changed: false, saved: true }],
    ['a replay', { replayed: true, saved: true }],
    ['a refused write', { status: 'declined', saved: true }],
    ['a vault write with no commit', { commit: null, saved: true }],
    ['a batch where nothing completed', { items: [{ status: 'conflict' }, { status: 'failed' }], saved: true }],
  ])('makes no "I did X" claim for %s, even when the declaration would', (_label, result) => {
    expect(receiptOutcome(receipt, input, result)).toEqual({ kind: 'unchanged' });
  });

  it.each([
    ['partial', { status: 'partial', saved: true }],
    ['unknown', { status: 'Unknown' }],
    ['a batch with an unverified item', { items: [{ status: 'conflict' }, { status: 'unverified' }] }],
  ])('says honestly that a %s result may have happened and should be checked', (_label, result) => {
    const outcome = receiptOutcome(receipt, input, result);
    expect(outcome.kind).toBe('unconfirmed');
    const text = outcome.kind === 'unchanged' ? '' : outcome.confirmation;
    expect(text).toContain('please check');
    expect(text).not.toMatch(/\b(done|completed)\b/i);
  });

  it('treats a declaration that cannot read the result as unconfirmed, never as done', () => {
    const broken: ToolReceipt = { intent: () => 'save a note', changed: () => { throw new Error('unexpected shape'); } };
    expect(receiptOutcome(broken, {}, { saved: true })).toMatchObject({ kind: 'unconfirmed' });
  });

  it('names only the completed items of a mixed batch, but lets the declaration speak for a batch that fully completed', () => {
    const mixed = receiptOutcome(receipt, {}, {
      items: [
        { status: 'completed', summary: 'Team sync' },
        { status: 'conflict', summary: 'Design review' },
        { status: 'completed', title: 'Lunch' },
      ],
    });
    expect(mixed.kind).toBe('unconfirmed');
    const text = mixed.kind === 'unchanged' ? '' : mixed.confirmation;
    expect(text).toContain('2 of 3 requested changes');
    expect(text).toContain('"Team sync"');
    expect(text).toContain('1 was not completed');
    expect(text).not.toContain('Design review');
    expect(receiptOutcome(receipt, input, { saved: true, items: [{ status: 'completed' }, { status: 'completed' }] }))
      .toEqual({ kind: 'changed', confirmation: saved });
  });
});

describe('unconfirmedOutcome', () => {
  it('says what was attempted and that it may have happened, and does not name an internal tool', () => {
    expect(unconfirmedOutcome(receipt, input).confirmation).toBe(
      'I tried to save the note "Weekly plan", but I could not confirm that it went through. It may have happened, so please check.');
  });
});

describe('classifyResultStatus for Voice results', () => {
  it('never counts a refused, cut-off or merely handed-over Voice result as done', () => {
    for (const status of ['cancelled_before_dispatch', 'refused_ambiguous', 'transcription_unavailable', 'uncorrelated_turn', 'invalid_arguments', 'too_late']) {
      expect(classifyResultStatus(status), status).toBe('not_done');
    }
    expect(classifyResultStatus('interrupted_after_dispatch')).toBe('unverified');
    expect(classifyResultStatus('delivered')).toBe('requested_or_queued');
  });
});

describe('boundedConfirmation', () => {
  it('never splits a surrogate pair or an emoji sequence when it shortens', () => {
    const family = '👨‍👩‍👧';
    const clipped = clipGraphemes(`ab${family.repeat(10)}`, 5);
    expect(clipped).toBe(`ab${family.repeat(2)}…`);
    expect(clipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(boundedConfirmation('😀'.repeat(1_000))).toBe(`${'😀'.repeat(MAX_ACTION_CONFIRMATION_CHARACTERS - 1)}…`);
  });
});
