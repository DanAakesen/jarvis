import { createHash } from 'node:crypto';
import { dayKey, localDateTimeInstant, localTimeLabel, shiftDate } from '../time.js';
import type { SourceFact, SourceId } from '../types.js';
import type { VaultIndexChange } from '../../vault/index.js';
import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { ProactiveEventInput } from './types.js';
import { contentField, EVENT_CONTENT_KEY, eventContent } from './content.js';

const windows = ['10:00', '14:00', '20:00'] as const;

export function nextDigestAt(now: Date): Date {
  const day = dayKey(now);
  const next = windows.find(window => window > localTimeLabel(now));
  return next ? localDateTimeInstant(day, next) : localDateTimeInstant(shiftDate(day, 1), windows[0]);
}

export function digestWindow(now: Date): string | null {
  const time = localTimeLabel(now);
  const current = windows.filter(window => window <= time).at(-1);
  return current ? `${dayKey(now)}T${current}` : null;
}

export function digestChange(event: ProactiveEventInput, now: Date): ProactiveEventInput {
  return {
    ...event,
    detail: { ...event.detail, digest: true },
    notBeforeAt: nextDigestAt(now),
    // Keep retries and repeated observations stable across collection windows.
    material: event.material ?? { source: event.source, kind: event.kind, summary: event.summary, detail: event.detail },
  };
}

export function digestFact(source: SourceId, fact: SourceFact, now: Date, baseline: boolean): ProactiveEventInput {
  const identity = createHash('sha256').update(fact.identity ?? fact.ref).digest('hex');
  const material = { ref: fact.ref, label: fact.label, text: fact.text, dueAt: fact.dueAt ?? null };
  const subjectMs = Date.parse(fact.startsAt ?? fact.dueAt ?? '');
  // Tasks only: health and nutrition facts are personal measurements and stay label-only.
  const content = source === 'todos' ? eventContent(fact.label, contentField('Task', fact.text, 200)) : undefined;
  return digestChange({
    source, kind: 'observation.changed', dedupeKey: `${source}:digest:${identity}`,
    identity: `${source}:digest:${identity}`,
    summary: fact.label,
    detail: { ref: fact.ref, scope: fact.taskScope, detail: fact.text.slice(0, 550), ...(content ? { [EVENT_CONTENT_KEY]: content } : {}) },
    material: createHash('sha256').update(JSON.stringify(material)).digest('hex'),
    occurredAt: now, baseline,
    signals: {
      ...(Number.isFinite(subjectMs) ? { subjectAt: new Date(subjectMs) } : {}),
      ...(fact.highPriority ? { importance: 'high' as const } : {}),
    },
  }, now);
}

export function vaultChangeEvent(change: VaultIndexChange, now: Date): ProactiveEventInput {
  const identity = createHash('sha256').update(change.path).digest('hex');
  const safePath = hasCredentialMarker(change.path) ? undefined : change.path;
  const edit = change.jarvisMade || change.baseline ? undefined : change.edit;
  const content = eventContent(
    `Note ${change.kind}: ${safePath ?? '[redacted path]'}`,
    contentField('Was', edit?.before, 120), contentField('Now', edit?.after, 120),
  );
  const contentPart = content ? { [EVENT_CONTENT_KEY]: content } : {};
  if (change.path === 'p0.md' && change.kind === 'changed' && edit && !change.jarvisMade && !change.baseline) {
    return {
      source: 'notes', kind: 'vault.priority_changed', identity: `vault:${identity}`,
      dedupeKey: `vault:${identity}:priority:${change.blob}`,
      summary: 'The owner updated their cross-project priorities in p0.md',
      detail: { ref: 'p0.md', blob: change.blob, ...edit, ...contentPart },
      material: change.blob, occurredAt: now,
      signals: { ownerDirect: true, importance: 'high' },
    };
  }
  return {
    source: 'notes', kind: `vault.${change.kind}`,
    dedupeKey: `vault:${identity}:${change.kind}:${change.triggerCommit ?? change.blob}`,
    identity: `vault:${identity}`,
    summary: `Vault note ${change.kind}${safePath ? `: ${safePath}` : ': [redacted path]'}`,
    detail: {
      ...(safePath ? { ref: safePath } : {}),
      blob: change.blob,
      ...(change.triggerCommit ? { triggerCommit: change.triggerCommit } : {}),
      ...(edit ? edit : {}),
      ...contentPart,
    },
    baseline: change.baseline || change.jarvisMade,
    material: [change.kind, change.blob, change.triggerCommit ?? null],
    occurredAt: now,
  };
}
