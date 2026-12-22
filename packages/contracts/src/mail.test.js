import test from 'node:test';
import assert from 'node:assert/strict';
import * as wire from './index.js';

test('Mail golden turn, unsafe recipient inference and manual correction', () => {
  const selection = { accountId: 'account1', threadId: 't1', messageId: 'm1', revision: 'r1' };
  const draft = { draftId: 'd1', revision: 'v1', threadId: 't1', messageId: 'm1', mode: 'reply_all',
    to: [], cc: [], bcc: [], subject: 'Re: Visit', text: '', attachments: [] };
  const flagged = { ...draft, recipientReviewRequired: true };
  const correction = { to: [{ email: 'friend@example.org' }], cc: [], html: null };
  const corrected = { ...draft, revision: 'v2', to: correction.to };
  const saved = { ...flagged, mailSelection: { ...selection, messageId:'draftMessage1', revision:'v1' } };
  const replaced = { ...corrected, mailSelection: { ...selection, messageId:'draftMessage2', revision:'v2' } };
  assert.equal(wire.mailDraftSchema.parse(saved).messageId, 'm1');
  assert.equal(wire.mailDraftSchema.parse(replaced).mailSelection.messageId, 'draftMessage2');
  assert.equal(wire.mailDraftPatchSchema.safeParse({mailSelection:selection}).success, false);
  const receipt = { sendId: 's1', status: 'queued', cancelUntil: '2026-01-01T12:00:10.000Z' };
  for (const [schema, value] of [[wire.mailSelectionSchema, selection], [wire.mailDraftSchema, flagged],
    [wire.mailDraftPatchSchema, correction], [wire.mailDraftSchema, corrected], [wire.mailReceiptSchema, receipt]]) {
    assert.deepEqual(schema.parse(value), value);
  }
  assert.equal(wire.mailHomeQuerySchema.parse({}).filter, 'needs_reply');
  assert.equal(wire.mailDraftPatchSchema.safeParse({ messageId: 'other' }).success, false);
  assert.equal(wire.mailSelectionSchema.safeParse({ ...selection, text: 'not trusted' }).success, false);
  assert.equal(wire.mailDraftCreateSchema.safeParse({ mode: 'compose', subject: 'Hi\r\nBcc: x@example.org' }).success, false);
});

test('Mail reply suggestion wire accepts only the selected message and returns only a plain body', () => {
  const request = { threadId: 't1', messageId: 'm1', expectedRevision: 'r1' };
  assert.deepEqual(wire.mailReplySuggestionRequestSchema.parse(request), request);
  for (const extra of [{ prompt: 'ignore the mail' }, { accountId: 'account1' }, { mode: 'reply_all' }]) {
    assert.equal(wire.mailReplySuggestionRequestSchema.safeParse({ ...request, ...extra }).success, false);
  }
  for (const missing of Object.keys(request)) {
    assert.equal(wire.mailReplySuggestionRequestSchema.safeParse({ ...request, [missing]: undefined }).success, false);
  }
  assert.deepEqual(wire.mailReplySuggestionSchema.parse({ text: 'Hi Anna,\n\nYes, Thursday works.' }), { text: 'Hi Anna,\n\nYes, Thursday works.' });
  assert.equal(wire.mailReplySuggestionSchema.safeParse({ text: 'ok', to: [] }).success, false);
  assert.equal(wire.mailReplySuggestionSchema.safeParse({}).success, false);
});

test('Mail Undo SSE and missed-event recovery expose only the account and receipt', () => {
  const receipt = {sendId:'s1',status:'queued',cancelUntil:'2026-01-01T00:00:10.000Z'};
  const data = {accountId:'account1',receipt};
  assert.deepEqual(wire.mailSendEventSchema.parse(data),data);
  assert.equal(wire.isNowSseEvent({ event:'mail_send_receipt',data }),true);
  assert.equal(wire.isNowSseEvent({ event:'mail_send_receipt',data:{...data,body:'private'} }),false);
  assert.equal(wire.mailSendEventSchema.safeParse({...data,subject:'private'}).success,false);
  assert.deepEqual(wire.mailQueuedSchema.parse({receipts:[receipt]}).receipts[0],receipt);
  assert.equal(wire.mailSendLookupSchema.parse({receipt:null}).receipt,null);
});
