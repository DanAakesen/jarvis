import test from 'node:test';
import assert from 'node:assert/strict';
import * as contracts from './index.js';

const clientMessageId = '8f0a8b88-4f0e-4b43-a5a1-1d7c9b6f5e10';

test('Voice typed input wire examples', () => {
  contracts.voiceInputTextReadySchema.parse({ type: 'jarvis.voice.input_text.ready', maxChars: 4000 });
  contracts.voiceInputTextReadySchema.parse({ type: 'jarvis.voice.input_text.ready', maxChars: 4000, interruptResponse: false });
  contracts.voiceInputTextSchema.parse({
    type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej',
    mailSelection: { accountId: 'a', threadId: 't', messageId: 'm', revision: 'r' },
  });
  assert.equal(contracts.voiceInputTextSchema.safeParse({
    type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej', timingVersion: 1,
  }).success, false);
  contracts.voiceInputTextSchema.parse({
    type: 'jarvis.voice.input_text', clientMessageId, text: 'x'.repeat(4000),
  });
  contracts.voiceInputTextReceiptSchema.parse({
    type: 'jarvis.voice.input_text.receipt', clientMessageId, status: 'accepted', messageId: '12',
  });
  for (const reason of contracts.voiceInputTextRejectionReasons) {
    contracts.voiceInputTextReceiptSchema.parse({
      type: 'jarvis.voice.input_text.receipt', clientMessageId, status: 'rejected', reason,
    });
  }
  for (const change of [{ text: '  ' }, { text: 'x'.repeat(4001) }, { clientMessageId: 'nope' }, { extra: 1 }]) {
    assert.equal(contracts.voiceInputTextSchema.safeParse({
      type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej', ...change,
    }).success, false);
  }
  assert.equal(contracts.voiceInputTextReceiptSchema.safeParse({
    type: 'jarvis.voice.input_text.receipt', clientMessageId, status: 'rejected', reason: 'other',
  }).success, false);
  assert.equal(contracts.voiceInputTextReceiptSchema.safeParse({
    type: 'jarvis.voice.input_text.receipt', clientMessageId, status: 'accepted',
  }).success, false);
});
