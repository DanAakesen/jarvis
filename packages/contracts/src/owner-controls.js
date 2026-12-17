function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const revisionPattern = /^[a-f0-9]{64}$/u;
const localTimePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

export const piBudgetBounds = Object.freeze({
  minimumDkk: 10,
  maximumDkk: 1000,
  currency: 'DKK',
});

export function isPiBudgetUpdate(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (!Object.hasOwn(value, 'monthlyCapDkk')) return false;
  if (keys.some((key) => key !== 'monthlyCapDkk' && key !== 'expectedRevision')) return false;
  if (value.monthlyCapDkk !== null) {
    if (typeof value.monthlyCapDkk !== 'number' || !Number.isFinite(value.monthlyCapDkk)) return false;
    if (value.monthlyCapDkk < piBudgetBounds.minimumDkk || value.monthlyCapDkk > piBudgetBounds.maximumDkk) return false;
    if (Math.round(value.monthlyCapDkk * 100) !== value.monthlyCapDkk * 100) return false;
  }
  if (Object.hasOwn(value, 'expectedRevision') && (typeof value.expectedRevision !== 'string' || !revisionPattern.test(value.expectedRevision))) {
    return false;
  }
  return true;
}

export const proactiveScheduleDefaults = Object.freeze({
  timeZone: 'Europe/Copenhagen',
  briefingTimes: Object.freeze({
    morning: '07:00',
    evening: '18:00',
  }),
  digestTimes: Object.freeze(['10:00', '14:00', '20:00']),
});

export function isLocalTimeHhMm(value) {
  return typeof value === 'string' && localTimePattern.test(value);
}

function hhMmToMinutes(value) {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export function isProactiveBriefingTimes(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, 'morning') || !Object.hasOwn(value, 'evening')) return false;
  if (!isLocalTimeHhMm(value.morning) || !isLocalTimeHhMm(value.evening)) return false;
  return hhMmToMinutes(value.morning) < hhMmToMinutes(value.evening);
}

export function isProactiveDigestTimes(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 6) return false;
  if (!value.every(isLocalTimeHhMm)) return false;
  for (let index = 1; index < value.length; index += 1) {
    if (hhMmToMinutes(value[index]) <= hhMmToMinutes(value[index - 1])) return false;
  }
  return true;
}

export const xDailyPostCapBounds = Object.freeze({
  minimum: 0,
  maximum: 1000,
  resetPeriod: 'utc_day',
});

export const proactiveDailyLimitBounds = Object.freeze({
  resetTimeZone: 'Europe/Copenhagen',
  dailyOutreachLimit: Object.freeze({
    minimum: 0,
    maximum: 24,
    defaultValue: 8,
  }),
  dailyXWatchChecksLimit: Object.freeze({
    minimum: 0,
    maximum: 24,
    defaultValue: 6,
  }),
});

export const urgentSpacingBypassReasons = Object.freeze([
  'imminent_owner_event',
  'critical_time_sensitive_development',
]);

export const jarvisQuietReasons = Object.freeze([
  'intentional_silence',
  'no_new_evidence',
  'delayed',
  'filtered',
  'budget',
  'paused',
  'missing_source',
  'stale_source',
  'failed_source',
  'failed_delivery',
  'unknown',
]);

export function isJarvisQuietReason(value) {
  return typeof value === 'string' && jarvisQuietReasons.includes(value);
}

export const reminderCancelScopes = Object.freeze(['single', 'series']);

export function isReminderCancelRequest(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !['expectedRevision', 'scope', 'confirmSeries'].includes(key))) return false;
  if (typeof value.expectedRevision !== 'string' || !revisionPattern.test(value.expectedRevision)) return false;
  if (Object.hasOwn(value, 'scope') && (typeof value.scope !== 'string' || !reminderCancelScopes.includes(value.scope))) {
    return false;
  }
  if (Object.hasOwn(value, 'confirmSeries') && typeof value.confirmSeries !== 'boolean') {
    return false;
  }
  return true;
}

export const factoryProjectDefaultsOptions = Object.freeze({
  defaultAgents: Object.freeze([
    Object.freeze({ value: 'codex', label: 'Codex', costImplication: 'Uses configured Codex runner execution allowance.' }),
    Object.freeze({ value: 'copilot', label: 'Copilot', costImplication: 'Uses configured GitHub Copilot coding runner execution.' }),
  ]),
  policies: Object.freeze([
    Object.freeze({ value: 'deliver_pr', label: 'Deliver PR', costImplication: 'Runs through PR delivery without extra deployment compute.' }),
    Object.freeze({ value: 'complete_without_deployment', label: 'Complete without deployment', costImplication: 'Stops after completion checks without deployment steps.' }),
  ]),
  sandboxSizes: Object.freeze([
    Object.freeze({ value: '1x2', label: '1 vCPU / 2 GiB', costImplication: 'Standard runner compute cost (baseline).' }),
    Object.freeze({ value: '2x4', label: '2 vCPU / 4 GiB', costImplication: 'Higher runner compute cost (~2x standard container resources) for heavier builds.' }),
  ]),
  maxParallelTasks: Object.freeze({
    minimum: 1,
    maximum: 20,
    recommendedMaximum: 4,
    costImplication: 'Higher parallelism runs multiple sandboxes concurrently and increases simultaneous runner and model spend.',
  }),
  mergeRules: Object.freeze({
    maxLength: 4000,
    nullable: true,
    costImplication: 'Policy text only; does not launch tasks or incur compute cost when saved.',
  }),
});
