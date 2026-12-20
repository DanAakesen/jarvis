import test from 'node:test';
import assert from 'node:assert/strict';
import * as contracts from './index.js';

const clientMessageId = '8f0a8b88-4f0e-4b43-a5a1-1d7c9b6f5e10';

test('Voice typed input wire examples', () => {
  contracts.voiceInputTextReadySchema.parse({ type: 'jarvis.voice.input_text.ready', maxChars: 4000 });
  contracts.voiceInputTextReadySchema.parse({ type: 'jarvis.voice.input_text.ready', maxChars: 4000, interruptResponse: false });
  contracts.voiceInputTextReadySchema.parse({
    type: 'jarvis.voice.input_text.ready', maxChars: 4000, interruptResponse: true, acceptsMicrophoneSuspended: true,
  });
  contracts.voiceInputTextSchema.parse({ type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej', microphoneSuspended: true });
  contracts.voiceInputTextIphoneSchema.parse({ type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej', microphoneSuspended: false });
  assert.equal(contracts.voiceInputTextIphoneSchema.safeParse({
    type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej', microphoneSuspended: 'yes',
  }).success, false);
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
  contracts.voiceInputTextIphoneSchema.parse({ type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej' });
  for (const extra of [{ windowsOrigin: {} }, { windowsTabGrant: 'g' }, { mailSelection: { accountId: 'a', threadId: 't', messageId: 'm', revision: 'r' } }]) {
    assert.equal(contracts.voiceInputTextIphoneSchema.safeParse({
      type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej', ...extra,
    }).success, false);
  }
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
  for (const reason of contracts.voiceReplyUnavailableReasons) {
    contracts.voiceReplyUnavailableSchema.parse({ type: 'jarvis.voice.reply.unavailable', messageId: '12', reason });
  }
  for (const change of [{ reason: 'busy' }, { messageId: '' }, { clientMessageId }, { messageId: undefined }]) {
    assert.equal(contracts.voiceReplyUnavailableSchema.safeParse({
      type: 'jarvis.voice.reply.unavailable', messageId: '12', reason: 'timeout', ...change,
    }).success, false);
  }
});
