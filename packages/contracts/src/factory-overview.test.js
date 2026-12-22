import assert from 'node:assert/strict';
import test from 'node:test';
import { factoryOverviewStepIds, isFactoryOverview } from './index.js';

const at = '2026-05-20T10:00:00.000Z';

function item(number, overrides = {}) {
  return {
    issue: { number, url: `https://github.com/DanAakesen/jarvis/issues/${number}`, title: `Issue ${number}` },
    taskId: null,
    worker: 'CopilotLocal',
    priority: 'high',
    area: { name: 'ios', source: 'branch' },
    milestone: null,
    phase: null,
    tone: 'working',
    headline: 'Checks running',
    action: null,
    steps: factoryOverviewStepIds.map((id) => ({ id, state: 'pending', detail: null })),
    pr: { number: 9, url: 'https://github.com/DanAakesen/jarvis/pull/9', draft: false, checks: 'pending' },
    rollout: null,
    updatedAt: at,
    evidenceAt: at,
    stale: false,
    ...overrides,
  };
}

function overview(items, overrides = {}) {
  return {
    project: { id: '1', repo: 'DanAakesen/jarvis' },
    generatedAt: at,
    reconciledAt: null,
    reason: 'request',
    stale: false,
    doneWindowHours: 48,
    counts: { needsDan: 0, working: items.length, queued: 0, done: 0, total: items.length },
    items,
    truncated: false,
    drift: [],
    ...overrides,
  };
}

test('accepts a complete overview and one without steps', () => {
  assert.equal(isFactoryOverview(overview([item(1), item(2, { steps: [], pr: null })])), true);
});

test('only an item that needs Dan may carry an action, and it must', () => {
  assert.equal(isFactoryOverview(overview([item(1, { action: 'Decide' })])), false);
  const red = item(1, { tone: 'needs_dan', headline: 'Deployment failed' });
  assert.equal(isFactoryOverview(overview([red], { counts: { needsDan: 1, working: 0, queued: 0, done: 0, total: 1 } })), false);
  assert.equal(isFactoryOverview(overview([{ ...red, action: 'Fix forward or roll back' }],
    { counts: { needsDan: 1, working: 0, queued: 0, done: 0, total: 1 } })), true);
});

test('rejects inconsistent counts, duplicate issues, extra keys and partial step lists', () => {
  assert.equal(isFactoryOverview(overview([item(1)], { counts: { needsDan: 0, working: 2, queued: 0, done: 0, total: 2 } })), false);
  assert.equal(isFactoryOverview(overview([item(1), item(1)])), false);
  assert.equal(isFactoryOverview({ ...overview([item(1)]), extra: true }), false);
  assert.equal(isFactoryOverview(overview([item(1, { steps: item(1).steps.slice(0, 3) })])), false);
});

test('test markers are optional, only true, only on items that need Dan and never more than them', () => {
  const testing = item(1, { tone: 'needs_dan', action: 'Try it', awaitingTest: true });
  const counts = { needsDan: 1, awaitingTest: 1, working: 0, queued: 0, done: 0, total: 1 };
  assert.equal(isFactoryOverview(overview([testing], { counts })), true);
  assert.equal(isFactoryOverview(overview([testing], { counts: { ...counts, awaitingTest: 0 } })), false);
  assert.equal(isFactoryOverview(overview([testing], { counts: { ...counts, awaitingTest: 2 } })), false);
  assert.equal(isFactoryOverview(overview([{ ...testing, awaitingTest: false }], { counts })), false);
  assert.equal(isFactoryOverview(overview([item(1, { awaitingTest: true })])), false);
});

test('a truncated list may hold fewer items than the counts', () => {
  const counts = { needsDan: 0, working: 5, queued: 0, done: 0, total: 5 };
  assert.equal(isFactoryOverview(overview([item(1)], { counts })), false);
  assert.equal(isFactoryOverview(overview([item(1)], { counts, truncated: true })), true);
});
