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

test('Voice typed input picture', () => {
  const typed = { type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej' };
  const visual = { source: 'screen', turnId: clientMessageId, frameId: 'A'.repeat(32), capturedAt: '2026-05-01T10:00:00.000Z' };
  contracts.voiceInputTextReadySchema.parse({ type: 'jarvis.voice.input_text.ready', maxChars: 4000, acceptsVisualFrame: true });
  assert.equal(contracts.voiceInputTextReadySchema.safeParse({
    type: 'jarvis.voice.input_text.ready', maxChars: 4000, acceptsVisualFrame: false,
  }).success, false);
  for (const schema of [contracts.voiceInputTextSchema, contracts.voiceInputTextIphoneSchema]) {
    schema.parse({ ...typed, visual });
    for (const change of [
      { source: 'photos' }, { turnId: 'a b' }, { frameId: 'A'.repeat(31) }, { capturedAt: 'now' }, { capturedAt: undefined },
      { description: 'a cat' },
    ]) {
      assert.equal(schema.safeParse({ ...typed, visual: { ...visual, ...change } }).success, false);
    }
  }
});

test('Voice control capability and typed frame gate', () => {
  const ready = { type: 'jarvis.voice.control.ready', workStop: true };
  contracts.voiceControlReadySchema.parse(ready);
  contracts.voiceControlReadySchema.parse({ ...ready, joins: true });
  for (const change of [{ workStop: false }, { workStop: undefined }, { joins: false }, { joins: 'yes' }, { extra: 1 }]) {
    assert.equal(contracts.voiceControlReadySchema.safeParse({ ...ready, ...change }).success, false);
  }

  const typed = { type: 'jarvis.voice.input_text', clientMessageId, text: 'Hej' };
  const withJoins = { ...typed, joins: '12' };
  for (const control of [undefined, ready, { joins: undefined }]) {
    assert.equal(contracts.voiceInputTextSchemaFor(control).safeParse(typed).success, true);
    assert.equal(contracts.voiceInputTextSchemaFor(control).safeParse(withJoins).success, false);
    assert.equal(contracts.voiceInputTextSchemaFor(control, { iphone: true }).safeParse(withJoins).success, false);
  }
  const advertised = { ...ready, joins: true };
  assert.equal(contracts.voiceInputTextSchemaFor(advertised).safeParse(typed).success, true);
  assert.equal(contracts.voiceInputTextSchemaFor(advertised).safeParse(withJoins).success, true);
  assert.equal(contracts.voiceInputTextSchemaFor(advertised, { iphone: true }).safeParse(withJoins).success, true);
  assert.equal(contracts.voiceInputTextSchemaFor(advertised, { iphone: true }).safeParse({ ...withJoins, windowsOrigin: {} }).success, false);
  assert.equal(contracts.voiceInputTextSchemaFor(advertised).safeParse({ ...typed, joins: '' }).success, false);
  assert.equal(contracts.voiceInputTextSchemaFor(advertised).safeParse({ ...typed, extra: 1 }).success, false);
  // A receipt never carries the store's dispatch evidence; an older reader's receipt schema stays strict.
  assert.equal(contracts.voiceInputTextReceiptSchema.safeParse({
    type: 'jarvis.voice.input_text.receipt', clientMessageId, status: 'accepted', messageId: '12', dispatch: 'undispatched',
  }).success, false);
});

test('Voice work control wire examples', () => {
  const ids = { callId: 'call_1', responseId: 'resp_1' };
  contracts.voiceWorkActiveSchema.parse({ type: 'jarvis.voice.work.active', work: [] });
  contracts.voiceWorkActiveSchema.parse({ type: 'jarvis.voice.work.active', work: [ids, { callId: 'call-2', responseId: 'resp_2' }] });
  for (const work of [[{ callId: 'call_1' }], [{ ...ids, extra: 1 }], [{ callId: 'bad id', responseId: 'resp_1' }], 'call_1']) {
    assert.equal(contracts.voiceWorkActiveSchema.safeParse({ type: 'jarvis.voice.work.active', work }).success, false);
  }

  contracts.voiceWorkStopSchema.parse({ type: 'jarvis.voice.work.stop', callId: 'call_1' });
  contracts.voiceWorkStopSchema.parse({ type: 'jarvis.voice.work.stop', ...ids });
  for (const change of [{ callId: undefined }, { callId: '' }, { callId: 'x'.repeat(129) }, { responseId: 'a b' }, { ownerId: 'o' }, { conversationId: '1' }]) {
    assert.equal(contracts.voiceWorkStopSchema.safeParse({ type: 'jarvis.voice.work.stop', ...ids, ...change }).success, false);
  }

  const result = { type: 'jarvis.voice.work.stop.result' };
  for (const status of ['stopped', 'not_running']) {
    contracts.voiceWorkStopResultSchema.parse({ ...result, status, callId: 'call_1' });
    contracts.voiceWorkStopResultSchema.parse({ ...result, status, ...ids });
  }
  contracts.voiceWorkStopResultSchema.parse({ ...result, status: 'rejected', reason: 'not_ready', ...ids });
  contracts.voiceWorkStopResultSchema.parse({ ...result, status: 'rejected', reason: 'invalid' });
  for (const bad of [
    { status: 'rejected', reason: 'invalid', callId: 'call_1' },
    { status: 'rejected', reason: 'busy', callId: 'call_1' },
    { status: 'rejected', callId: 'call_1' },
    { status: 'stopped' },
    { status: 'stopped', callId: 'call_1', reason: 'invalid' },
    { status: 'other', callId: 'call_1' },
  ]) {
    assert.equal(contracts.voiceWorkStopResultSchema.safeParse({ ...result, ...bad }).success, false);
  }
  assert.deepEqual([...contracts.voiceWorkStopStatuses], ['stopped', 'not_running', 'rejected']);
  assert.deepEqual([...contracts.voiceWorkStopRejectionReasons], ['invalid', 'not_ready']);
});
