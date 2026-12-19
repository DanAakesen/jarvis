import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  chatBlockViewRenderers,
  filterNativeResultsForBlocks,
  isGeneratedView,
  isWorkspaceCommand,
  isWorkspaceModelCommand,
  workspaceCommandSchema,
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

  it('drops invalid, orphaned, forecast, and competing links while retaining unrelated valid links', () => {
    const keptUnrelated = { version: 1, blockId: chartId, kind: 'cost', source: 'usage', period: '30d' };
    const filtered = filterNativeResultsForBlocks([
      { version: 1, blockId: forecastId, kind: 'cost', source: 'usage', period: '7d' },
      { version: 1, blockId: '99999999-9999-4999-8999-999999999999', kind: 'cost', source: 'usage', period: '7d' },
      { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '30d' },
      { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '7d' },
      keptUnrelated,
    ], blocks);
    assert.deepEqual(filtered, [keptUnrelated]);
    assert.equal(filterNativeResultsForBlocks([], blocks), undefined);
    assert.equal(filterNativeResultsForBlocks([keptUnrelated], []), undefined);
  });

  it('rejects duplicate block UUIDs, HTML/image artifact blocks, competing links with invalid peers, and oversized arrays', () => {
    const htmlId = '55555555-5555-4555-8555-555555555555';
    const imageViewId = '66666666-6666-4666-8666-666666666666';
    const imageArtifactBlockId = '77777777-7777-4777-8777-777777777777';
    const uniqueBlocks = [
      { id: viewId, type: 'view', data: { view: { renderer: 'list' } } },
      { id: viewId, type: 'view', data: { view: { renderer: 'detail' } } },
      { id: chartId, type: 'chart' },
      { id: htmlId, type: 'view', artifactVersion: 1, data: { view: { renderer: 'html-app' } } },
      { id: imageViewId, type: 'voice-window', data: { view: { renderer: 'image' } } },
      { id: imageArtifactBlockId, type: 'view', data: { imageArtifactId: '88888888-8888-4888-8888-888888888888' } },
    ];
    const validChart = { version: 1, blockId: chartId, kind: 'cost', source: 'usage', period: '7d' };

    assert.equal(isNativeResults([
      { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '7d' },
    ], uniqueBlocks), false);
    assert.equal(isNativeResults([
      { version: 1, blockId: htmlId, kind: 'cost', source: 'usage', period: '7d' },
    ], uniqueBlocks), false);
    assert.equal(isNativeResults([
      { version: 1, blockId: imageViewId, kind: 'cost', source: 'usage', period: '7d' },
    ], uniqueBlocks), false);
    assert.equal(isNativeResults([
      { version: 1, blockId: imageArtifactBlockId, kind: 'cost', source: 'usage', period: '7d' },
    ], uniqueBlocks), false);

    assert.deepEqual(filterNativeResultsForBlocks([
      { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '7d' },
      { version: 1, blockId: htmlId, kind: 'cost', source: 'usage', period: '7d' },
      { version: 1, blockId: imageViewId, kind: 'cost', source: 'usage', period: '7d' },
      { version: 1, blockId: imageArtifactBlockId, kind: 'cost', source: 'usage', period: '7d' },
      validChart,
    ], uniqueBlocks), [validChart]);

    assert.deepEqual(filterNativeResultsForBlocks([
      { version: 1, blockId: viewId, kind: 'cost', source: 'azure', period: 'today' },
      { version: 1, blockId: viewId, kind: 'cost', source: 'usage', period: '30d' },
      validChart,
    ], blocks), [validChart]);

    const nineIds = Array.from({ length: 9 }, (_, i) => `00000000-0000-4000-8000-00000000000${i + 1}`);
    const nineBlocks = nineIds.map((id) => ({ id, type: 'view', data: { view: { renderer: 'detail' } } }));
    const nineEntries = nineIds.map((blockId) => ({
      version: 1, blockId, kind: 'cost', source: 'usage', period: '7d',
    }));
    assert.equal(isNativeResults(nineEntries, nineBlocks), false);
    assert.equal(filterNativeResultsForBlocks(nineEntries, nineBlocks), undefined);
  });
});

describe('calendar-schedule nativeResults', () => {
  const schedule = {
    version: 1,
    blockId: viewId,
    kind: 'calendar-schedule',
    timeZone: 'Europe/Copenhagen',
    range: { start: '2026-12-20T23:00:00.000Z', end: '2026-12-27T23:00:00.000Z' },
    complete: true,
    events: [
      {
        eventId: 'evt-1', calendarId: 'primary', readOnly: false, title: 'Standup', allDay: false,
        start: '2026-12-21T08:00:00.000Z', end: '2026-12-21T08:30:00.000Z', location: 'Room 4',
      },
      {
        eventId: 'evt-2', calendarId: 'family', readOnly: true, title: 'Christmas', allDay: true,
        start: '2026-12-24', end: '2026-12-26',
      },
    ],
  };

  it('accepts timed and exclusive-end all-day events and rejects malformed ones', () => {
    assert.equal(isNativeResult(schedule), true);
    const withEvent = (patch) => ({ ...schedule, events: [{ ...schedule.events[1], ...patch }] });
    assert.equal(isNativeResult(withEvent({ end: '2026-12-24' })), false);
    assert.equal(isNativeResult(withEvent({ start: '2026-12-24T00:00:00.000Z' })), false);
    assert.equal(isNativeResult(withEvent({ description: 'private' })), false);
    assert.equal(isNativeResult({ ...schedule, timeZone: 'Not/AZone' }), false);
    assert.equal(isNativeResult({ ...schedule, events: [] }), false);
    assert.equal(isNativeResult({ ...schedule, events: [schedule.events[0], schedule.events[0]] }), false);
    assert.equal(isNativeResult({ ...schedule, range: { start: schedule.range.end, end: schedule.range.start } }), false);
    assert.equal(isNativeResult({ ...schedule, complete: 'yes' }), false);
  });

  it('is also the data of a server-only live window that names itself and that a model can never author', () => {
    const data = {
      viewId: 'google-turn', timeZone: schedule.timeZone, range: schedule.range, complete: schedule.complete, events: schedule.events,
    };
    const view = {
      version: 1, title: 'Next week', renderer: 'calendar-schedule',
      source: { id: 'now', status: 'complete', updatedAt: '2026-12-14T18:42:00.000Z' }, data,
    };
    const create = { commandId: '55555555-5555-4555-8555-555555555555', operation: 'create', viewId: 'google-turn', target: 'desktop', view };
    assert.equal(isGeneratedView(view), true);
    assert.equal(isWorkspaceCommand(create), true);
    assert.equal(isWorkspaceCommand({ ...create, operation: 'update' }), true);
    // The data's viewId must be the command's viewId.
    assert.equal(isWorkspaceCommand({ ...create, viewId: 'google-other' }), false);
    assert.equal(isGeneratedView({ ...view, data: { ...data, viewId: undefined } }), false);
    assert.equal(isGeneratedView({ ...view, data: { ...data, viewId: '1bad' } }), false);
    assert.equal(isWorkspaceModelCommand(create), false);
    assert.equal(isGeneratedView({ ...view, data: { ...data, extra: 1 } }), false);
    assert.equal(isGeneratedView({ ...view, data: { ...data, events: [] } }), false);
    assert.equal(isGeneratedView({ ...view, data: { ...data, range: { start: 'x', end: 'y' } } }), false);
    assert.equal(chatBlockViewRenderers.includes('calendar-schedule'), false);
    assert.equal(JSON.stringify(workspaceCommandSchema).includes('calendar-schedule'), false);
  });

  it('links an archived Voice window to its live window by viewId, and an inline Chat schedule never has one', () => {
    const linked = { ...schedule, blockId: voiceId, viewId: 'google-turn' };
    assert.equal(isNativeResult(linked), true);
    assert.equal(isNativeResult({ ...linked, viewId: '1bad' }), false);
    assert.equal(isNativeResults([linked], blocks), true);
    // Voice window without the link, or an inline view with one, is refused.
    assert.equal(isNativeResults([{ ...schedule, blockId: voiceId }], blocks), false);
    assert.equal(isNativeResults([{ ...schedule, viewId: 'google-turn' }], blocks), false);
    assert.equal(isNativeResults([schedule], blocks), true);
    assert.deepEqual(filterNativeResultsForBlocks([{ ...schedule, blockId: voiceId }, linked], blocks), undefined);
    assert.deepEqual(filterNativeResultsForBlocks([schedule], blocks), [schedule]);
  });

  it('is dropped per entry by a client that only knows the older kinds', () => {
    const task = { version: 1, blockId: chartId, kind: 'task', taskId: hexA, taskVersion: hexB, done: false };
    const older = { ...schedule, kind: 'calendar-schedule-future' };
    assert.deepEqual(filterNativeResultsForBlocks([older, task], blocks), [task]);
  });
});