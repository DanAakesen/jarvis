import { recoveryCopy } from '@jarvis/contracts';
import { describe, expect, it } from 'vitest';
import { failureWords, recoveryWords, toldBy, unresolvedReceipt, type CallFacts } from './tool-telling.js';
import { recoveryProblems } from './conformance/callable.testkit.js';
import {
  calendarPhoneRefusedNote, calendarPhoneShownNote, calendarPhoneUncertainNote, visualAttachedNote, withoutRouteNotes,
} from '../core/native-results.js';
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
    // Which messages or notes matched a search is evidence of the search, never the answer a message or note gives.
    expect(toldBy(facts({ readOnly: true, readout: 'I found 2 emails.', searchEvidence: true }))).toEqual({ partial: 'I found 2 emails.' });
    expect(toldBy(facts({ readOnly: true, readout: 'I found 2 emails.', searchEvidence: false }))).toEqual({ answer: 'I found 2 emails.' });
  });

  it('never tells Dan a sentence the route added for the model about a screen, and still tells the tool its own words', () => {
    for (const note of [visualAttachedNote, calendarPhoneShownNote, calendarPhoneRefusedNote, calendarPhoneUncertainNote]) {
      expect(toldBy(facts({ readOnly: true, confirmation: `Looked it up. ${note}` }))).toEqual({});
      expect(toldBy(facts({ readOnly: true, confirmation: `Looked it up. ${visualAttachedNote} ${note}` }))).toEqual({});
      expect(toldBy(facts({ readOnly: true, confirmation: `Opened Maps with a route to Aarhus. ${note}` })))
        .toEqual({ partial: 'Opened Maps with a route to Aarhus.' });
      expect(toldBy(facts({ readOnly: true, confirmation: `Looked it up. ${note}`, readout: 'Nothing today.' }))).toEqual({ answer: 'Nothing today.' });
      expect(toldBy(facts({ confirmation: `Added event: Dentist. ${note}`, changed: true }))).toEqual({ answer: 'Added event: Dentist.' });
    }
  });

  it('strips only a note the route appended at the end, so a sentence or title that merely contains one stays as written', () => {
    const quoted = `Added event: ${calendarPhoneShownNote}.`;
    expect(withoutRouteNotes(quoted)).toBe(quoted);
    const inside = `Added event: ${visualAttachedNote} Dentist.`;
    expect(withoutRouteNotes(inside)).toBe(inside);
    expect(withoutRouteNotes('Added event: Dentist.')).toBe('Added event: Dentist.');
    expect(toldBy(facts({ confirmation: quoted, changed: true }))).toEqual({ answer: quoted });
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
    expect(read).toEqual({ words: 'Nothing today.', spoken: 'Nothing today.', told: true, answered: true, readSucceeded: true });
    const write = evidence([receipt({ action: true, answer: 'Added event: Dentist.' })]);
    expect(write).toMatchObject({ words: `Added event: Dentist. ${recoveryCopy.replyNotWritten.en}`, told: true, answered: false });
  });

  it('never calls a blank readout an answer, so a blank can not reach the speaker as a verified result', () => {
    const blank = evidence([receipt({ answer: '  ' })]);
    expect(blank).toMatchObject({ told: false, answered: false });
    expect(blank.words.trim()).not.toBe('');
    expect(evidence([receipt({ answer: '' }), receipt({ answer: 'Nothing today.' })])).toEqual({ words: 'Nothing today.', told: true, answered: true, readSucceeded: true });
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

  it('tells every verified result, with no cap, and no partial text when a full answer exists', () => {
    const many = evidence(Array.from({ length: 8 }, (_, at) => receipt({ answer: `Result ${at}.` })));
    expect(many.words).toBe(Array.from({ length: 8 }, (_, at) => `Result ${at}.`).join(' '));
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

  it('says a read that finished but was never answered is a reply not written, not a failed lookup, in both languages', () => {
    for (const language of ['en', 'da'] as const) {
      const silent = evidence([receipt()], { language });
      expect(silent).toEqual({
        words: recoveryCopy.replyNotWritten[language], spoken: recoveryCopy.replyNotWritten[language], told: false, answered: false, readSucceeded: true,
      });
      expect(evidence([receipt({ failed: true })], { language })).toMatchObject({ words: recoveryCopy.generic[language], readSucceeded: false });
      expect(evidence([receipt(), receipt({ failed: true })], { language }).words)
        .toBe(`${recoveryCopy.replyNotWritten[language]} ${recoveryCopy.generic[language]}`);
    }
  });

  it('keeps an unconfirmed action clear beside a silent read, and a write alone with nothing told is not a read', () => {
    expect(evidence([receipt(), unresolvedReceipt('x')]).words).toBe(recoveryCopy.unsure.en);
    expect(evidence([receipt()], { unverified: true, effects: true }).words).toBe(recoveryCopy.unsure.en);
    expect(evidence([receipt({ action: true })], { effects: true })).toMatchObject({ words: recoveryCopy.unsure.en, readSucceeded: false });
    expect(evidence([receipt({ action: true })]).words).toBe(recoveryCopy.generic.en);
  });

  it('tells a write ahead of the lookups, each in the order it happened, and never a read the write made stale', () => {
    const lookup = (text: string) => receipt({ answer: text });
    const told = evidence([lookup('Before.'), lookup('Noise A.'), receipt({ action: true, answer: 'Moved the meeting.' }), lookup('After A.'), lookup('After B.')]);
    expect(told.words).toBe(`Moved the meeting. After A. After B. ${recoveryCopy.replyNotWritten.en}`);
    expect(told.answered).toBe(false);
    // A write that failed, one that was only shown, and one Dan was told could not be confirmed leave the earlier read standing.
    expect(evidence([lookup('Before.'), receipt({ action: true, failed: true })]).words).toContain('Before.');
    expect(evidence([lookup('Before.'), receipt({ action: true, presentationOnly: true, visual: true, answer: 'Opened it.' })]).words).toContain('Before.');
    expect(evidence([lookup('Before.'), unresolvedReceipt('x', 'save the file')]).words).toBe("Before. I tried to save the file, but I couldn't confirm it went through.");
    // The same sentence from two calls is said once.
    expect(evidence([lookup('Same.'), lookup('Same.')]).words).toBe('Same.');
  });

  it('keeps a link for Chat and leaves it out of what a voice reads aloud', () => {
    const route = receipt({ partial: 'Opened Maps with a route to Aarhus.', link: 'Open it in Apple Maps: https://maps.apple.com/?daddr=Aarhus' });
    const told = evidence([route]);
    expect(told.words).toBe(`Opened Maps with a route to Aarhus. Open it in Apple Maps: https://maps.apple.com/?daddr=Aarhus ${recoveryCopy.replyNotWritten.en}`);
    expect(told.spoken).toBe(`Opened Maps with a route to Aarhus. ${recoveryCopy.replyNotWritten.en}`);
    expect(told.spoken).not.toMatch(/https?:/u);
  });

  it('says a search that only listed what it found is not a finished answer', () => {
    const found = evidence([receipt({ partial: 'I found 2 emails. Invoice, from Anna.' })]);
    expect(found).toMatchObject({ told: true, answered: false });
    expect(found.words).toBe(`I found 2 emails. Invoice, from Anna. ${recoveryCopy.replyNotWritten.en}`);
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
    expect(recoveryProblems(tool, 'ok', true, [receipt()])).toEqual([]);
    expect(recoveryProblems(tool, 'ok', true, [receipt({ failed: true })])).not.toEqual([]);
  });
});
