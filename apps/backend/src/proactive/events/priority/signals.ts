import { createHash } from 'node:crypto';
import { eventImportances, type EventSignals } from './types.js';

export const MAX_GROUP_KEY_LENGTH = 64;

/** An opaque grouping key from the parts a producer already has. Hashed, so an identifier never lands in the table in the clear. */
export function groupKey(...parts: readonly (string | number | undefined | null)[]): string | undefined {
  const present = parts.filter((part): part is string | number => part !== undefined && part !== null && part !== '');
  if (present.length === 0) return undefined;
  return createHash('sha256').update(present.map(String).join('\u0000')).digest('hex').slice(0, 32);
}

/** Producers hand over loose facts; anything that is not a clean boolean, date, known marker or short key is dropped as unknown. */
export function normalizeSignals(input: EventSignals | undefined): EventSignals | undefined {
  if (!input) return undefined;
  const signals: EventSignals = {};
  if (typeof input.ownerDirect === 'boolean') signals.ownerDirect = input.ownerDirect;
  if (input.subjectAt instanceof Date && Number.isFinite(input.subjectAt.getTime())) {
    signals.subjectAt = new Date(input.subjectAt);
  }
  if (input.importance !== undefined && eventImportances.includes(input.importance)) {
    signals.importance = input.importance;
  }
  if (typeof input.group === 'string' && input.group.length <= MAX_GROUP_KEY_LENGTH && /^[A-Za-z0-9_-]+$/u.test(input.group)) {
    signals.group = input.group;
  }
  return Object.keys(signals).length > 0 ? signals : undefined;
}
