import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  chatBlockLimits,
  filterNativeResultsForBlocks,
  isChatBlock,
  isNativeResult,
  isNativeResultCalendarEvent,
  isNativeResults,
  nativeResultCostUsagePeriods,
  nativeResultLimits,
  nativeResultVersion,
  type ChatBlock,
  type GeneratedView,
  type NativeResult,
  type NativeResultCalendarEvent,
  type NativeResultCostUsagePeriod,
  type NativeResultPayload,
} from '@jarvis/contracts';
import { generatedViewValidationOptions } from './generated-view-validation.js';

const pendingTtlMs = 15 * 60 * 1000;
const maxTrackedTurns = 128;
const hex64Pattern = /^[0-9a-f]{64}$/u;
const validationBlockId = '00000000-0000-4000-8000-000000000000';

/**
 * Non-enumerable symbol carrying verified server-side calendar identities from provider readers
 * into Google/iCloud calendar tools without altering model-visible JSON tool payloads.
 */
export const verifiedCalendarIdentity = Symbol('jarvis.verifiedCalendarIdentity');

declare module 'fastify' {
  interface FastifyInstance {
    nativeResults: NativeResultBuffer;
  }
}

export interface CalendarFallbackItem {
  readonly title: string;
  readonly description?: string;
}

export interface VerifiedCalendarEntry {
  readonly identity: NativeResultCalendarEvent;
  readonly item: CalendarFallbackItem;
}

export interface CalendarFallbackOptions {
  readonly title: string;
  readonly sourceLabel?: string;
  readonly totalDisplayed?: number;
}

export interface VoiceCalendarArchiveInput {
  readonly payload: Extract<NativeResultPayload, { kind: 'calendar' }>;
  readonly exactIndexAlignment: boolean;
  readonly fallbackView: GeneratedView;
}

interface FallbackBlockSpec {
  readonly title: string;
  readonly summary: string;
  readonly sourceLabel: string;
  readonly view: GeneratedView;
}

interface StoredCandidate {
  readonly dedupeKey: string;
  payload: NativeResultPayload;
  fallback?: FallbackBlockSpec;
  calendarTitle?: string;
  calendarSourceLabel?: string;
  calendarEntries?: VerifiedCalendarEntry[];
  exactIndexAlignment?: boolean;
}

interface WindowBinding {
  readonly sourceView: GeneratedView;
  boundBlockData?: ChatBlock['data'];
  readonly payload: NativeResultPayload;
}

interface VoiceCalendarViewRecord {
  readonly viewId: string;
  readonly titles: readonly string[];
  readonly isEmpty: boolean;
}

interface TurnEntry {
  at: number;
  readonly windowBindings: Map<string, WindowBinding>;
  readonly readOnlyCalendarKeys: Set<string>;
  readonly candidates: StoredCandidate[];
  voiceCalendarView?: VoiceCalendarViewRecord;
}

export interface NativeResultTurnContext {
  readonly ownerId: string;
  readonly turnId: string;
  readonly staged: StoredCandidate[];
  readonly deletedCalendarEvents: Array<{ readonly calendarId: string; readonly eventId: string }>;
}

/** Active only inside verified, non-smoke, non-brain authenticated tool executions. */
export const nativeResultTurn = new AsyncLocalStorage<NativeResultTurnContext>();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, maxLength);
}

function validPayload(payload: NativeResultPayload): boolean {
  return isNativeResult({ version: nativeResultVersion, blockId: validationBlockId, ...payload });
}

function calendarEventKey(calendarId: string, eventId: string): string {
  return `${calendarId}\0${eventId}`;
}

/**
 * Deduplicates verified `(identity, item)` pairs within a single calendar result set.
 * Conflicting `readOnly` values for the same `(calendarId, eventId)` fail closed to `readOnly: true`.
 * Returns `null` if the deduplicated set is empty or exceeds the 50-event wire limit so callers leave
 * oversized results static instead of silently truncating.
 */
function normalizeCalendarEntries(
  entries: readonly VerifiedCalendarEntry[],
): { readonly entries: VerifiedCalendarEntry[]; readonly hadDuplicates: boolean; readonly hadInvalid: boolean } | null {
  const byKey = new Map<string, VerifiedCalendarEntry>();
  let hadDuplicates = false;
  let hadInvalid = false;
  for (const entry of entries) {
    if (!isNativeResultCalendarEvent(entry.identity)) {
      hadInvalid = true;
      continue;
    }
    const key = calendarEventKey(entry.identity.calendarId, entry.identity.eventId);
    const existing = byKey.get(key);
    if (existing) {
      hadDuplicates = true;
      byKey.set(key, {
        identity: {
          eventId: existing.identity.eventId,
          calendarId: existing.identity.calendarId,
          readOnly: existing.identity.readOnly || entry.identity.readOnly,
        },
        item: existing.item,
      });
    } else {
      byKey.set(key, {
        identity: {
          eventId: entry.identity.eventId,
          calendarId: entry.identity.calendarId,
          readOnly: entry.identity.readOnly,
        },
        item: entry.item,
      });
    }
  }
  if (byKey.size === 0 || byKey.size > nativeResultLimits.calendarEventsPerResult) return null;
  return { entries: [...byKey.values()], hadDuplicates, hadInvalid };
}

export function attachVerifiedCalendarIdentity<T extends Record<string, unknown>>(
  event: T,
  identity: NativeResultCalendarEvent,
): T {
  if (!isNativeResultCalendarEvent(identity)) return event;
  Object.defineProperty(event, verifiedCalendarIdentity, {
    value: Object.freeze({
      eventId: identity.eventId,
      calendarId: identity.calendarId,
      readOnly: identity.readOnly,
    }),
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return event;
}

export function readVerifiedCalendarIdentity(event: unknown): NativeResultCalendarEvent | undefined {
  if (!isObject(event)) return undefined;
  const candidate = (event as Record<PropertyKey, unknown>)[verifiedCalendarIdentity];
  if (!isNativeResultCalendarEvent(candidate)) return undefined;
  return { eventId: candidate.eventId, calendarId: candidate.calendarId, readOnly: candidate.readOnly };
}

function calendarFallbackSpec(
  summary: { readonly title: string; readonly sourceLabel?: string; readonly items: readonly CalendarFallbackItem[] } | undefined,
  eventCount: number,
): FallbackBlockSpec {
  const title = cleanText(summary?.title, 200) || 'Calendar';
  const sourceLabel = cleanText(summary?.sourceLabel, 120) || 'Calendar';
  const items = (summary?.items ?? [])
    .map((item) => {
      const itemTitle = cleanText(item.title, 200);
      const description = cleanText(item.description, 2_000);
      return itemTitle ? { title: itemTitle, ...(description ? { description } : {}) } : null;
    })
    .filter((item): item is { title: string; description?: string } => item !== null)
    .slice(0, nativeResultLimits.calendarEventsPerResult);
  const now = new Date().toISOString();
  const listItems = items.length > 0
    ? items
    : [{ title: eventCount === 1 ? '1 calendar event' : `${eventCount} calendar events` }];
  const summaryText = cleanText(
    listItems.slice(0, 3).map((item) => item.description ? `${item.title} (${item.description})` : item.title).join('; '),
    1_000,
  ) || title;
  return {
    title,
    summary: summaryText,
    sourceLabel,
    view: {
      version: 1,
      title,
      renderer: 'list',
      data: { items: listItems },
      source: {
        id: 'now',
        status: 'complete',
        updatedAt: now,
      },
    },
  };
}

/**
 * Stages verified calendar events for the active authenticated tool call (committed only on `outcome === 'ok'`).
 * Results displaying more than 50 events are left static instead of silently truncated.
 */
export function stageVerifiedCalendarEvents(
  entries: readonly VerifiedCalendarEntry[],
  options: CalendarFallbackOptions,
): void {
  const turn = nativeResultTurn.getStore();
  if (!turn || entries.length === 0) return;
  if (options.totalDisplayed !== undefined && options.totalDisplayed > nativeResultLimits.calendarEventsPerResult) {
    return;
  }
  const normalized = normalizeCalendarEntries(entries);
  if (!normalized) return;
  const exactIndexAlignment =
    !normalized.hadDuplicates &&
    !normalized.hadInvalid &&
    (options.totalDisplayed === undefined || options.totalDisplayed === normalized.entries.length);
  const title = cleanText(options.title, 200) || 'Calendar';
  const sourceLabel = cleanText(options.sourceLabel, 120) || 'Calendar';
  turn.staged.push({
    dedupeKey: `calendar:${randomUUID()}`,
    payload: { kind: 'calendar', events: normalized.entries.map((entry) => entry.identity) },
    calendarTitle: title,
    calendarSourceLabel: sourceLabel,
    calendarEntries: normalized.entries,
    exactIndexAlignment,
    fallback: calendarFallbackSpec(
      { title, sourceLabel, items: normalized.entries.map((entry) => entry.item) },
      normalized.entries.length,
    ),
  });
}

/** Records a confirmed deleted calendar event so it is removed from any earlier link in the same turn. */
export function stageDeletedCalendarEvent(calendarId: string, eventId: string): void {
  const turn = nativeResultTurn.getStore();
  if (!turn || !calendarId || !eventId) return;
  turn.deletedCalendarEvents.push({ calendarId, eventId });
}

function taskCandidate(toolName: string, result: unknown): StoredCandidate | null {
  if (toolName !== 'vault_task_create' && toolName !== 'vault_task_edit' && toolName !== 'vault_task_complete') {
    return null;
  }
  if (!isObject(result)) return null;
  const { id, version, done } = result;
  if (typeof id !== 'string' || !hex64Pattern.test(id) ||
      typeof version !== 'string' || !hex64Pattern.test(version) ||
      typeof done !== 'boolean') {
    return null;
  }
  const taskTitle = cleanText(result.text, 200) || 'Vault task';
  const state = done ? 'Done' : 'Open';
  const details: string[] = [];
  const dueDate = cleanText(result.dueDate, 40);
  const dueTime = cleanText(result.dueTime, 20);
  if (dueDate) details.push(dueTime ? `Due ${dueDate} ${dueTime}` : `Due ${dueDate}`);
  const priority = cleanText(result.priority, 40);
  if (priority) details.push(`Priority: ${priority}`);
  const path = cleanText(result.path, 200);
  if (path) details.push(path);
  const summaryText = cleanText([taskTitle, state, ...details].join(' · '), 1_000) || taskTitle;
  const now = new Date().toISOString();
  return {
    dedupeKey: `task:${id}`,
    payload: { kind: 'task', taskId: id, taskVersion: version, done },
    fallback: {
      title: taskTitle,
      summary: summaryText,
      sourceLabel: 'Vault tasks',
      view: {
        version: 1,
        title: taskTitle,
        renderer: 'task-card',
        data: {
          id,
          title: taskTitle,
          state,
          ...(details.length > 0 ? { summary: details.join(' · ').slice(0, 2_000) } : {}),
        },
        source: {
          id: 'now',
          status: 'complete',
          updatedAt: now,
        },
      },
    },
  };
}

function formatMoney(value: unknown, currency: string): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return `${value.toFixed(2)} ${currency}`;
}

function usagePeriodLabel(period: NativeResultCostUsagePeriod): string {
  switch (period) {
    case 'today': return 'Today';
    case '7d': return 'Last 7 days';
    case '30d': return 'Last 30 days';
    case '90d': return 'Last 90 days';
    case 'all': return 'All time';
    case 'current_month': return 'This month';
    case 'last_month': return 'Last month';
  }
}

function usageCandidate(toolName: string, input: unknown, result: unknown): StoredCandidate | null {
  if (toolName !== 'get_usage' || !isObject(result)) return null;
  const period = result.period;
  if (typeof period !== 'string' || !nativeResultCostUsagePeriods.includes(period as NativeResultCostUsagePeriod)) {
    return null;
  }
  if (isObject(input) && typeof input.period === 'string' && input.period !== period) {
    return null;
  }
  const typedPeriod = period as NativeResultCostUsagePeriod;
  const total = isObject(result.total) ? result.total : undefined;
  const fields: Array<{ label: string; value: string }> = [
    { label: 'Period', value: usagePeriodLabel(typedPeriod) },
  ];
  const dkk = formatMoney(total?.dkk, 'DKK');
  const usd = formatMoney(total?.usd, 'USD');
  if (dkk && usd) fields.push({ label: 'Total', value: `${dkk} (${usd})` });
  else if (dkk) fields.push({ label: 'Total', value: dkk });
  else if (usd) fields.push({ label: 'Total', value: usd });
  if (typeof total?.entries === 'number' && Number.isFinite(total.entries)) {
    fields.push({ label: 'Entries', value: String(total.entries) });
  }
  if (result.truncated === true) {
    fields.push({ label: 'Coverage', value: 'Partial (truncated)' });
  }
  const title = `Usage · ${usagePeriodLabel(typedPeriod)}`;
  const summaryText = cleanText(fields.map((field) => `${field.label}: ${field.value}`).join(' · '), 1_000) || title;
  const now = new Date().toISOString();
  return {
    dedupeKey: `cost:usage:${typedPeriod}`,
    payload: { kind: 'cost', source: 'usage', period: typedPeriod },
    fallback: {
      title,
      summary: summaryText,
      sourceLabel: 'Jarvis usage',
      view: {
        version: 1,
        title,
        renderer: 'detail',
        data: { fields },
        source: {
          id: 'usage',
          status: result.truncated === true ? 'partial' : 'complete',
          updatedAt: now,
          ...(result.truncated === true ? { reason: 'Usage rows were truncated.' } : {}),
        },
      },
    },
  };
}

const blockedRenderers = new Set(['html-app', 'image', 'map', 'code', 'knowledge-graph']);

function isEligibleServerWindow(view: GeneratedView, block: ChatBlock, payload: NativeResultPayload): boolean {
  if (blockedRenderers.has(view.renderer)) return false;
  if (!('view' in block.data) || blockedRenderers.has(block.data.view.renderer)) return false;
  return isNativeResults([{ version: nativeResultVersion, blockId: block.id, ...payload }], [block]);
}

function buildFallbackBlock(spec: FallbackBlockSpec, now: Date): ChatBlock {
  return {
    version: 1,
    id: randomUUID(),
    type: 'view',
    title: spec.title,
    summary: spec.summary,
    source: { label: spec.sourceLabel, issuedAt: now.toISOString() },
    data: { view: spec.view },
  };
}

const calendarAgendaHeadingPattern =
  /(?<![\p{L}\p{N}])(?:calendar|agenda|schedule|events?|meetings?|appointments?|kalender|dagsorden|aftaler?|møder?)(?![\p{L}\p{N}])/iu;
const leadingTimePrefixPattern =
  /^(?:(?:all[\s-]*day|heldags|hele\s+dagen)|(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*[-–—]\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?))(?:\s*[-–—:·•|]\s*|\s+)/iu;
const timeOnlyLabelPattern =
  /^(?:all[\s-]*day|heldags|hele\s+dagen|\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*[-–—]\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?)$/iu;

function normalizeAgendaLabel(value: string): string {
  const cleaned = value.normalize('NFKC').trim().toLowerCase()
    .replace(leadingTimePrefixPattern, '')
    .replace(/^[-–—:·•|\s]+|[-–—:·•|\s]+$/gu, '')
    .replace(/\s+/gu, ' ');
  return cleaned;
}

function matchesArchivedAgendaTitle(candidate: string, archivedTitles: readonly string[]): boolean {
  const normalized = normalizeAgendaLabel(candidate);
  if (!normalized) return false;
  for (const archived of archivedTitles) {
    if (normalized === archived) return true;
    if (normalized.length >= 3 && archived.length >= 3 && (normalized.includes(archived) || archived.includes(normalized))) {
      return true;
    }
  }
  return false;
}

function looksLikeCalendarAgendaHeading(view: GeneratedView): boolean {
  if (calendarAgendaHeadingPattern.test(view.title)) return true;
  if (view.renderer === 'status' && typeof view.data.label === 'string' && calendarAgendaHeadingPattern.test(view.data.label)) {
    return true;
  }
  if (view.renderer === 'text' && typeof view.data.content === 'string' && calendarAgendaHeadingPattern.test(view.data.content)) {
    return true;
  }
  return false;
}

/** Extracts normalized calendar event titles from a calendar read tool result or fallback view for Voice deduplication. */
export function extractCalendarResultTitles(
  result: unknown,
  fallbackView?: GeneratedView,
): { readonly titles: string[]; readonly isEmpty: boolean } | undefined {
  const titles: string[] = [];
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const normalized = normalizeAgendaLabel(raw);
    if (normalized && !titles.includes(normalized)) titles.push(normalized);
  };
  if (fallbackView?.renderer === 'list') {
    for (const item of fallbackView.data.items) push(item.title);
  }
  if (titles.length === 0 && isObject(result)) {
    if (Array.isArray(result.events)) {
      for (const item of result.events) {
        if (isObject(item)) push(item.subject ?? item.title);
      }
      return { titles, isEmpty: result.events.length === 0 };
    }
    if (isObject(result.event)) {
      push(result.event.subject ?? result.event.title);
      return { titles, isEmpty: titles.length === 0 };
    }
    if (result.event === null) {
      return { titles: [], isEmpty: true };
    }
  }
  if (titles.length > 0) return { titles, isEmpty: false };
  return undefined;
}

/**
 * Ownership- and turn-scoped store for server-derived `nativeResults` (#2588).
 * Every entry comes strictly from verified backend tool executions in the same `(ownerId, turnId)`.
 */
export class NativeResultBuffer {
  private readonly turns = new Map<string, TurnEntry>();

  private key(ownerId: string, turnId: string): string {
    return `${ownerId}\0${turnId}`;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.turns) {
      if (now - entry.at > pendingTtlMs) this.turns.delete(key);
    }
    while (this.turns.size > maxTrackedTurns) {
      const oldest = this.turns.keys().next().value;
      if (oldest === undefined) break;
      this.turns.delete(oldest);
    }
  }

  private getOrCreate(ownerId: string, turnId: string, now: number): TurnEntry {
    this.prune(now);
    const key = this.key(ownerId, turnId);
    let entry = this.turns.get(key);
    if (!entry) {
      entry = { at: now, windowBindings: new Map(), readOnlyCalendarKeys: new Set(), candidates: [] };
      this.turns.set(key, entry);
    } else {
      entry.at = now;
    }
    return entry;
  }

  private enforceReadOnlyCalendarKeys(entry: TurnEntry, incoming: StoredCandidate): void {
    if (incoming.payload.kind !== 'calendar') return;
    const newlyReadOnly: string[] = [];
    for (const event of incoming.payload.events) {
      const key = calendarEventKey(event.calendarId, event.eventId);
      if (event.readOnly && !entry.readOnlyCalendarKeys.has(key)) {
        entry.readOnlyCalendarKeys.add(key);
        newlyReadOnly.push(key);
      }
    }
    const upgrade = (candidate: StoredCandidate) => {
      if (candidate.payload.kind !== 'calendar') return;
      let changed = false;
      const events = candidate.payload.events.map((event) => {
        if (!event.readOnly && entry.readOnlyCalendarKeys.has(calendarEventKey(event.calendarId, event.eventId))) {
          changed = true;
          return { ...event, readOnly: true };
        }
        return event;
      });
      if (!changed) return;
      candidate.payload = { kind: 'calendar', events };
      if (candidate.calendarEntries) {
        candidate.calendarEntries = candidate.calendarEntries.map((item, index) => ({
          ...item,
          identity: events[index]!,
        }));
      }
    };
    upgrade(incoming);
    if (newlyReadOnly.length > 0) {
      for (const existing of entry.candidates) upgrade(existing);
    }
  }

  private upsertCandidate(entry: TurnEntry, incoming: StoredCandidate): void {
    if (!validPayload(incoming.payload)) return;
    if (incoming.payload.kind === 'calendar') {
      this.enforceReadOnlyCalendarKeys(entry, incoming);
      entry.candidates.push(incoming);
      return;
    }
    const existing = entry.candidates.find((candidate) => candidate.dedupeKey === incoming.dedupeKey);
    if (!existing) {
      entry.candidates.push(incoming);
      return;
    }
    existing.payload = incoming.payload;
    if (incoming.fallback) existing.fallback = incoming.fallback;
  }

  private removeDeletedCalendarEvents(
    entry: TurnEntry,
    deleted: readonly { readonly calendarId: string; readonly eventId: string }[],
  ): { readonly pruned: boolean } {
    if (deleted.length === 0) return { pruned: false };
    const removed = new Set(deleted.map((item) => calendarEventKey(item.calendarId, item.eventId)));
    let pruned = false;
    for (let index = entry.candidates.length - 1; index >= 0; index--) {
      const candidate = entry.candidates[index]!;
      if (candidate.payload.kind !== 'calendar') continue;
      if (candidate.calendarEntries) {
        const remainingEntries = candidate.calendarEntries.filter(
          (item) => !removed.has(calendarEventKey(item.identity.calendarId, item.identity.eventId)),
        );
        if (remainingEntries.length === candidate.calendarEntries.length) continue;
        pruned = true;
        if (remainingEntries.length === 0) {
          entry.candidates.splice(index, 1);
        } else {
          candidate.calendarEntries = remainingEntries;
          candidate.payload = { kind: 'calendar', events: remainingEntries.map((item) => item.identity) };
          candidate.fallback = calendarFallbackSpec(
            {
              title: candidate.calendarTitle ?? 'Calendar',
              ...(candidate.calendarSourceLabel ? { sourceLabel: candidate.calendarSourceLabel } : {}),
              items: remainingEntries.map((item) => item.item),
            },
            remainingEntries.length,
          );
        }
        continue;
      }
      const remaining = candidate.payload.events.filter(
        (event) => !removed.has(calendarEventKey(event.calendarId, event.eventId)),
      );
      if (remaining.length !== candidate.payload.events.length) {
        pruned = true;
        if (remaining.length === 0) {
          entry.candidates.splice(index, 1);
        } else {
          candidate.payload = { kind: 'calendar', events: remaining };
        }
      }
    }
    return { pruned };
  }

  /**
   * Binds a verified payload directly to an exact server-owned `(windowId, view)` created by a trusted
   * tool (for example `health_show` workouts). Any subsequent replacement of `windowId` with a different
   * or ineligible view automatically invalidates the binding.
   */
  bindWindow(
    ownerId: string,
    turnId: string,
    windowId: string,
    view: GeneratedView,
    payload: NativeResultPayload,
    now = Date.now(),
  ): void {
    if (!ownerId || !turnId || !windowId || !validPayload(payload) || blockedRenderers.has(view.renderer)) return;
    const entry = this.getOrCreate(ownerId, turnId, now);
    entry.windowBindings.set(windowId, { sourceView: view, payload });
  }

  clearWindow(ownerId: string, turnId: string, windowId: string): void {
    const entry = this.turns.get(this.key(ownerId, turnId));
    entry?.windowBindings.delete(windowId);
  }

  /**
   * Synchronizes an explicit window binding when `deliverChatWindow` attaches or replaces `windowId`.
   * Only the exact server-owned `view` object that registered the binding keeps it; any replacement
   * (unrelated view, `html-app`, or `image`/`imageArtifactId`) clears the prior binding.
   */
  syncDeliveredChatWindow(
    ownerId: string,
    turnId: string,
    windowId: string,
    view: GeneratedView,
    block: ChatBlock,
    now = Date.now(),
  ): NativeResultPayload | undefined {
    this.prune(now);
    const entry = this.turns.get(this.key(ownerId, turnId));
    if (!entry) return undefined;
    const binding = entry.windowBindings.get(windowId);
    if (!binding) return undefined;
    if (binding.sourceView !== view || !validPayload(binding.payload) || !isEligibleServerWindow(view, block, binding.payload)) {
      entry.windowBindings.delete(windowId);
      return undefined;
    }
    binding.boundBlockData = block.data;
    return binding.payload;
  }

  /** Commits verified results from one completed (`outcome === 'ok'`) non-smoke, non-brain tool call. */
  recordToolResult(input: {
    readonly ownerId: string;
    readonly turnId: string;
    readonly toolName: string;
    readonly toolInput: unknown;
    readonly result: unknown;
    readonly staged?: readonly StoredCandidate[];
    readonly deletedCalendarEvents?: readonly { readonly calendarId: string; readonly eventId: string }[];
    readonly now?: number;
  }): {
    readonly voiceArchive?: { readonly viewId: string; readonly view: GeneratedView; readonly payload: NativeResultPayload | null };
    readonly calendarResult?: VoiceCalendarArchiveInput;
  } {
    if (!input.ownerId || !input.turnId) return {};
    const derived = taskCandidate(input.toolName, input.result) ??
      usageCandidate(input.toolName, input.toolInput, input.result);
    const staged = input.staged ?? [];
    const deleted = input.deletedCalendarEvents ?? [];
    if (!derived && staged.length === 0 && deleted.length === 0) return {};
    const entry = this.getOrCreate(input.ownerId, input.turnId, input.now ?? Date.now());
    this.removeDeletedCalendarEvents(entry, deleted);
    for (const candidate of staged) this.upsertCandidate(entry, candidate);
    if (derived) this.upsertCandidate(entry, derived);

    let calendarResult: VoiceCalendarArchiveInput | undefined;
    const lastStagedCalendar = [...staged].reverse().find(
      (candidate): candidate is StoredCandidate & { payload: Extract<NativeResultPayload, { kind: 'calendar' }> } =>
        candidate.payload.kind === 'calendar' && validPayload(candidate.payload) && candidate.fallback !== undefined,
    );
    if (lastStagedCalendar?.fallback) {
      calendarResult = {
        payload: lastStagedCalendar.payload,
        exactIndexAlignment: lastStagedCalendar.exactIndexAlignment === true,
        fallbackView: lastStagedCalendar.fallback.view,
      };
    }

    if (derived?.fallback && validPayload(derived.payload)) {
      const voiceArchiveHash = createHash('sha256')
        .update(input.turnId)
        .update('\0')
        .update(derived.dedupeKey)
        .digest('hex');
      return {
        voiceArchive: {
          viewId: `native-${voiceArchiveHash}`,
          view: derived.fallback.view,
          payload: derived.payload,
        },
        ...(calendarResult ? { calendarResult } : {}),
      };
    }
    return calendarResult ? { calendarResult } : {};
  }

  /**
   * Resolves the verified payload explicitly bound to a trusted Voice window (`viewId`, `view`) in this exact turn.
   * Only the exact registered server-owned `view` object may claim the binding; any replacement clears it.
   */
  resolveVoiceWindow(
    ownerId: string,
    turnId: string,
    viewId: string,
    view: GeneratedView,
    block: ChatBlock,
    now = Date.now(),
  ): NativeResultPayload | undefined {
    this.prune(now);
    const entry = this.turns.get(this.key(ownerId, turnId));
    const binding = entry?.windowBindings.get(viewId);
    if (!binding) return undefined;
    if (binding.sourceView !== view || !validPayload(binding.payload) || !isEligibleServerWindow(view, block, binding.payload)) {
      entry!.windowBindings.delete(viewId);
      return undefined;
    }
    return binding.payload;
  }

  /**
   * Records the server-owned Calendar view archived for a Voice turn (`google-${turnId}`) so a duplicate
   * model-authored agenda list for the same events in the same turn can be suppressed without collapsing distinct views.
   */
  recordVoiceCalendarView(
    ownerId: string,
    turnId: string,
    viewId: string,
    titles: readonly string[],
    isEmpty: boolean,
    now = Date.now(),
  ): void {
    if (!ownerId || !turnId || !viewId) return;
    const entry = this.getOrCreate(ownerId, turnId, now);
    const normalizedTitles = titles
      .map((title) => normalizeAgendaLabel(title))
      .filter((title, index, list) => title.length > 0 && list.indexOf(title) === index);
    entry.voiceCalendarView = {
      viewId,
      titles: normalizedTitles,
      isEmpty: isEmpty && normalizedTitles.length === 0,
    };
  }

  /**
   * Returns the server-owned Voice Calendar `viewId` if `view` targets or duplicates the same calendar agenda already
   * presented and archived in this exact Voice turn; otherwise returns `undefined` so distinct results are preserved.
   */
  findDuplicateVoiceCalendarView(
    ownerId: string,
    turnId: string,
    viewId: string,
    view: GeneratedView,
    now = Date.now(),
  ): string | undefined {
    this.prune(now);
    const archived = this.turns.get(this.key(ownerId, turnId))?.voiceCalendarView;
    if (!archived) return undefined;
    // Never let a model-authored workspace_command overwrite the server-owned native Calendar window in the same turn.
    if (archived.viewId === viewId) return archived.viewId;
    if (view.renderer === 'list') {
      const items = view.data.items;
      if (archived.titles.length > 0) {
        if (items.length === 0 || items.length > archived.titles.length + 2) return undefined;
        let matched = 0;
        for (const item of items) {
          const itemTitle = item.title.trim();
          const titleMatched = matchesArchivedAgendaTitle(itemTitle, archived.titles);
          const detailMatched = !titleMatched &&
            timeOnlyLabelPattern.test(itemTitle) &&
            typeof item.description === 'string' &&
            matchesArchivedAgendaTitle(item.description, archived.titles);
          if (titleMatched || detailMatched) matched += 1;
        }
        return matched > 0 && matched * 2 >= items.length ? archived.viewId : undefined;
      }
      return archived.isEmpty && items.length === 0 && looksLikeCalendarAgendaHeading(view)
        ? archived.viewId
        : undefined;
    }
    if (view.renderer === 'table') {
      const rows = view.data.rows;
      if (archived.titles.length > 0) {
        if (rows.length === 0 || rows.length > archived.titles.length + 2) return undefined;
        let matched = 0;
        for (const row of rows) {
          const rowMatched = row.some(
            (cell) => typeof cell === 'string' && matchesArchivedAgendaTitle(cell, archived.titles),
          );
          if (rowMatched) matched += 1;
        }
        return matched > 0 && matched * 2 >= rows.length ? archived.viewId : undefined;
      }
      return archived.isEmpty && rows.length === 0 && looksLikeCalendarAgendaHeading(view)
        ? archived.viewId
        : undefined;
    }
    if ((view.renderer === 'status' || view.renderer === 'text') && archived.isEmpty && looksLikeCalendarAgendaHeading(view)) {
      return archived.viewId;
    }
    return undefined;
  }

  /**
   * Takes and clears all verified candidates for `(ownerId, turnId)` and links them ONLY to proven
   * server-owned blocks (explicit bound windows or server-generated trusted fallback views).
   * Model-authored blocks are never matched heuristically and remain untouched.
   */
  finalizeChatReply(input: {
    readonly app?: FastifyInstance;
    readonly ownerId: string;
    readonly turnId: string;
    readonly blocks: readonly ChatBlock[];
    readonly now?: Date;
  }): { readonly blocks: ChatBlock[]; readonly nativeResults?: NativeResult[] } {
    const now = input.now ?? new Date();
    this.prune(now.getTime());
    const key = this.key(input.ownerId, input.turnId);
    const entry = this.turns.get(key);
    this.turns.delete(key);
    if (!entry || (entry.windowBindings.size === 0 && entry.candidates.length === 0)) {
      return { blocks: [...input.blocks] };
    }

    const finalBlocks: ChatBlock[] = [...input.blocks];
    const results: NativeResult[] = [];
    const usedBlockIds = new Set<string>();
    const validationOptions = input.app ? generatedViewValidationOptions(input.app) : {};

    // 1. Bind explicit server-owned windows (e.g. `health_show` workouts) only when the exact delivered
    //    block data is still present and eligible (never after replacement by another view/HTML/image).
    for (const block of finalBlocks) {
      if (results.length >= nativeResultLimits.resultsPerMessage) break;
      if (block.type !== 'view' || !block.windowId || usedBlockIds.has(block.id)) continue;
      const binding = entry.windowBindings.get(block.windowId);
      if (!binding || binding.boundBlockData !== block.data || !validPayload(binding.payload)) continue;
      if (!isEligibleServerWindow(binding.sourceView, block, binding.payload)) continue;
      usedBlockIds.add(block.id);
      results.push({ version: nativeResultVersion, blockId: block.id, ...binding.payload });
    }

    // 2. Append trusted server-owned fallback views for remaining verified tool candidates without
    //    heuristically attaching them to model-authored blocks.
    for (const candidate of entry.candidates) {
      if (results.length >= nativeResultLimits.resultsPerMessage) break;
      if (!validPayload(candidate.payload)) continue;
      if (candidate.fallback && finalBlocks.length < chatBlockLimits.blocksPerMessage) {
        const fallbackBlock = buildFallbackBlock(candidate.fallback, now);
        if (isChatBlock(fallbackBlock, validationOptions)) {
          finalBlocks.push(fallbackBlock);
          usedBlockIds.add(fallbackBlock.id);
          results.push({ version: nativeResultVersion, blockId: fallbackBlock.id, ...candidate.payload });
        }
      }
    }

    const verified = filterNativeResultsForBlocks(results, finalBlocks);
    return {
      blocks: finalBlocks,
      ...(verified ? { nativeResults: verified } : {}),
    };
  }

  discardTurn(ownerId: string, turnId: string): void {
    this.turns.delete(this.key(ownerId, turnId));
  }
}
