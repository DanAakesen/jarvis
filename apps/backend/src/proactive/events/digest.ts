import { createHash } from 'node:crypto';
import {
  dayKey,
  effectiveProactiveSchedule,
  resolveCopenhagenLocalInstant,
  shiftDate,
} from '../time.js';
import type { ProactiveSchedule, SourceFact, SourceId } from '../types.js';
import type { VaultIndexChange } from '../../vault/index.js';
import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { ProactiveEventInput } from './types.js';
import { contentField, EVENT_CONTENT_KEY, eventContent } from './content.js';

const defaultWindows = ['10:00', '14:00', '20:00'] as const;

function digestWindowKey(day: string, index: number, time: string): string {
  const defaultTime = defaultWindows[index];
  if (defaultTime && time === defaultTime) return `${day}T${time}`;
  return `${day}#d${index + 1}`;
}

export function digestWindowAliases(windowKey: string): string[] {
  const legacy = /^(\d{4}-\d{2}-\d{2})T(10:00|14:00|20:00)$/u.exec(windowKey);
  if (legacy) {
    const index = defaultWindows.indexOf(legacy[2] as typeof defaultWindows[number]);
    return index >= 0 ? [windowKey, `${legacy[1]}#d${index + 1}`] : [windowKey];
  }
  const custom = /^(\d{4}-\d{2}-\d{2})#d([1-6])$/u.exec(windowKey);
  if (custom) {
    const index = Number(custom[2]) - 1;
    const defaultTime = defaultWindows[index];
    return defaultTime ? [windowKey, `${custom[1]}T${defaultTime}`] : [windowKey];
  }
  return [windowKey];
}

export function nextDigestAt(now: Date, schedule?: ProactiveSchedule): Date {
  const times = effectiveProactiveSchedule(schedule).digestTimes;
  const day = dayKey(now);
  for (const time of times) {
    const instant = resolveCopenhagenLocalInstant(day, time);
    if (instant.getTime() > now.getTime()) return instant;
  }
  return resolveCopenhagenLocalInstant(shiftDate(day, 1), times[0]!);
}

export function digestWindow(now: Date, schedule?: ProactiveSchedule): string | null {
  const times = effectiveProactiveSchedule(schedule).digestTimes;
  const day = dayKey(now);
  let matched: { key: string; at: number } | null = null;
  for (let index = 0; index < times.length; index += 1) {
    const time = times[index]!;
    const at = resolveCopenhagenLocalInstant(day, time).getTime();
    if (at <= now.getTime()) matched = { key: digestWindowKey(day, index, time), at };
  }
  return matched?.key ?? null;
}

export function digestChange(event: ProactiveEventInput, now: Date, schedule?: ProactiveSchedule): ProactiveEventInput {
  return {
    ...event,
    detail: { ...event.detail, digest: true },
    notBeforeAt: nextDigestAt(now, schedule),
    // Keep retries and repeated observations stable across collection windows.
    material: event.material ?? { source: event.source, kind: event.kind, summary: event.summary, detail: event.detail },
  };
}

export function digestFact(
  source: SourceId,
  fact: SourceFact,
  now: Date,
  baseline: boolean,
  schedule?: ProactiveSchedule,
): ProactiveEventInput {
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
  }, now, schedule);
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
