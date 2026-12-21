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
  const detail = { thread, source: 'mirror', fetchedAt: state.lastSyncedAt, bodyStates: [{ messageId: 'm1', state: 'pending' }],
    messages: [{ threadId: 't1', messageId: 'm1', revision: 'r1', subject: 'Plans', from: thread.from, at: thread.at, labelIds: ['INBOX'],
      to: [], cc: [], replyTo: [], text: '', attachments: [] }] };
  assert.deepEqual(wire.mailSyncDetailSchema.parse(detail), detail);
});
