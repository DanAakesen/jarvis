import test from 'node:test';
import assert from 'node:assert/strict';
import * as contracts from './index.js';

const ref = { id: 'item-1', revision: 'v1' };
const item = {
  ...ref, headline: 'A new trail opens tomorrow', body: 'It connects the two walks you saved. Want to compare routes?',
  highlights: ['new trail', 'two walks'], expiresAt: '2026-04-04T20:00:00Z', feedback: null,
};
const current = { state: 'ready', generatedAt: '2026-04-04T10:00:00.000Z', items: [item] };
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
