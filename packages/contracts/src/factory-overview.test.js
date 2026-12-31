import assert from 'node:assert/strict';
import test from 'node:test';
import { factoryOverviewStepIds, isFactoryOverview, isFactoryTestVerdictReceipt, isFactoryTestVerdictRequest } from './index.js';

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

test('queue sections mark only unanswered queued work and agree with totals counted before the cut', () => {
  const ready = item(1, { tone: 'queued', queueSection: 'ready' });
  const backlog = item(2, { tone: 'queued', queueSection: 'backlog' });
  const other = item(3, { tone: 'queued' });
  const counts = { needsDan: 0, working: 0, queued: 3, done: 0, total: 3 };
  const view = (items, queueCounts, extra = {}) => isFactoryOverview(overview(items, { counts, queueCounts, ...extra }));
  assert.equal(view([ready, backlog, other], { ready: 1, backlog: 1 }), true);
  assert.equal(view([ready], { ready: 2, backlog: 1 }, { truncated: true }), true);
  for (const [items, queueCounts] of [
    [[ready, backlog, other], { ready: 2, backlog: 1 }],
    [[ready, backlog, other], { ready: 0, backlog: 1 }],
    [[ready, backlog, other], { ready: 1, backlog: 1, other: 1 }],
    [[ready, backlog, other], undefined],
    [[{ ...ready, queueSection: 'done' }, backlog, other], { ready: 0, backlog: 1 }],
    [[{ ...ready, testVerdict: 'failed' }, backlog, other], { ready: 1, backlog: 1 }],
  ]) {
    assert.equal(view(items, queueCounts), false, JSON.stringify([items.map((entry) => entry.queueSection), queueCounts]));
  }
  assert.equal(view([ready], { ready: 3, backlog: 1 }, { truncated: true }), false);
  assert.equal(isFactoryOverview(overview([item(1, { queueSection: 'ready' })],
    { queueCounts: { ready: 1, backlog: 0 } })), false);
});

const stages = { coding: 0, checks: 0, review: 0, release: 0, other: 0 };
const devices = { iphone: 0, windows: 0, watch: 0, backend: 0, other: 0 };

test('verdict detail must agree with the counts and sit on the right items', () => {
  const testing = item(1, {
    tone: 'needs_dan', action: 'Try it', awaitingTest: true, test: { revision: 'r'.repeat(32), try: 'Open it' },
  });
  const failed = item(2, { tone: 'queued', testVerdict: 'failed', testFeedback: { reasons: [], note: 'Jumps' } });
  const counts = { needsDan: 1, awaitingTest: 1, working: 0, queued: 1, done: 0, total: 2 };
  const detailed = { counts, testDevices: { ...devices, iphone: 1 }, workingStages: stages, workingFailing: stages };
  assert.equal(isFactoryOverview(overview([testing, failed], detailed)), true);
  for (const change of [
    { testDevices: { ...devices, iphone: 2 } }, { workingStages: { ...stages, coding: 1 } },
    { workingFailing: { ...stages, checks: 1 } }, { workingStages: undefined },
  ]) {
    assert.equal(isFactoryOverview(overview([testing, failed], { ...detailed, ...change })), false, JSON.stringify(change));
  }
  for (const bad of [
    { ...failed, test: { revision: 'r'.repeat(32) } }, { ...testing, testVerdict: 'failed' },
    { ...failed, testVerdict: 'approved' }, { ...failed, testFeedback: { reasons: ['other'] } },
    { ...failed, testFeedback: { reasons: [] } },
  ]) {
    assert.equal(isFactoryOverview(overview([testing, bad], detailed)), false, JSON.stringify(bad));
  }
});

test('a test counts on each of its devices only when it says which', () => {
  const testing = (number, testDeviceKeys, area = 'ios') => item(number, {
    tone: 'needs_dan', action: 'Try it', awaitingTest: true, area: { name: area, source: 'label' },
    ...(testDeviceKeys && { testDeviceKeys }),
  });
  const counts = { needsDan: 2, awaitingTest: 2, working: 0, queued: 0, done: 0, total: 2 };
  const view = (items, totals, extra = {}) =>
    overview(items, { counts, testDevices: { ...devices, ...totals }, workingStages: stages, ...extra });
  const shared = [testing(1, ['iphone', 'watch']), testing(2, ['watch'])];
  assert.equal(isFactoryOverview(view(shared, { iphone: 1, watch: 2 })), true);
  assert.equal(isFactoryOverview(view([testing(1), testing(2, undefined, 'watch')], { iphone: 1, watch: 1 })), true);
  for (const [items, totals] of [
    [[testing(1), testing(2, undefined, 'watch')], { iphone: 1, watch: 2 }],
    [[testing(1), testing(2, undefined, 'watch')], { iphone: 1, windows: 1 }],
    [shared, { iphone: 1, watch: 1 }],
    [shared, { iphone: 1, watch: 2, windows: 1 }],
    [[testing(1, ['iphone', 'watch']), testing(2)], { iphone: 1, watch: 2 }],
    [[testing(1, ['watch', 'watch']), testing(2, ['watch'])], { watch: 2 }],
    [[testing(1, []), testing(2, ['watch'])], { watch: 2 }],
    [[testing(1, ['tablet']), testing(2, ['watch'])], { watch: 2 }],
  ]) {
    assert.equal(isFactoryOverview(view(items, totals)), false, JSON.stringify(totals));
  }
  // Keys belong to tests, and only come with the totals.
  const keyedWork = [item(1, { testDeviceKeys: ['iphone'] })];
  assert.equal(isFactoryOverview(overview(keyedWork, { testDevices: devices })), false);
  assert.equal(isFactoryOverview(overview(shared, { counts })), false);
  const cut = { counts: { ...counts, needsDan: 3, awaitingTest: 3, total: 3 }, truncated: true };
  assert.equal(isFactoryOverview(view(shared, { iphone: 2, watch: 3 }, cut)), true);
  assert.equal(isFactoryOverview(view(shared, { iphone: 4, watch: 3 }, cut)), false);
});

test('a cut list never claims more for a device than its listed and unlisted tests allow', () => {
  const testing = (number, area, testDeviceKeys) => item(number, {
    tone: 'needs_dan', action: 'Try it', awaitingTest: true, area: { name: area, source: 'label' },
    ...(testDeviceKeys && { testDeviceKeys }),
  });
  // Four tests, three listed and on iPhone and Watch only.
  const counts = { needsDan: 4, awaitingTest: 4, working: 0, queued: 0, done: 0, total: 4 };
  const cut = (items, totals) => isFactoryOverview(overview(items, {
    counts, truncated: true, testDevices: { ...devices, ...totals }, workingStages: stages,
  }));
  const legacy = [testing(1, 'iphone'), testing(2, 'watchos'), testing(3, 'ios')];
  assert.equal(cut(legacy, { iphone: 2, watch: 1, windows: 1 }), true);
  assert.equal(cut(legacy, { windows: 4 }), false);
  assert.equal(cut(legacy, { iphone: 1, watch: 1, windows: 1, backend: 1 }), false);
  const keyed = [testing(1, 'iphone', ['iphone', 'watch']), testing(2, 'watch', ['watch']), testing(3, 'ios', ['iphone'])];
  assert.equal(cut(keyed, { iphone: 2, watch: 2, windows: 1 }), true);
  assert.equal(cut(keyed, { iphone: 3, watch: 3 }), true);
  assert.equal(cut(keyed, { iphone: 2, watch: 2, windows: 4 }), false);
  assert.equal(cut(keyed, { iphone: 2, watch: 2, windows: 2 }), false);
  assert.equal(cut(keyed, { iphone: 2, watch: 2 }), false);
});

test('a cut list never counts more than the rows it left out can hold', () => {
  // 151 issues, 150 listed: one decision and 149 tests.
  const rows = (testDeviceKeys) => [
    item(1, { tone: 'needs_dan', action: 'Decide' }),
    ...Array.from({ length: 149 }, (_, index) => item(index + 2, {
      tone: 'needs_dan', action: 'Try it', awaitingTest: true, ...(testDeviceKeys && { testDeviceKeys }),
    })),
  ];
  for (const keys of [undefined, ['iphone']]) {
    const cut = (needsDan, awaitingTest, working = 0) => isFactoryOverview(overview(rows(keys), {
      counts: { needsDan, awaitingTest, working, queued: 0, done: 0, total: needsDan + working }, truncated: true,
      testDevices: { ...devices, iphone: awaitingTest }, workingStages: { ...stages, coding: working },
    }));
    assert.equal(cut(151, 150), true);
    assert.equal(cut(151, 151), false, 'two tests cannot hide in one omitted row');
    assert.equal(cut(150, 150, 1), false, 'the listed decision is not counted');
  }
  const counts = { needsDan: 0, working: 1, queued: 2, done: 0, total: 3 };
  assert.equal(isFactoryOverview(overview([item(1), item(2)], { counts, truncated: true })), false);
});

test('a verdict names one tested revision; a failed one says why and an approved one says nothing more', () => {
  const body = {
    project: '1', revision: 'r'.repeat(32), requestId: '0f8e7d6c-5b4a-4938-a271-605f4e3d2c1b', verdict: 'failed', reasons: ['crashes'],
  };
  assert.equal(isFactoryTestVerdictRequest(body), true);
  assert.equal(isFactoryTestVerdictRequest({ ...body, reasons: [], note: 'Stops' }), true);
  assert.equal(isFactoryTestVerdictRequest({ ...body, note: 'x'.repeat(2000) }), true);
  assert.equal(isFactoryTestVerdictRequest({ ...body, verdict: 'approved', reasons: [] }), true);
  for (const change of [
    { reasons: [] }, { reasons: [], note: ' ' }, { note: 'x'.repeat(2001) }, { verdict: 'approved' },
    { verdict: 'approved', reasons: [], note: '' }, { revision: 'short' }, { project: 1 }, { build: '412' },
  ]) {
    assert.equal(isFactoryTestVerdictRequest({ ...body, ...change }), false, JSON.stringify(change).slice(0, 60));
  }
  const receipt = { requestId: body.requestId, verdict: 'failed', issue: 7, project: '1' };
  assert.equal(isFactoryTestVerdictReceipt(receipt), true);
  assert.equal(isFactoryTestVerdictReceipt({ ...receipt, note: 'x' }), false);
});
