import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  chatBlockLimits,
  filterNativeResultsForBlocks,
  isChatBlock,
  isNativeResult,
  isNativeResultCalendarEvent,
  isNativeResultScheduleEvent,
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
  type NativeResultScheduleEvent,
} from '@jarvis/contracts';
import { generatedViewValidationOptions } from './generated-view-validation.js';
import type { WorkspaceChartState } from './workspace-charts.js';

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
  readonly incompleteReason?: string;
  readonly title: string;
  readonly sourceLabel?: string;
  readonly totalDisplayed?: number;
}

export interface ScheduleEventFields {
  readonly title: string;
  readonly allDay: boolean;
  /** Timed: UTC instant. All-day: `YYYY-MM-DD`. */
  readonly start: string;
  /** Timed: UTC instant. All-day: exclusive `YYYY-MM-DD` end. */
  readonly end: string;
  readonly location?: string;
}

export interface VerifiedScheduleEntry extends VerifiedCalendarEntry {
  readonly schedule: ScheduleEventFields;
}

export interface CalendarScheduleOptions {
  readonly title: string;
  readonly timeZone: string;
  readonly rangeStart: Date;
  /** Exclusive end of the range the tool read. */
  readonly rangeEnd: Date;
  /** False when the tool reported a truncated or partial read. */
  readonly complete: boolean;
  /** At least one calendar could not be read, so any event may be missing. */
  readonly unreadable?: boolean;
  /** The read stopped at its row limit although more events exist. */
  readonly cutOff?: boolean;
  /** Events the tool read but could not stage because they have no verified identity. */
  readonly omitted?: number;
}

export interface VoiceCalendarArchiveInput {
  readonly payload: Extract<NativeResultPayload, { kind: 'calendar' | 'calendar-schedule' }>;
  readonly exactIndexAlignment: boolean;
  readonly fallbackView: GeneratedView;
  /** Why a `calendar-schedule` is partial, in words Dan can read. */
  readonly incompleteReason?: string;
}

interface FallbackBlockSpec {
  readonly title: string;
  readonly summary: string;
  readonly sourceLabel: string;
  readonly view: GeneratedView;
  readonly incompleteReason?: string;
}

interface StoredCandidate {
  readonly dedupeKey: string;
  payload: NativeResultPayload;
  fallback?: FallbackBlockSpec;
  calendarTitle?: string;
  calendarSourceLabel?: string;
  calendarEntries?: VerifiedCalendarEntry[];
  scheduleEntries?: VerifiedScheduleEntry[];
  scheduleOptions?: CalendarScheduleOptions;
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
}

interface TurnEntry {
  at: number;
  readonly windowBindings: Map<string, WindowBinding>;
  readonly readOnlyCalendarKeys: Set<string>;
  readonly candidates: StoredCandidate[];
  voiceCalendarView?: VoiceCalendarViewRecord;
  charts?: WorkspaceChartState;
}

export interface NativeResultTurnContext {
  readonly ownerId: string;
  readonly turnId: string;
  readonly staged: StoredCandidate[];
  readonly deletedCalendarEvents: Array<{ readonly calendarId: string; readonly eventId: string }>;
  /** Set by whichever component attached a visual for Dan during this call, so the route can report it to the turn. */
  visual?: boolean;
  /** What this call attached is not the whole result: why, or '' when it does not say. */
  partialVisual?: string;
}

/** Active only inside verified, non-smoke, non-brain authenticated tool executions. */
export const nativeResultTurn = new AsyncLocalStorage<NativeResultTurnContext>();

/** Records that this tool call attached a visual for Dan (a Chat block, a staged native result or a live window). */
export function markTurnVisual(): void {
  const turn = nativeResultTurn.getStore();
  if (turn) turn.visual = true;
}

/** Records that the attached visual leaves something out, so typed Chat never lets it stand alone. */
export function markPartialVisual(reason = ''): void {
  const turn = nativeResultTurn.getStore();
  if (turn) turn.partialVisual = reason;
}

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
  kind: 'calendar' | 'calendar-schedule',
  summary: { readonly title: string; readonly sourceLabel?: string; readonly items: readonly CalendarFallbackItem[] } | undefined,
  eventCount: number,
  incompleteReason?: string,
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
  const shownText = listItems.slice(0, 3).map((item) => item.description ? `${item.title} (${item.description})` : item.title).join('; ');
  // A booking card displays its reason alongside this summary. Keep the summary useful on its own
  // without repeating the retry warning. Schedule summaries still need their specific coverage gap.
  const prefix = !incompleteReason ? '' : kind === 'calendar' ? 'Confirmed events include ' : incompleteReason + ' ';
  const summaryText = cleanText(prefix + shownText, 1_000) || title;
  return {
    title,
    summary: summaryText,
    sourceLabel,
    ...(incompleteReason ? { incompleteReason } : {}),
    view: {
      version: 1,
      title,
      renderer: 'list',
      data: { items: listItems },
      source: incompleteReason
        ? { id: 'now', status: 'partial', updatedAt: now, reason: incompleteReason }
        : { id: 'now', status: 'complete', updatedAt: now },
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
      'calendar',
      { title, sourceLabel, items: normalized.entries.map((entry) => entry.item) },
      normalized.entries.length,
      options.incompleteReason,
    ),
  });
}

/**
 * Typed intent a read tool accepts so the model can say Dan asked to see a result rather than be told one.
 * Omitted means a plain answer: the reply carries no block and no native result.
 */
export const presentInputSchema = {
  type: 'string',
  enum: ['visual'],
  description: 'Set to "visual" only when Dan asks to see or show his calendar as a view (for example a week at a glance). ' +
    'Omit it when a sentence answers the question, such as when his next meeting is or whether he is free.',
} as const;

export function wantsVisualPresentation(input: unknown): boolean {
  return isObject(input) && input.present === 'visual';
}

/** What the model is told about any visual attached to a reply (a Chat block, a staged native result or a live window): a fact, not an instruction. */
export const visualAnswerRule = 'It already shows the result.';

/** Tool-result note for a visual attached automatically from a verified result (a task card or a usage summary). */
export const visualAttachedNote = `A visual of this result is attached below your reply. ${visualAnswerRule}`;

/** Tool-result note that steers the model so the attached visual is not repeated in the reply or a second block. */
export const calendarVisualAttachedNote =
  'A calendar view of exactly these events is attached below your reply and Dan can act on each event there. ' +
  'Do not list, tabulate or restate the events, times or locations, and do not call show_in_chat or workspace_command for them.';

/**
 * Voice variant: the schedule is saved in Chat and nothing is promised on a screen. A phone that opened the list version of it
 * gets one of the three phone notes below, appended after the delivery is known.
 */
export const calendarVoiceVisualNote =
  'A calendar view of exactly these events is saved in Chat for Dan; it is not on a screen in this voice turn.';

/** Appended once the iPhone that asked confirmed the list version of the schedule (a phone cannot draw the schedule itself). */
export const calendarPhoneShownNote =
  'The same events are open as a list on Dan\'s iPhone now.';

/** Appended when the iPhone app definitely declined the view, so the answer carries what the screen would have shown. */
export const calendarPhoneRefusedNote =
  'Dan\'s iPhone declined to show the view, so it is not on his screen; it is still saved in Chat.';

/** Appended when it is not known whether the view reached the iPhone, so it is neither retried nor claimed. */
export const calendarPhoneUncertainNote =
  'It is not known whether the list reached Dan\'s iPhone; it is saved in Chat.';

const routeNotes = [visualAttachedNote, calendarPhoneShownNote, calendarPhoneRefusedNote, calendarPhoneUncertainNote];

/**
 * The route's sentence for a call without the notes it appends for the model. Those notes say what a screen showed or did not show;
 * they are never a result, so a read whose only words are a stock sentence plus a note still has nothing to tell Dan.
 */
export function withoutRouteNotes(confirmation: string): string {
  let rest = confirmation;
  for (let found = true; found;) {
    found = false;
    for (const note of routeNotes) {
      if (rest.endsWith(` ${note}`)) {
        rest = rest.slice(0, -note.length - 1);
        found = true;
      }
    }
  }
  return rest;
}

/** Plain words for why a schedule is partial. The wire carries only `complete` and this reason, never a second flag. */
export function scheduleGapReason(gaps: { readonly unreadable?: boolean; readonly cutOff?: boolean; readonly omitted?: number }): string {
  const omitted = gaps.omitted ?? 0;
  const parts = [
    ...(gaps.unreadable ? ['Some calendars could not be read, so events may be missing.'] : []),
    ...(gaps.cutOff ? ['More events exist than are shown.'] : []),
    ...(omitted > 0
      ? [`${omitted === 1 ? '1 event is' : `${omitted} events are`} not shown because ${omitted === 1 ? 'it' : 'they'} cannot be opened reliably.`]
      : []),
  ];
  return (parts.length > 0 ? parts.join(' ') : 'Some events may be missing.').slice(0, 200);
}

/** Tool-result note for a view that does not hold every event of the read, so the model never calls it the whole schedule. */
export function calendarPartialVisualNote(reason: string, hasUnlistedEvents: boolean): string {
  return `A calendar view is attached below your reply, but it is partial: ${reason} ` +
    'Never say a day, slot or the week is free or clear because of this view. Do not list, tabulate or restate the events it shows, ' +
    'and do not call show_in_chat or workspace_command for them. ' +
    (hasUnlistedEvents ? 'The events in notInView are not in the view and cannot be opened from it, so name them in text. ' : '') +
    'Say in one short sentence that the view is partial and why.';
}

/** Tool-result note when a view was asked for but nothing in the read could be attached to it. */
export const calendarNoVisualNote =
  'No calendar view was attached: none of these events can be opened reliably. Answer in text from the events in this result, ' +
  'say that no view is available, and do not call show_in_chat or workspace_command for them.';

function scheduleEventFrom(entry: VerifiedScheduleEntry): NativeResultScheduleEvent {
  const location = cleanText(entry.schedule.location, nativeResultLimits.maxScheduleLocationLength);
  return {
    eventId: entry.identity.eventId,
    calendarId: entry.identity.calendarId,
    readOnly: entry.identity.readOnly,
    title: cleanText(entry.schedule.title, nativeResultLimits.maxScheduleTitleLength) || '(No title)',
    allDay: entry.schedule.allDay,
    start: entry.schedule.start,
    end: entry.schedule.end,
    ...(location ? { location } : {}),
  };
}

/**
 * Builds the `calendar-schedule` payload and its static fallback list from verified entries. Duplicate identities
 * merge with `readOnly` failing closed, events beyond the wire limit or failing validation are dropped, and any loss
 * marks the result `complete: false`. Returns `null` when nothing valid remains.
 */
function buildSchedule(
  entries: readonly VerifiedScheduleEntry[],
  options: CalendarScheduleOptions,
): {
  readonly payload: Extract<NativeResultPayload, { kind: 'calendar-schedule' }>;
  readonly entries: VerifiedScheduleEntry[];
  readonly fallback: FallbackBlockSpec;
  /** The options with every cause of a gap folded in, so a rebuild after a deletion keeps the same truth. */
  readonly options: CalendarScheduleOptions;
} | null {
  if (!(options.rangeEnd.getTime() > options.rangeStart.getTime())) return null;
  const byKey = new Map<string, VerifiedScheduleEntry>();
  let dropped = 0;
  for (const entry of entries) {
    if (!isNativeResultCalendarEvent(entry.identity)) {
      dropped += 1;
      continue;
    }
    const key = calendarEventKey(entry.identity.calendarId, entry.identity.eventId);
    const existing = byKey.get(key);
    byKey.set(key, existing
      ? { ...existing, identity: { ...existing.identity, readOnly: existing.identity.readOnly || entry.identity.readOnly } }
      : entry);
  }
  const valid = [...byKey.values()].filter((entry) => {
    const ok = isNativeResultScheduleEvent(scheduleEventFrom(entry));
    if (!ok) dropped += 1;
    return ok;
  });
  const cutOff = options.cutOff === true || valid.length > nativeResultLimits.calendarEventsPerResult;
  const kept = valid.slice(0, nativeResultLimits.calendarEventsPerResult);
  if (kept.length === 0) return null;
  const omitted = (options.omitted ?? 0) + dropped;
  const complete = options.complete && options.unreadable !== true && !cutOff && omitted === 0;
  const resolved: CalendarScheduleOptions = {
    ...options,
    complete,
    cutOff,
    omitted,
  };
  const incompleteReason = complete ? undefined : scheduleGapReason(resolved);
  const payload: Extract<NativeResultPayload, { kind: 'calendar-schedule' }> = {
    kind: 'calendar-schedule',
    timeZone: options.timeZone,
    range: { start: options.rangeStart.toISOString(), end: options.rangeEnd.toISOString() },
    complete,
    events: kept.map(scheduleEventFrom),
  };
  if (!validPayload(payload)) return null;
  return {
    payload,
    entries: kept,
    options: resolved,
    fallback: calendarFallbackSpec(
      'calendar-schedule',
      { title: cleanText(options.title, 200) || 'Calendar', items: kept.map((entry) => entry.item) },
      kept.length,
      incompleteReason,
    ),
  };
}

/**
 * Stages one `calendar-schedule` visual for the active authenticated tool call (committed only on `outcome === 'ok'`).
 * Returns whether the staged view is complete and, if not, why, so the tool only tells the model a view is attached
 * when it really is and says truthfully what it lacks. `undefined` means nothing was staged.
 */
export function stageVerifiedCalendarSchedule(
  entries: readonly VerifiedScheduleEntry[],
  options: CalendarScheduleOptions,
): { readonly complete: boolean; readonly incompleteReason?: string } | undefined {
  const turn = nativeResultTurn.getStore();
  if (!turn || entries.length === 0) return undefined;
  const built = buildSchedule(entries, options);
  if (!built) return undefined;
  turn.staged.push({
    dedupeKey: `calendar-schedule:${options.timeZone}:${built.payload.range.start}:${built.payload.range.end}`,
    payload: built.payload,
    fallback: built.fallback,
    scheduleEntries: built.entries,
    scheduleOptions: built.options,
    exactIndexAlignment: true,
  });
  return {
    complete: built.payload.complete,
    ...(built.fallback.incompleteReason ? { incompleteReason: built.fallback.incompleteReason } : {}),
  };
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
    source: {
      label: spec.sourceLabel,
      issuedAt: now.toISOString(),
      ...(spec.incompleteReason ? { status: 'partial' as const, reason: spec.incompleteReason } : {}),
    },
    data: { view: spec.view },
  };
}

function normalizeAgendaLabel(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase()
    .replace(/^[-–—:·•|\s]+|[-–—:·•|\s]+$/gu, '')
    .replace(/\s+/gu, ' ');
}

function matchesArchivedAgendaTitle(candidate: string, archivedTitles: readonly string[]): boolean {
  const normalized = normalizeAgendaLabel(candidate);
  if (!normalized) return false;
  for (const archived of archivedTitles) {
    if (normalized === archived) return true;
    if (archived.length >= 3 && normalized.includes(archived)) {
      return true;
    }
  }
  return false;
}

/** True when a model-authored list or table mostly repeats the given normalized event titles. */
function viewRepeatsAgendaTitles(view: GeneratedView, titles: readonly string[]): boolean {
  if (titles.length === 0) return false;
  if (view.renderer === 'list') {
    const items = view.data.items;
    if (items.length === 0 || items.length > titles.length + 2) return false;
    let matched = 0;
    for (const item of items) {
      const titleMatched = matchesArchivedAgendaTitle(item.title, titles);
      const detailMatched = !titleMatched &&
        typeof item.description === 'string' &&
        matchesArchivedAgendaTitle(item.description, titles);
      if (titleMatched || detailMatched) matched += 1;
    }
    return matched > 0 && matched * 2 >= items.length;
  }
  if (view.renderer === 'table') {
    const rows = view.data.rows;
    if (rows.length === 0 || rows.length > titles.length + 2) return false;
    let matched = 0;
    for (const row of rows) {
      if (row.some((cell) => typeof cell === 'string' && matchesArchivedAgendaTitle(cell, titles))) matched += 1;
    }
    return matched > 0 && matched * 2 >= rows.length;
  }
  return false;
}

/** Extracts normalized calendar event titles from a calendar read tool result or fallback view for Voice deduplication. */
export function extractCalendarResultTitles(
  result: unknown,
  fallbackView?: GeneratedView,
): string[] | undefined {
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
      return titles;
    }
    if (isObject(result.event)) {
      push(result.event.subject ?? result.event.title);
      return titles;
    }
    if (result.event === null) {
      return [];
    }
  }
  if (titles.length > 0) return titles;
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

  /** Forecast references and presentation retries live only as long as this owner's verified turn. */
  chartsForTurn(ownerId: string, turnId: string): WorkspaceChartState {
    const entry = this.getOrCreate(ownerId, turnId, Date.now());
    return entry.charts ??= { forecasts: new Map(), commands: new Map() };
  }

  private enforceReadOnlyCalendarKeys(entry: TurnEntry, incoming: StoredCandidate): void {
    if (incoming.payload.kind !== 'calendar' && incoming.payload.kind !== 'calendar-schedule') return;
    const newlyReadOnly: string[] = [];
    for (const event of incoming.payload.events) {
      const key = calendarEventKey(event.calendarId, event.eventId);
      if (event.readOnly && !entry.readOnlyCalendarKeys.has(key)) {
        entry.readOnlyCalendarKeys.add(key);
        newlyReadOnly.push(key);
      }
    }
    const upgrade = (candidate: StoredCandidate) => {
      if (candidate.payload.kind === 'calendar-schedule') {
        let scheduleChanged = false;
        const events = candidate.payload.events.map((event) => {
          if (!event.readOnly && entry.readOnlyCalendarKeys.has(calendarEventKey(event.calendarId, event.eventId))) {
            scheduleChanged = true;
            return { ...event, readOnly: true };
          }
          return event;
        });
        if (!scheduleChanged) return;
        candidate.payload = { ...candidate.payload, events };
        if (candidate.scheduleEntries) {
          candidate.scheduleEntries = candidate.scheduleEntries.map((item, index) => ({
            ...item,
            identity: { eventId: events[index]!.eventId, calendarId: events[index]!.calendarId, readOnly: events[index]!.readOnly },
          }));
        }
        return;
      }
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
    if (incoming.payload.kind === 'calendar' || incoming.payload.kind === 'calendar-schedule') {
      this.enforceReadOnlyCalendarKeys(entry, incoming);
      if (incoming.payload.kind === 'calendar-schedule') {
        const index = entry.candidates.findIndex((candidate) => candidate.dedupeKey === incoming.dedupeKey);
        if (index >= 0) entry.candidates.splice(index, 1);
      }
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
      if (candidate.payload.kind === 'calendar-schedule' && candidate.scheduleEntries && candidate.scheduleOptions) {
        const remainingSchedule = candidate.scheduleEntries.filter(
          (item) => !removed.has(calendarEventKey(item.identity.calendarId, item.identity.eventId)),
        );
        if (remainingSchedule.length === candidate.scheduleEntries.length) continue;
        pruned = true;
        const rebuilt = remainingSchedule.length > 0 ? buildSchedule(remainingSchedule, candidate.scheduleOptions) : null;
        if (!rebuilt) {
          entry.candidates.splice(index, 1);
        } else {
          candidate.payload = rebuilt.payload;
          candidate.fallback = rebuilt.fallback;
          candidate.scheduleEntries = rebuilt.entries;
        }
        continue;
      }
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
            'calendar',
            {
              title: candidate.calendarTitle ?? 'Calendar',
              ...(candidate.calendarSourceLabel ? { sourceLabel: candidate.calendarSourceLabel } : {}),
              items: remainingEntries.map((item) => item.item),
            },
            remainingEntries.length,
            candidate.fallback?.incompleteReason,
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
      (candidate): candidate is StoredCandidate & { payload: VoiceCalendarArchiveInput['payload'] } =>
        (candidate.payload.kind === 'calendar' || candidate.payload.kind === 'calendar-schedule') &&
        validPayload(candidate.payload) && candidate.fallback !== undefined,
    );
    if (lastStagedCalendar?.fallback) {
      calendarResult = {
        payload: lastStagedCalendar.payload,
        exactIndexAlignment: lastStagedCalendar.exactIndexAlignment === true,
        fallbackView: lastStagedCalendar.fallback.view,
        ...(lastStagedCalendar.fallback.incompleteReason ? { incompleteReason: lastStagedCalendar.fallback.incompleteReason } : {}),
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
   * model-authored list/table for the same returned event subjects in the same turn can be suppressed without collapsing distinct views.
   */
  recordVoiceCalendarView(
    ownerId: string,
    turnId: string,
    viewId: string,
    titles: readonly string[],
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
    };
  }

  /**
   * Returns the server-owned Voice Calendar `viewId` if `view` targets or duplicates the same returned calendar events
   * already presented and archived in this exact Voice turn; otherwise returns `undefined` so distinct results are preserved.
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
    return viewRepeatsAgendaTitles(view, archived.titles) ? archived.viewId : undefined;
  }

  /**
   * Takes and clears all verified candidates for `(ownerId, turnId)` and links them ONLY to proven
   * server-owned blocks (explicit bound windows or server-generated trusted fallback views).
   * Model-authored blocks are never linked heuristically; the only change to them is dropping a text list or table
   * that repeats the events of a staged calendar visual.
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
    const scheduleTitles = entry.candidates.flatMap((candidate) =>
      candidate.payload.kind === 'calendar-schedule'
        ? (candidate.scheduleEntries ?? []).map((item) => normalizeAgendaLabel(item.schedule.title)).filter(Boolean)
        : []);
    if (scheduleTitles.length > 0) {
      // The calendar visual is the one presentation of these events; a model-authored text list or table of the
      // same events would repeat it. Blocks Jarvis itself bound to a window are never touched.
      for (let index = finalBlocks.length - 1; index >= 0; index--) {
        const block = finalBlocks[index]!;
        if (block.type !== 'view' || (block.windowId && entry.windowBindings.has(block.windowId))) continue;
        if (!('view' in block.data)) continue;
        if (viewRepeatsAgendaTitles(block.data.view, scheduleTitles)) finalBlocks.splice(index, 1);
      }
    }
    const results: NativeResult[] = [];
    const usedBlockIds = new Set<string>();
    // A verified result gets one visual. A task card the model wrote for a task Jarvis already staged repeats it (same task id).
    const stagedTaskIds = new Set(entry.candidates.flatMap((candidate) =>
      candidate.payload.kind === 'task' ? [candidate.payload.taskId] : []));
    if (stagedTaskIds.size > 0) {
      for (let index = finalBlocks.length - 1; index >= 0; index--) {
        const block = finalBlocks[index]!;
        if (block.type !== 'view' || (block.windowId && entry.windowBindings.has(block.windowId)) || !('view' in block.data)) continue;
        const view = block.data.view;
        if (view.renderer === 'task-card' && stagedTaskIds.has(view.data.id)) finalBlocks.splice(index, 1);
      }
    }
    // A chart the model drew is the usage visual Dan asked for; the staged totals card would be a second one.
    const modelChartAttached = finalBlocks.some((block) => block.type === 'chart');
    const validationOptions = input.app ? generatedViewValidationOptions(input.app) : {};
    const isSchedule = (candidate: (typeof entry.candidates)[number]) => candidate.payload.kind === 'calendar-schedule';
    // The visual Dan asked to see is never the one to give way to the caps below.
    const reservedForSchedules = entry.candidates.filter((candidate) => isSchedule(candidate) && candidate.fallback).length;

    // 1. Bind explicit server-owned windows (e.g. `health_show` workouts) only when the exact delivered
    //    block data is still present and eligible (never after replacement by another view/HTML/image).
    for (const block of finalBlocks) {
      if (results.length >= nativeResultLimits.resultsPerMessage - reservedForSchedules) break;
      if (block.type !== 'view' || !block.windowId || usedBlockIds.has(block.id)) continue;
      const binding = entry.windowBindings.get(block.windowId);
      if (!binding || binding.boundBlockData !== block.data || !validPayload(binding.payload)) continue;
      if (!isEligibleServerWindow(binding.sourceView, block, binding.payload)) continue;
      usedBlockIds.add(block.id);
      results.push({ version: nativeResultVersion, blockId: block.id, ...binding.payload });
    }

    // 2. Append trusted server-owned fallback views for remaining verified tool candidates without
    //    heuristically attaching them to model-authored blocks. A schedule goes first, and when the reply already
    //    holds the most blocks it replaces the newest model-authored view block rather than vanishing silently.
    const ordered = [...entry.candidates.filter(isSchedule), ...entry.candidates.filter((candidate) => !isSchedule(candidate))];
    for (const candidate of ordered) {
      if (results.length >= nativeResultLimits.resultsPerMessage) break;
      if (!validPayload(candidate.payload) || !candidate.fallback) continue;
      if (modelChartAttached && candidate.payload.kind === 'cost') continue;
      if (finalBlocks.length >= chatBlockLimits.blocksPerMessage && isSchedule(candidate)) {
        // The newest model-authored view goes first, then the newest forecast or chart. A bound window, a map and
        // a block already linked to a native result are Jarvis's own and never give way.
        for (const tier of [(block: ChatBlock) => block.type === 'view', (block: ChatBlock) => block.type !== 'view']) {
          let evictable = finalBlocks.length - 1;
          while (evictable >= 0) {
            const block = finalBlocks[evictable]!;
            const modelOwned = (block.type === 'forecast' || block.type === 'chart' ||
              (block.type === 'view' && !block.windowId && 'view' in block.data && block.data.view.renderer !== 'map')) &&
              !usedBlockIds.has(block.id);
            if (modelOwned && tier(block)) break;
            evictable--;
          }
          if (evictable >= 0) {
            finalBlocks.splice(evictable, 1);
            break;
          }
        }
      }
      if (finalBlocks.length >= chatBlockLimits.blocksPerMessage) {
        // Every block is one of Jarvis's own, which never give way. Say so in the log, since the reply text is already sent.
        if (isSchedule(candidate)) input.app?.log?.warn({ blocks: finalBlocks.length }, 'native_results.schedule_not_attached_block_cap');
        continue;
      }
      const fallbackBlock = buildFallbackBlock(candidate.fallback, now);
      if (isChatBlock(fallbackBlock, validationOptions)) {
        finalBlocks.push(fallbackBlock);
        usedBlockIds.add(fallbackBlock.id);
        results.push({ version: nativeResultVersion, blockId: fallbackBlock.id, ...candidate.payload });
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
