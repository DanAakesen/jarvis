import assert from 'node:assert/strict';
import test from 'node:test';
import {
  factoryProjectDefaultsOptions,
  isJarvisQuietReason,
  isLocalTimeHhMm,
  isPiBudgetUpdate,
  isProactiveBriefingTimes,
  isProactiveDigestTimes,
  isReminderCancelRequest,
  jarvisQuietReasons,
  piBudgetBounds,
  proactiveDailyLimitBounds,
  proactiveScheduleDefaults,
  urgentSpacingBypassReasons,
} from './index.js';

const validRevision = 'a'.repeat(64);

test('PI budget update validator enforces bounds, null reset and strict keys without touching PI model settings', () => {
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: piBudgetBounds.minimumDkk }), false);
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: piBudgetBounds.minimumDkk, expectedRevision: validRevision }), true);
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: piBudgetBounds.maximumDkk, expectedRevision: validRevision }), true);
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: null, expectedRevision: validRevision }), true);
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: 9.99, expectedRevision: validRevision }), false);
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: 1000.01, expectedRevision: validRevision }), false);
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: 50.123, expectedRevision: validRevision }), false);
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: '100', expectedRevision: validRevision }), false);
  assert.equal(isPiBudgetUpdate({ monthlyCapDkk: 100, model: 'gpt-6', expectedRevision: validRevision }), false);
});

test('proactive schedule validators enforce HH:MM ordering and defaults', () => {
  assert.equal(isLocalTimeHhMm(proactiveScheduleDefaults.briefingTimes.morning), true);
  assert.equal(isProactiveBriefingTimes(proactiveScheduleDefaults.briefingTimes), true);
  assert.equal(isProactiveBriefingTimes({ morning: '18:00', evening: '07:00' }), false);
  assert.equal(isProactiveBriefingTimes({ morning: '07:00', evening: '07:00' }), false);
  assert.equal(isProactiveBriefingTimes({ morning: '24:00', evening: '18:00' }), false);
  assert.equal(isProactiveDigestTimes(proactiveScheduleDefaults.digestTimes), true);
  assert.equal(isProactiveDigestTimes(['14:00', '10:00']), false);
  assert.equal(isProactiveDigestTimes(['10:00', '10:00']), false);
  assert.equal(isProactiveDigestTimes([]), false);
});

test('quiet reasons, reminder cancel request and factory project defaults metadata are valid', () => {
  for (const reason of jarvisQuietReasons) assert.equal(isJarvisQuietReason(reason), true);
  assert.equal(isJarvisQuietReason('scheduled'), false);
  assert.equal(isReminderCancelRequest({ expectedRevision: validRevision }), true);
  assert.equal(isReminderCancelRequest({ expectedRevision: validRevision, scope: 'series', confirmSeries: true }), true);
  assert.equal(isReminderCancelRequest({ scope: 'single' }), false);
  assert.equal(isReminderCancelRequest({ expectedRevision: validRevision, scope: 'all' }), false);
  assert.ok(factoryProjectDefaultsOptions.sandboxSizes.some((item) => item.value === '2x4' && /cost/i.test(item.costImplication)));
  assert.deepEqual(proactiveDailyLimitBounds, {
    resetTimeZone: 'Europe/Copenhagen',
    dailyOutreachLimit: { minimum: 0, maximum: 24, defaultValue: 8 },
    dailyXWatchChecksLimit: { minimum: 0, maximum: 24, defaultValue: 6 },
  });
  assert.deepEqual(urgentSpacingBypassReasons, [
    'imminent_owner_event',
    'critical_time_sensitive_development',
  ]);
});
