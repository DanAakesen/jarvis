import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  filterNativeResultsForBlocks,
  isNativeResult,
  isNativeResults,
  nativeResultVersion,
} from './index.js';

const viewId = '11111111-1111-4111-8111-111111111111';
const chartId = '22222222-2222-4222-8222-222222222222';
const voiceId = '33333333-3333-4333-8333-333333333333';
const forecastId = '44444444-4444-4444-8444-444444444444';
const hexA = 'a'.repeat(64);
const hexB = 'b'.repeat(64);

const blocks = [
  { id: viewId, type: 'view' },
  { id: chartId, type: 'chart' },
  { id: voiceId, type: 'voice-window' },
  { id: forecastId, type: 'forecast' },
];

describe('nativeResults contract', () => {
  it('accepts valid task, calendar, training, and cost entries', () => {
    const entries = [
      { version: nativeResultVersion, blockId: viewId, kind: 'task', taskId: hexA, taskVersion: hexB, done: false },
      {
        version: nativeResultVersion,
        blockId: voiceId,
        kind: 'calendar',
        events: [
          { eventId: 'evt-1', calendarId: 'primary', readOnly: false },
          { eventId: 'icloud_abc:item.ics', calendarId: 'icloud_abc', readOnly: true },
        ],
      },
      { version: nativeResultVersion, blockId: chartId, kind: 'training', startDate: '2026-04-01', endDate: '2026-04-14' },
    ];
    assert.equal(isNativeResults(entries, blocks), true);
    assert.equal(isNativeResult({
      version: 1, blockId: chartId, kind: 'cost', source: 'usage', period: '30d',
    }), true);
    assert.equal(isNativeResult({
      version: 1, blockId: chartId, kind: 'cost', source: 'azure', period: 'current_month',
    }), true);
  });

  it('rejects invalid kinds, periods, hex IDs, calendar identities, dates, extra keys, and forecast blocks', () => {
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'task', taskId: 'not-hex', taskVersion: hexB, done: false,
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'task', taskId: 'A'.repeat(64), taskVersion: hexB, done: false,
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'task', taskId: hexA, taskVersion: hexB, done: false, extra: 1,
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'calendar', events: [],
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'calendar', events: [
        { eventId: 'evt-1', calendarId: 'primary', readOnly: false },
        { eventId: 'evt-1', calendarId: 'primary', readOnly: false },
      ],
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'training', startDate: '2026-02-30', endDate: '2026-03-01',
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'training', startDate: '2026-04-10', endDate: '2026-04-01',
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'training', startDate: '2025-01-01', endDate: '2026-01-03',
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'cost', source: 'azure', period: 'today',
    }), false);
    assert.equal(isNativeResult({
      version: 1, blockId: viewId, kind: 'cost', source: 'azure', period: 'all',
    }), false);
    assert.equal(isNativeResults([
      { version: 1, blockId: forecastId, kind: 'cost', source: 'usage', period: '7d' },
    ], blocks), false);
    assert.equal(isNativeResults([
      { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '7d' },
      { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '30d' },
    ], blocks), false);
  });

  it('drops invalid, orphaned, forecast, and duplicate entries on read without breaking blocks', () => {
    const valid = { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '30d' };
    const filtered = filterNativeResultsForBlocks([
      { version: 1, blockId: forecastId, kind: 'cost', source: 'usage', period: '7d' },
      { version: 1, blockId: '99999999-9999-4999-8999-999999999999', kind: 'cost', source: 'usage', period: '7d' },
      { version: 1, blockId: viewId, kind: 'cost', source: 'azure', period: 'today' },
      valid,
      { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '7d' },
    ], blocks);
    assert.deepEqual(filtered, [valid]);
    assert.equal(filterNativeResultsForBlocks([], blocks), undefined);
    assert.equal(filterNativeResultsForBlocks([valid], []), undefined);
  });
});
