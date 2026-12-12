import { describe, expect, it } from 'vitest';
import {
  backgroundOutreachDecision, backgroundOutreachReceipt, digestDecision, digestHeldReceipt,
  outreachQuietReasons, outreachRefusalCodes, outreachRefusalReason, trackedOutcome, withoutRefusalCode,
} from './event-queue.js';

const at = new Date('2026-11-16T10:00:00Z');
const REASON_COLUMN = 64;

describe('outreach hold receipts', () => {
  it('appends the refusal code to a held receipt and keeps the receipt without a code valid', () => {
    expect(backgroundOutreachReceipt('held', 'missing_evidence', 'no_match')).toBe('background_outreach:held:missing_evidence:no_match');
    expect(backgroundOutreachReceipt('held', 'missing_evidence')).toBe('background_outreach:held:missing_evidence');
    expect(backgroundOutreachReceipt('sent')).toBe('background_outreach:sent');
    expect(digestHeldReceipt('repeat', 'duplicate_text')).toBe('digest outreach held:repeat:duplicate_text');
    expect(digestHeldReceipt('repeat')).toBe('digest outreach held:repeat');
  });

  it('drops a code that does not belong to the hold reason instead of storing a misleading pair', () => {
    expect(backgroundOutreachReceipt('held', 'repeat', 'no_match')).toBe('background_outreach:held:repeat');
    expect(digestHeldReceipt('delivery_error', 'no_match')).toBe('digest outreach held:delivery_error');
  });

  it('keeps every code short enough for the 64-character run reason column', () => {
    for (const code of outreachRefusalCodes) {
      expect(code).toMatch(/^[a-z_]{1,19}$/u);
      const reason = outreachRefusalReason(code);
      expect(backgroundOutreachReceipt('held', reason, code).length).toBeLessThanOrEqual(REASON_COLUMN);
      expect(digestHeldReceipt(reason, code).length).toBeLessThanOrEqual(REASON_COLUMN);
    }
  });

  it('reads a coded held outcome back with the same label as an uncoded one', () => {
    const plain = backgroundOutreachDecision(at, 'background_outreach:held:missing_evidence');
    expect(plain).toMatchObject({ outcome: 'held', reason: expect.any(String) });
    for (const code of outreachRefusalCodes) {
      const reason = outreachRefusalReason(code);
      expect(backgroundOutreachDecision(at, backgroundOutreachReceipt('held', reason, code)))
        .toEqual(backgroundOutreachDecision(at, `background_outreach:held:${reason}`));
      expect(digestDecision(at, digestHeldReceipt(reason, code)))
        .toEqual(digestDecision(at, `digest outreach held:${reason}`));
    }
  });

  it('rejects a code that is unknown, belongs to another reason or has extra segments', () => {
    expect(backgroundOutreachDecision(at, 'background_outreach:held:missing_evidence:invented')).toBeNull();
    expect(backgroundOutreachDecision(at, 'background_outreach:held:repeat:no_match')).toBeNull();
    expect(backgroundOutreachDecision(at, 'background_outreach:held:missing_evidence:no_match:extra')).toBeNull();
    expect(backgroundOutreachDecision(at, 'background_outreach:sent:no_match')).toBeNull();
  });

  it('strips the code for clients that predate it and leaves anything else alone', () => {
    expect(withoutRefusalCode('background_outreach:held:missing_evidence:no_match')).toBe('background_outreach:held:missing_evidence');
    expect(withoutRefusalCode('background_outreach:held:missing_evidence')).toBe('background_outreach:held:missing_evidence');
    expect(withoutRefusalCode('digest outreach held:missing_evidence:no_match')).toBe('digest outreach held:missing_evidence:no_match');
    expect(withoutRefusalCode('background_outreach:held:missing_evidence:invented')).toBe('background_outreach:held:missing_evidence:invented');
    expect(withoutRefusalCode(null)).toBeNull();
  });

  it('stores per-event quiet reasons within 64 chars, parses them as quiet without breaking clients, and keeps text_unavailable neutral in track record', () => {
    for (const reason of outreachQuietReasons) {
      const receipt = backgroundOutreachReceipt('quiet', reason);
      expect(receipt).toBe(`background_outreach:quiet:${reason}`);
      expect(receipt.length).toBeLessThanOrEqual(REASON_COLUMN);
      expect(backgroundOutreachDecision(at, receipt)).toEqual({ at, outcome: 'quiet' });
    }
    expect(backgroundOutreachDecision(at, 'background_outreach:quiet:invented')).toBeNull();
    expect(backgroundOutreachDecision(at, 'background_outreach:quiet:not_worth_message:extra')).toBeNull();
    expect(trackedOutcome(backgroundOutreachReceipt('quiet', 'not_worth_message'))).toBe('quiet');
    expect(trackedOutcome(backgroundOutreachReceipt('quiet', 'inbox_only'))).toBe('sent');
    expect(trackedOutcome(backgroundOutreachReceipt('quiet', 'text_unavailable'))).toBeUndefined();
    expect(trackedOutcome(backgroundOutreachReceipt('quiet', 'morning_check_in'))).toBeUndefined();
    expect(trackedOutcome(backgroundOutreachReceipt('quiet', 'action_only'))).toBeUndefined();
  });
});
