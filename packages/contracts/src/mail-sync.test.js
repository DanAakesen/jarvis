import test from 'node:test';
import assert from 'node:assert/strict';
import * as wire from './index.js';

const thread = { threadId: 't1', messageId: 'm1', revision: 'r1', subject: 'Plans', from: { email: 'a@example.org' },
  at: '2026-01-01T12:00:00.000Z', labelIds: ['INBOX'], unread: true, starred: false, important: false,
  snippet: 'Hi', hasAttachments: false, count: 1 };

test('Mail mirror reads keep the /mail shapes and add freshness without loosening them', () => {
  const state = { accountId: 'a1', phase: 'history', recentReady: true, historyComplete: false,
    counts: { threads: 1000, messages: 1500, bodiesPending: 3, bodiesUnavailable: 0, files: 0 }, syncCursor: 'c1',
    lastSyncedAt: '2026-01-01T12:00:00.000Z', nextAttemptAt: null, notifications: { state: 'off', expiresAt: null }, error: null };
  assert.deepEqual(wire.mailSyncStateSchema.parse(state), state);
  assert.equal(wire.mailSyncStateSchema.safeParse({ ...state, phase: 'other' }).success, false);
  const page = { items: [thread], nextCursor: null, syncCursor: 'c1', stale: false, fetchedAt: state.lastSyncedAt,
    source: 'mirror', complete: false, unsupported: ['larger:5M'] };
  assert.deepEqual(wire.mailSyncPageSchema.parse(page), page);
  assert.equal(wire.mailPageSchema.safeParse(page).success, false);
  assert.equal(wire.mailSyncPageSchema.safeParse({ ...page, source: 'gmail' }).success, false);
  const changes = { changedThreadIds: ['t1'], removedThreadIds: [], syncCursor: 'c2', resetRequired: false, hasMore: false, phase: 'idle' };
  assert.deepEqual(wire.mailSyncChangesSchema.parse(changes), changes);
  assert.equal(wire.mailSyncChangesQuerySchema.parse({ cursor: 'c1' }).limit, 200);
  assert.equal(wire.mailSyncRefreshSchema.parse({}).scope, 'changes');
  assert.equal(wire.mailSyncRefreshSchema.parse({ scope: 'bodies', threadId: 't1' }).threadId, 't1');
  assert.equal(wire.mailSyncRefreshSchema.safeParse({ scope: 'full', threadId: 't1' }).success, false);
  assert.equal(wire.mailSyncRefreshSchema.safeParse({ threadId: 't1' }).success, false);
  assert.deepEqual(wire.mailSyncRefreshedSchema.parse({ state, bodies: { threadId: 't1', result: 'deferred', retryAfterSeconds: 30 } }).bodies, { threadId: 't1', result: 'deferred', retryAfterSeconds: 30 });
  assert.deepEqual(wire.mailSyncRefreshedSchema.parse({ state }), { state });
  const detail = { thread, source: 'mirror', fetchedAt: state.lastSyncedAt, bodyStates: [{ messageId: 'm1', state: 'pending' }],
    messages: [{ threadId: 't1', messageId: 'm1', revision: 'r1', subject: 'Plans', from: thread.from, at: thread.at, labelIds: ['INBOX'],
      to: [], cc: [], replyTo: [], text: '', attachments: [] }] };
  assert.deepEqual(wire.mailSyncDetailSchema.parse(detail), detail);
});

test('Mail mirror body states agree with a message content gap and never claim a lost body is whole', () => {
  const at = '2026-01-01T12:00:00.000Z';
  const from = { email: 'a@example.org' };
  const message = (messageId, extra = {}) => ({ threadId: 't1', messageId, revision: 'r1', subject: 'Plans', from, at, labelIds: ['INBOX'],
    to: [], cc: [], replyTo: [], text: '', attachments: [], ...extra });
  const gap = (status) => ({ status, parts: [{ part: 'html', reason: 'incomplete' }] });
  const detail = (messages, states) => ({ thread, source: 'mirror', fetchedAt: at, messages,
    bodyStates: states.map(([messageId, state]) => ({ messageId, state })) });
  const ok = detail([message('a', { text: 'Hi', contentGap: gap('alternative') }), message('b', { contentGap: gap('unavailable') }),
    message('c', { text: 'Part', contentGap: gap('partial') }), message('d')], [['a', 'ready'], ['b', 'unavailable'], ['c', 'unavailable'], ['d', 'pending']]);
  assert.deepEqual(wire.mailSyncDetailSchema.parse(ok), ok);
  // Existing strict readers keep rejecting mirror fields, so a client decodes the mirror with the sync schema.
  assert.equal(wire.mailDetailSchema.safeParse(ok).success, false);
  assert.equal(wire.mailDetailSchema.safeParse({ thread, messages: ok.messages }).success, true);
  const lie = (state, extra) => wire.mailSyncDetailSchema.safeParse(detail([message('a', extra)], [['a', state]])).success;
  assert.equal(lie('ready', { contentGap: gap('unavailable') }), false);
  assert.equal(lie('ready', { text: 'Part', contentGap: gap('partial') }), false);
  assert.equal(lie('pending', { text: 'Hi' }), false);
  assert.equal(lie('pending', { contentGap: gap('alternative') }), false);
  assert.equal(wire.mailSyncDetailSchema.safeParse(detail([message('a')], [['x', 'ready']])).success, false);
});

test('A message with no usable sender carries an explicit unknown sender, never an invented address', () => {
  const at = '2026-01-01T12:00:00.000Z';
  const message = (from, extra = {}) => ({ threadId: 't1', messageId: 'm1', revision: 'r1', subject: 'Plans', from, at, labelIds: ['INBOX'],
    to: [], cc: [], replyTo: [], text: 'Hi', attachments: [], ...extra });
  const ok = (from, extra) => wire.mailMessageSchema.safeParse(message(from, extra)).success;
  assert.equal(ok({ email: '', unknown: true }), true);
  assert.equal(ok({ email: '', unknown: true, name: 'Postmaster' }), true);
  assert.equal(ok({ email: 'a@example.org', name: 'A' }), true);
  assert.equal(ok({ unknown: true }), false);
  assert.equal(ok({ unknown: true, email: 'root@localhost' }), false);
  assert.equal(ok({ email: '', unknown: false }), false);
  assert.equal(ok({ email: '' }), false);
  assert.equal(ok({}), false);
  assert.equal(ok({ email: 'root@localhost' }), false);
  assert.equal(ok({ email: '', unknown: true }, { contentGap: { status: 'unavailable', parts: [{ part: 'html', reason: 'missing' }] } }), true);
  assert.equal(wire.mailSyncDetailSchema.safeParse({ thread, source: 'mirror', fetchedAt: at, messages: [message({ email: '', unknown: true })],
    bodyStates: [{ messageId: 'm1', state: 'ready' }] }).success, true);
});
