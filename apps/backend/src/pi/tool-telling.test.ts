import { recoveryCopy } from '@jarvis/contracts';
import { describe, expect, it } from 'vitest';
import { failureWords, recoveryWords, toldBy, unresolvedReceipt, type CallFacts } from './tool-telling.js';
import { recoveryProblems } from './conformance/callable.testkit.js';
import type { PiTurnGrant } from './turns.js';

type Receipt = PiTurnGrant['receipts'][number];

const facts = (over: Partial<CallFacts> = {}): CallFacts => ({
  tool: 'brand_new_tool', readOnly: false, outcome: 'ok', notDone: false, confirmation: 'brand_new_tool answered.',
  changed: false, outcomeUnknown: false, language: 'en', ...over,
});
const receipt = (over: Partial<Receipt> = {}): Receipt => ({ confirmation: 'x', action: false, ...over });
const evidence = (receipts: Receipt[], over: { language?: 'da' | 'en'; unverified?: boolean; effects?: boolean } = {}) =>
  recoveryWords({ receipts, language: 'en', unverified: false, effects: false, ...over });

describe('what a finished call can say for itself', () => {
  it('tells a read from its own readout, or a specific confirmation as a partial answer, and never a placeholder', () => {
    expect(toldBy(facts({ readOnly: true, readout: 'Nothing today.' }))).toEqual({ answer: 'Nothing today.' });
    expect(toldBy(facts({ readOnly: true, confirmation: 'Opened Maps with a route to Aarhus.' }))).toEqual({ partial: 'Opened Maps with a route to Aarhus.' });
    expect(toldBy(facts({ readOnly: true, confirmation: 'Looked it up.' }))).toEqual({});
    expect(toldBy(facts({ readOnly: true, confirmation: 'Shown.' }))).toEqual({});
    expect(toldBy(facts({ readOnly: true, confirmation: 'brand_new_tool answered.' }))).toEqual({});
  });

  it('tells a write only when the door confirmed it, in the owner language, and leaves the tool name out', () => {
    expect(toldBy(facts({ confirmation: 'Added event: Dentist.', changed: true }))).toEqual({ answer: 'Added event: Dentist.' });
    expect(toldBy(facts({ changed: true }))).toEqual({ answer: recoveryCopy.done.en });
    expect(toldBy(facts({ changed: true, language: 'da' }))).toEqual({ answer: recoveryCopy.done.da });
    expect(toldBy(facts())).toEqual({});
  });

  it('marks a failure without words, and a failed write that could have started as unresolved', () => {
    expect(toldBy(facts({ readOnly: true, outcome: 'error' }))).toEqual({ failed: true });
    expect(toldBy(facts({ outcome: 'refused' }))).toEqual({ failed: true });
    expect(toldBy(facts({ notDone: true, changed: true }))).toEqual({ failed: true });
    expect(toldBy(facts({ readOnly: true, outcome: 'error', outcomeUnknown: true }))).toEqual({ failed: true });
    expect(toldBy(facts({ outcome: 'error', outcomeUnknown: true, intent: 'pay the invoice' })))
      .toEqual({ failed: true, unresolved: { intent: 'pay the invoice' } });
    expect(toldBy(facts({ outcomeUnknown: true }))).toEqual({ unresolved: {} });
  });
});

describe('what Dan hears when the model wrote no answer', () => {
  it('says one plain sentence for an ordinary failure, in English and in Danish, and no retry advice', () => {
    expect(evidence([receipt({ failed: true })]).words).toBe(recoveryCopy.generic.en);
    expect(evidence([receipt({ failed: true })], { language: 'da' }).words).toBe(recoveryCopy.generic.da);
    expect(evidence([]).words).toBe(recoveryCopy.generic.en);
    expect(`${recoveryCopy.generic.en} ${recoveryCopy.generic.da}`).not.toMatch(/try again|retry|prøv igen/iu);
  });

  it('warns about a change only when something could have changed', () => {
    expect(evidence([], { effects: true }).words).toBe(recoveryCopy.unsure.en);
    expect(evidence([], { unverified: true, language: 'da' }).words).toBe(recoveryCopy.unsure.da);
    expect(evidence([receipt({ answer: 'Nothing today.' })]).words).not.toContain(recoveryCopy.unsure.en);
    expect(failureWords('en', false)).toBe(recoveryCopy.generic.en);
    expect(failureWords('da', true)).toBe(recoveryCopy.unsure.da);
    expect(failureWords('en', undefined)).toBe(recoveryCopy.unsure.en);
  });

  it('gives a verified read as the whole answer, and a write as an answer that still needs the model closing words', () => {
    const read = evidence([receipt({ answer: 'Nothing today.' })]);
    expect(read).toEqual({ words: 'Nothing today.', told: true, answered: true });
    const write = evidence([receipt({ action: true, answer: 'Added event: Dentist.' })]);
    expect(write).toMatchObject({ words: `Added event: Dentist. ${recoveryCopy.replyNotWritten.en}`, told: true, answered: false });
  });

  it('never calls a blank readout an answer, so a blank can not reach the speaker as a verified result', () => {
    const blank = evidence([receipt({ answer: '  ' })]);
    expect(blank).toMatchObject({ told: false, answered: false });
    expect(blank.words.trim()).not.toBe('');
    expect(evidence([receipt({ answer: '' }), receipt({ answer: 'Nothing today.' })])).toEqual({ words: 'Nothing today.', told: true, answered: true });
  });

  it('keeps a mixed turn whole: what worked, what did not, and what is unresolved', () => {
    const mixed = evidence([
      receipt({ answer: 'Found 2 notes.' }),
      receipt({ failed: true }),
      unresolvedReceipt('The save may have gone through.', 'save the file'),
    ]);
    expect(mixed.words).toBe(`Found 2 notes. ${recoveryCopy.generic.en} I tried to save the file, but I couldn't confirm it went through.`);
    expect(mixed.answered).toBe(false);
    const danish = evidence([unresolvedReceipt('x', 'save the file')], { language: 'da' });
    expect(danish.words).toBe(recoveryCopy.unsure.da);
  });

  it('lists at most five results and says there is more, with no partial text when a full answer exists', () => {
    const many = evidence(Array.from({ length: 8 }, (_, at) => receipt({ answer: `Result ${at}.` })));
    expect(many.words.startsWith('Result 0. Result 1. Result 2. Result 3. Result 4. ')).toBe(true);
    expect(many.words).toContain(recoveryCopy.more.en);
    expect(many.words).not.toContain('Result 5.');
    expect(many.answered).toBe(true);
    expect(evidence([receipt({ answer: 'Full.' }), receipt({ partial: 'Part.' })]).words).toBe(`Full. ${recoveryCopy.replyNotWritten.en}`);
    expect(evidence([receipt({ partial: 'Part.' })]).words).toBe(`Part. ${recoveryCopy.replyNotWritten.en}`);
  });

  it('does not repeat a read that is already on screen, and says so when nothing else can be told', () => {
    expect(evidence([receipt({ visual: true, answer: 'Shown.' })]).words).toBe(recoveryCopy.replyNotWritten.en);
    expect(evidence([receipt({ visual: true })]).words).toBe(recoveryCopy.replyNotWritten.en);
    expect(evidence([receipt({ visual: true }), receipt({ action: true, answer: 'Added event: Dentist.' })]).words)
      .toBe(`Added event: Dentist. ${recoveryCopy.replyNotWritten.en}`);
  });
});

describe('the registry-wide guard on what Dan is told', () => {
  it('passes a tool nobody registered a rule for, whatever it did, and catches a leak or a failure told as done', () => {
    const tool = 'brand_new_tool';
    expect(recoveryProblems(tool, 'ok', true, [])).toEqual([]);
    expect(recoveryProblems(tool, 'ok', true, [receipt({ answer: 'Found 2 things.' })])).toEqual([]);
    expect(recoveryProblems(tool, 'error', false, [receipt({ action: true, failed: true })])).toEqual([]);
    expect(recoveryProblems(tool, 'ok', true, [receipt({ answer: `${tool} answered.` })])).not.toEqual([]);
    expect(recoveryProblems(tool, 'ok', true, [receipt({ answer: '{"events":[]}' })])).not.toEqual([]);
    expect(recoveryProblems(tool, 'error', true, [receipt({ answer: 'Found 2 things.' })])).not.toEqual([]);
  });
});
