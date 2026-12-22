// Server-derived native interactive result descriptors attached alongside existing message blocks (#2588).
// Never authored by the model and never echoed back to the model.

export const nativeResultVersion = 1;
export const nativeResultKinds = Object.freeze(['task', 'calendar', 'calendar-schedule', 'training', 'cost']);
export const nativeResultEligibleBlockTypes = Object.freeze(['view', 'chart', 'voice-window']);
export const nativeResultCostSources = Object.freeze(['usage', 'azure']);
export const nativeResultCostUsagePeriods = Object.freeze([
  'today', '7d', '30d', '90d', 'all', 'current_month', 'last_month',
]);
export const nativeResultCostAzurePeriods = Object.freeze([
  '7d', '30d', '90d', 'current_month', 'last_month',
]);
export const nativeResultLimits = Object.freeze({
  resultsPerMessage: 8,
  calendarEventsPerResult: 50,
  maxTrainingDays: 366,
  maxEventIdLength: 1024,
  maxCalendarIdLength: 512,
  maxScheduleTitleLength: 200,
  maxScheduleLocationLength: 200,
  maxScheduleTimeZoneLength: 64,
});

const workspaceViewIdPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const hex64Pattern = /^[0-9a-f]{64}$/u;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));

function nonEmptyId(value, maxLength) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength || value !== value.trim()) {
    return false;
  }
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

function parseIsoDateUtcMs(value) {
  if (typeof value !== 'string' || !datePattern.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === value ? ms : null;
}

export function isNativeResultCalendarEvent(value) {
  return isObject(value) &&
    onlyKeys(value, ['eventId', 'calendarId', 'readOnly']) &&
    nonEmptyId(value.eventId, nativeResultLimits.maxEventIdLength) &&
    nonEmptyId(value.calendarId, nativeResultLimits.maxCalendarIdLength) &&
    typeof value.readOnly === 'boolean';
}

function parseUtcInstantMs(value) {
  if (typeof value !== 'string' || !instantPattern.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : null;
}

function isIanaTimeZone(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > nativeResultLimits.maxScheduleTimeZoneLength) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isBoundedText(value, maxLength) {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLength && value === value.trim() &&
    !/[\p{Cc}\p{Cs}]/u.test(value);
}

/** Timed events carry UTC instants; all-day events carry date-only strings with an exclusive end. */
export function isNativeResultScheduleEvent(value) {
  if (!isObject(value) ||
      !onlyKeys(value, ['eventId', 'calendarId', 'readOnly', 'title', 'allDay', 'start', 'end', 'location']) ||
      !isNativeResultCalendarEvent({ eventId: value.eventId, calendarId: value.calendarId, readOnly: value.readOnly }) ||
      !isBoundedText(value.title, nativeResultLimits.maxScheduleTitleLength) ||
      typeof value.allDay !== 'boolean') {
    return false;
  }
  if (value.location !== undefined && !isBoundedText(value.location, nativeResultLimits.maxScheduleLocationLength)) {
    return false;
  }
  if (value.allDay) {
    const start = parseIsoDateUtcMs(value.start);
    const end = parseIsoDateUtcMs(value.end);
    return start !== null && end !== null && end > start;
  }
  const start = parseUtcInstantMs(value.start);
  const end = parseUtcInstantMs(value.end);
  return start !== null && end !== null && end >= start;
}

/** The schedule fields without their envelope, shared by the archived nativeResults entry and the live Voice window. */
export function isNativeResultScheduleData(value) {
  if (!isObject(value) ||
      (value.viewId !== undefined && (typeof value.viewId !== 'string' || !workspaceViewIdPattern.test(value.viewId))) ||
      !isIanaTimeZone(value.timeZone) ||
      typeof value.complete !== 'boolean' ||
      !isObject(value.range) || !onlyKeys(value.range, ['start', 'end']) ||
      !Array.isArray(value.events) ||
      value.events.length < 1 ||
      value.events.length > nativeResultLimits.calendarEventsPerResult) {
    return false;
  }
  const rangeStart = parseUtcInstantMs(value.range.start);
  const rangeEnd = parseUtcInstantMs(value.range.end);
  if (rangeStart === null || rangeEnd === null || rangeEnd <= rangeStart) return false;
  const seen = new Set();
  for (const item of value.events) {
    if (!isNativeResultScheduleEvent(item)) return false;
    const key = `${item.calendarId}\0${item.eventId}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

export function isNativeResult(value) {
  if (!isObject(value) || value.version !== nativeResultVersion ||
      typeof value.blockId !== 'string' || !uuidV4Pattern.test(value.blockId)) {
    return false;
  }
  switch (value.kind) {
    case 'task':
      return onlyKeys(value, ['version', 'blockId', 'kind', 'taskId', 'taskVersion', 'done']) &&
        typeof value.taskId === 'string' && hex64Pattern.test(value.taskId) &&
        typeof value.taskVersion === 'string' && hex64Pattern.test(value.taskVersion) &&
        typeof value.done === 'boolean';
    case 'calendar': {
      if (!onlyKeys(value, ['version', 'blockId', 'kind', 'events']) ||
          !Array.isArray(value.events) ||
          value.events.length < 1 ||
          value.events.length > nativeResultLimits.calendarEventsPerResult) {
        return false;
      }
      const seen = new Set();
      for (const item of value.events) {
        if (!isNativeResultCalendarEvent(item)) return false;
        const key = `${item.calendarId}\0${item.eventId}`;
        if (seen.has(key)) return false;
        seen.add(key);
      }
      return true;
    }
    case 'calendar-schedule':
      return onlyKeys(value, ['version', 'blockId', 'kind', 'viewId', 'timeZone', 'range', 'complete', 'events']) &&
        isNativeResultScheduleData(value);
    case 'training': {
      if (!onlyKeys(value, ['version', 'blockId', 'kind', 'startDate', 'endDate'])) return false;
      const startMs = parseIsoDateUtcMs(value.startDate);
      const endMs = parseIsoDateUtcMs(value.endDate);
      if (startMs === null || endMs === null || endMs < startMs) return false;
      return endMs - startMs <= nativeResultLimits.maxTrainingDays * 86_400_000;
    }
    case 'cost':
      if (!onlyKeys(value, ['version', 'blockId', 'kind', 'source', 'period'])) return false;
      if (value.source === 'usage') return nativeResultCostUsagePeriods.includes(value.period);
      if (value.source === 'azure') return nativeResultCostAzurePeriods.includes(value.period);
      return false;
    default:
      return false;
  }
}

function isEligibleBlock(block) {
  if (!isObject(block) || typeof block.id !== 'string' || !uuidV4Pattern.test(block.id)) {
    return false;
  }
  if (!nativeResultEligibleBlockTypes.includes(block.type)) return false;
  if (block.type === 'view' || block.type === 'voice-window') {
    if (block.artifactVersion !== undefined) return false;
    if (block.data !== undefined) {
      if (!isObject(block.data)) return false;
      if (block.data.imageArtifactId !== undefined) return false;
      if (!isObject(block.data.view)) return false;
      if (block.data.view.renderer === 'html-app' || block.data.view.renderer === 'image') return false;
    }
  }
  return true;
}

/** The schedule of an archived Voice window names its live window (viewId); an inline Chat schedule never does. */
function linksMatchBlockType(item, blockType) {
  if (item.kind !== 'calendar-schedule') return true;
  return (blockType === 'voice-window') === (item.viewId !== undefined);
}

function eligibleBlockIds(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return new Map();
  const counts = new Map();
  const eligible = new Map();
  for (const block of blocks) {
    if (!isObject(block) || typeof block.id !== 'string' || !uuidV4Pattern.test(block.id)) continue;
    counts.set(block.id, (counts.get(block.id) ?? 0) + 1);
    if (isEligibleBlock(block)) eligible.set(block.id, block.type);
  }
  for (const [id, count] of counts) {
    if (count !== 1) eligible.delete(id);
  }
  return eligible;
}

/**
 * Strict validation for persisted/outgoing `nativeResults`. When `blocks` is supplied, every entry's
 * `blockId` must match one unique eligible non-artifact (`view`, `chart`, or `voice-window`) block.
 */
export function isNativeResults(value, blocks) {
  if (!Array.isArray(value) || value.length < 1 || value.length > nativeResultLimits.resultsPerMessage) {
    return false;
  }
  const allowedIds = blocks === undefined ? null : eligibleBlockIds(blocks);
  const seen = new Set();
  for (const item of value) {
    if (!isNativeResult(item)) return false;
    if (seen.has(item.blockId)) return false;
    if (allowedIds !== null && (!allowedIds.has(item.blockId) || !linksMatchBlockType(item, allowedIds.get(item.blockId)))) return false;
    seen.add(item.blockId);
  }
  return true;
}

/**
 * Read-side filter that keeps only valid `nativeResults` referencing one unique eligible non-artifact
 * same-message block. Oversized arrays are rejected rather than truncated; competing links targeting
 * the same `blockId` are all discarded while unrelated valid links are retained.
 */
export function filterNativeResultsForBlocks(value, blocks) {
  if (!Array.isArray(value) || value.length === 0 || value.length > nativeResultLimits.resultsPerMessage) {
    return undefined;
  }
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined;
  const allowedIds = eligibleBlockIds(blocks);
  if (allowedIds.size === 0) return undefined;
  const blockIdCounts = new Map();
  for (const item of value) {
    if (isObject(item) && typeof item.blockId === 'string' && uuidV4Pattern.test(item.blockId)) {
      blockIdCounts.set(item.blockId, (blockIdCounts.get(item.blockId) ?? 0) + 1);
    }
  }
  const kept = [];
  for (const item of value) {
    if (!isNativeResult(item)) continue;
    if (!allowedIds.has(item.blockId) || !linksMatchBlockType(item, allowedIds.get(item.blockId))) continue;
    if (blockIdCounts.get(item.blockId) !== 1) continue;
    kept.push(item);
  }
  return kept.length > 0 ? kept : undefined;
}

const blockIdSchema = Object.freeze({
  type: 'string',
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
});
const workspaceViewIdSchema = Object.freeze({ type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$' });
const hex64Schema = Object.freeze({ type: 'string', pattern: '^[0-9a-f]{64}$' });
const isoDateSchema = Object.freeze({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const instantSchema = Object.freeze({
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$',
});

export const nativeResultSchema = Object.freeze({
  type: 'object',
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['version', 'blockId', 'kind', 'taskId', 'taskVersion', 'done'],
      properties: {
        version: { type: 'integer', const: nativeResultVersion },
        blockId: blockIdSchema,
        kind: { type: 'string', const: 'task' },
        taskId: hex64Schema,
        taskVersion: hex64Schema,
        done: { type: 'boolean' },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['version', 'blockId', 'kind', 'events'],
      properties: {
        version: { type: 'integer', const: nativeResultVersion },
        blockId: blockIdSchema,
        kind: { type: 'string', const: 'calendar' },
        events: {
          type: 'array',
          minItems: 1,
          maxItems: nativeResultLimits.calendarEventsPerResult,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['eventId', 'calendarId', 'readOnly'],
            properties: {
              eventId: { type: 'string', minLength: 1, maxLength: nativeResultLimits.maxEventIdLength },
              calendarId: { type: 'string', minLength: 1, maxLength: nativeResultLimits.maxCalendarIdLength },
              readOnly: { type: 'boolean' },
            },
          },
        },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['version', 'blockId', 'kind', 'timeZone', 'range', 'complete', 'events'],
      properties: {
        version: { type: 'integer', const: nativeResultVersion },
        blockId: blockIdSchema,
        kind: { type: 'string', const: 'calendar-schedule' },
        viewId: workspaceViewIdSchema,
        timeZone: { type: 'string', minLength: 1, maxLength: nativeResultLimits.maxScheduleTimeZoneLength },
        range: {
          type: 'object',
          additionalProperties: false,
          required: ['start', 'end'],
          properties: { start: instantSchema, end: instantSchema },
        },
        complete: { type: 'boolean' },
        events: {
          type: 'array',
          minItems: 1,
          maxItems: nativeResultLimits.calendarEventsPerResult,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['eventId', 'calendarId', 'readOnly', 'title', 'allDay', 'start', 'end'],
            properties: {
              eventId: { type: 'string', minLength: 1, maxLength: nativeResultLimits.maxEventIdLength },
              calendarId: { type: 'string', minLength: 1, maxLength: nativeResultLimits.maxCalendarIdLength },
              readOnly: { type: 'boolean' },
              title: { type: 'string', minLength: 1, maxLength: nativeResultLimits.maxScheduleTitleLength },
              allDay: { type: 'boolean' },
              start: { type: 'string', minLength: 10, maxLength: 24 },
              end: { type: 'string', minLength: 10, maxLength: 24 },
              location: { type: 'string', minLength: 1, maxLength: nativeResultLimits.maxScheduleLocationLength },
            },
          },
        },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['version', 'blockId', 'kind', 'startDate', 'endDate'],
      properties: {
        version: { type: 'integer', const: nativeResultVersion },
        blockId: blockIdSchema,
        kind: { type: 'string', const: 'training' },
        startDate: isoDateSchema,
        endDate: isoDateSchema,
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['version', 'blockId', 'kind', 'source', 'period'],
      properties: {
        version: { type: 'integer', const: nativeResultVersion },
        blockId: blockIdSchema,
        kind: { type: 'string', const: 'cost' },
        source: { type: 'string', const: 'usage' },
        period: { type: 'string', enum: [...nativeResultCostUsagePeriods] },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['version', 'blockId', 'kind', 'source', 'period'],
      properties: {
        version: { type: 'integer', const: nativeResultVersion },
        blockId: blockIdSchema,
        kind: { type: 'string', const: 'cost' },
        source: { type: 'string', const: 'azure' },
        period: { type: 'string', enum: [...nativeResultCostAzurePeriods] },
      },
    },
  ],
});

const scheduleSchemaBranch = nativeResultSchema.oneOf.find((branch) => branch.properties.kind.const === 'calendar-schedule');

/** The live Voice window carries the schedule fields without the envelope, and always names itself in `viewId`, which must equal the workspace command's `viewId`. */
export const nativeResultScheduleDataSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['viewId', 'timeZone', 'range', 'complete', 'events'],
  properties: Object.freeze({
    viewId: scheduleSchemaBranch.properties.viewId,
    timeZone: scheduleSchemaBranch.properties.timeZone,
    range: scheduleSchemaBranch.properties.range,
    complete: scheduleSchemaBranch.properties.complete,
    events: scheduleSchemaBranch.properties.events,
  }),
});

export const nativeResultsSchema = Object.freeze({
  type: 'array',
  minItems: 1,
  maxItems: nativeResultLimits.resultsPerMessage,
  items: nativeResultSchema,
});
