import { describe, expect, it } from 'vitest';
import { decideSubmission, submissionKey, submissionPayloadHash } from './conversation-submissions.js';

describe('client submission identity', () => {
  it('hashes the words and attachments of one press, not the order or case of its attachment IDs', () => {
    const a = '0f8fad5b-d9cb-469f-a165-70867728950e', b = '6b29fc40-ca47-1067-b31d-00dd010662da';
    expect(submissionPayloadHash('Add oat milk', [a, b])).toBe(submissionPayloadHash('Add oat milk', [b.toUpperCase(), a]));
    expect(submissionPayloadHash('Add oat milk', [a])).not.toBe(submissionPayloadHash('Add oat milk', [a, b]));
    expect(submissionPayloadHash('Add oat milk')).not.toBe(submissionPayloadHash('Add soy milk'));
    expect(submissionKey('0F8FAD5B-D9CB-469F-A165-70867728950E')).toBe('0f8fad5b-d9cb-469f-a165-70867728950e');
  });

  it('accepts a new ID, replays the same payload and refuses a different one', () => {
    const receipt = { kind: 'steer', payloadHash: submissionPayloadHash('Add oat milk'), sessionId: '7', messageId: '2', turnId: '1' } as const;
    expect(decideSubmission(undefined, receipt.payloadHash)).toEqual({ accept: true });
    expect(decideSubmission(receipt, receipt.payloadHash)).toEqual({ replay: receipt });
    expect(decideSubmission(receipt, submissionPayloadHash('Add soy milk'))).toEqual({ conflict: true });
  });
});
