import test from 'node:test';
import assert from 'node:assert/strict';
import * as contracts from './index.js';

const ref = { id: 'item-1', revision: 'v1' };
const item = {
  ...ref, headline: 'A new trail opens tomorrow', body: 'It connects the two walks you saved. Want to compare routes?',
  highlights: ['new trail', 'two walks'], expiresAt: '2026-04-04T20:00:00Z', feedback: null,
};
const current = { state: 'ready', generatedAt: '2026-04-04T10:00:00.000Z', items: [item] };
test('Home briefing status and settings wire examples', () => {
  const status = {
    assessment: 'never', run: 'idle', generatedAt: null, retryAfterSeconds: null,
    revision: '00000000-0000-0000-0000-000000000000', monthlyCeilingDkk: null, spentDkk: 0, reservedDkk: 0,
  };
  contracts.homeBriefingStatusSchema.parse(status);
  contracts.homeBriefingStatusSchema.parse({ ...status, assessment: 'dismissed', run: 'budget', monthlyCeilingDkk: 0,
    generatedAt: '2026-04-04T10:00:00.000Z', retryAfterSeconds: 900, spentDkk: null, reservedDkk: null });
  contracts.homeBriefingSettingsPatchSchema.parse({ expectedRevision: 'v1', monthlyCeilingDkk: null });
  contracts.homeBriefingSettingsPatchSchema.parse({ expectedRevision: 'v1', monthlyCeilingDkk: 0 });
  contracts.homeBriefingSettingsConflictSchema.parse({ error: 'stale_settings', current: status });
  for (const change of [{ assessment: 'disabled' }, { run: 'disabled' }, { retryAfterSeconds: -1 }, { extra: 1 }]) {
    assert.equal(contracts.homeBriefingStatusSchema.safeParse({ ...status, ...change }).success, false);
  }
  for (const patch of [{ monthlyCeilingDkk: 5 }, { expectedRevision: 'v1' }, { expectedRevision: 'v1', monthlyCeilingDkk: -1 },
    { expectedRevision: 'v1', monthlyCeilingDkk: 1000.5 }, { expectedRevision: 'v1', monthlyCeilingDkk: 0.00001 },
    { expectedRevision: 'v1', monthlyCeilingDkk: 5, extra: true }]) {
    assert.equal(contracts.homeBriefingSettingsPatchSchema.safeParse(patch).success, false);
  }
});
test('Home briefing v1 shared wire examples', () => {
  contracts.homeBriefingSchema.parse(current);
  contracts.homeBriefingSchema.parse({ state: 'empty', generatedAt: null, items: [] });
  contracts.homeBriefingRefSchema.parse(ref);
  contracts.homeBriefingFeedbackSchema.parse({ expectedRevision: 'v1', action: 'dismiss' });
  contracts.homeBriefingConflictSchema.parse({ error: 'stale_briefing', current });
  contracts.homeBriefingRefreshSchema.parse({ outcome: 'queued', retryAfterSeconds: null, current });
  contracts.homeBriefingVoiceStatusSchema.parse({ type: 'jarvis.voice.home_briefing', status: 'bound' });
  for (const change of [{ highlights: ['New trail'] }, { highlights: ['trail', 'trail'] },
    { highlights: [] }, { evidence: [] }, { body: ' ' }, { expiresAt: '2026-04-04T20:00:00+02:00' }]) {
    assert.equal(contracts.homeBriefingItemSchema.safeParse({ ...item, ...change }).success, false);
  }
  assert.equal(contracts.homeBriefingRefSchema.safeParse(item).success, false);
  assert.equal(contracts.homeBriefingSchema.safeParse({ ...current, items: [item, item] }).success, false);
});

test('only the negotiated Home read carries seen, and an older answer without it stays valid', () => {
  const read = { ...current, items: [{ ...item, seen: true }] };
  contracts.homeBriefingWithSeenSchema.parse(read);
  contracts.homeBriefingWithSeenSchema.parse(current);
  assert.equal(contracts.homeBriefingSchema.safeParse(read).success, false);
  assert.equal(contracts.homeBriefingConflictSchema.safeParse({ error: 'stale_briefing', current: read }).success, false);
  assert.equal(contracts.homeBriefingWithSeenSchema.safeParse({ ...current, items: [{ ...item, seen: 'true' }] }).success, false);
});
