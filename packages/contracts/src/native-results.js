// Server-derived native interactive result descriptors attached alongside existing message blocks (#2588).
// Never authored by the model and never echoed back to the model.

export const nativeResultVersion = 1;
export const nativeResultKinds = Object.freeze(['task', 'calendar', 'training', 'cost']);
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
});

const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const hex64Pattern = /^[0-9a-f]{64}$/u;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;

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

function eligibleBlockIds(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return new Set();
  const ids = new Set();
  for (const block of blocks) {
    if (isObject(block) &&
        typeof block.id === 'string' &&
        uuidV4Pattern.test(block.id) &&
        nativeResultEligibleBlockTypes.includes(block.type)) {
      ids.add(block.id);
    }
  }
  return ids;
}

/**
 * Strict validation for persisted/outgoing `nativeResults`. When `blocks` is supplied, every entry's
 * `blockId` must match an existing eligible (`view`, `chart`, or `voice-window`) block in the same message.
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
    if (allowedIds !== null && !allowedIds.has(item.blockId)) return false;
    seen.add(item.blockId);
  }
  return true;
}

/**
 * Read-side filter that keeps only valid `nativeResults` referencing eligible same-message blocks.
 * Invalid, orphaned, or duplicate entries are dropped so original blocks still render unchanged.
 */
export function filterNativeResultsForBlocks(value, blocks) {
  if (!Array.isArray(value) || !Array.isArray(blocks) || blocks.length === 0) return undefined;
  const allowedIds = eligibleBlockIds(blocks);
  if (allowedIds.size === 0) return undefined;
  const kept = [];
  const seen = new Set();
  for (const item of value) {
    if (kept.length >= nativeResultLimits.resultsPerMessage) break;
    if (!isNativeResult(item)) continue;
    if (seen.has(item.blockId) || !allowedIds.has(item.blockId)) continue;
    seen.add(item.blockId);
    kept.push(item);
  }
  return kept.length > 0 ? kept : undefined;
}

const blockIdSchema = Object.freeze({
  type: 'string',
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
});
const hex64Schema = Object.freeze({ type: 'string', pattern: '^[0-9a-f]{64}$' });
const isoDateSchema = Object.freeze({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' });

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

export const nativeResultsSchema = Object.freeze({
  type: 'array',
  minItems: 1,
  maxItems: nativeResultLimits.resultsPerMessage,
  items: nativeResultSchema,
});
