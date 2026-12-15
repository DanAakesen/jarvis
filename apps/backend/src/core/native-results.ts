import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  chatBlockLimits,
  filterNativeResultsForBlocks,
  isChatBlock,
  isNativeResult,
  isNativeResultCalendarEvent,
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

export interface CalendarFallbackSummary {
  readonly title: string;
  readonly sourceLabel?: string;
  readonly items: readonly CalendarFallbackItem[];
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
}

interface TurnEntry {
  at: number;
  readonly windowBindings: Map<string, NativeResultPayload>;
  readonly candidates: StoredCandidate[];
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

function dedupeCalendarEvents(events: readonly NativeResultCalendarEvent[]): NativeResultCalendarEvent[] {
  const byKey = new Map<string, NativeResultCalendarEvent>();
  for (const event of events) {
    if (!isNativeResultCalendarEvent(event)) continue;
    const key = `${event.calendarId}\0${event.eventId}`;
    byKey.set(key, { eventId: event.eventId, calendarId: event.calendarId, readOnly: event.readOnly });
    if (byKey.size >= nativeResultLimits.calendarEventsPerResult) break;
  }
  return [...byKey.values()];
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

function calendarFallbackSpec(summary: CalendarFallbackSummary | undefined, eventCount: number): FallbackBlockSpec {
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

/** Stages verified calendar events for the active authenticated tool call (committed only on `outcome === 'ok'`). */
export function stageVerifiedCalendarEvents(
  events: readonly NativeResultCalendarEvent[],
  summary?: CalendarFallbackSummary,
): void {
  const turn = nativeResultTurn.getStore();
  if (!turn) return;
  const valid = dedupeCalendarEvents(events);
  if (valid.length === 0) return;
  turn.staged.push({
    dedupeKey: 'calendar',
    payload: { kind: 'calendar', events: valid },
    fallback: calendarFallbackSpec(summary, valid.length),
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

function viewCompatibilityRank(kind: NativeResultPayload['kind'], renderer: string): number {
  if (blockedRenderers.has(renderer)) return -1;
  switch (kind) {
    case 'task': {
      const order = ['task-card', 'detail', 'status', 'list'];
      return order.indexOf(renderer);
    }
    case 'calendar': {
      const order = ['list', 'timeline', 'table', 'detail', 'status'];
      return order.indexOf(renderer);
    }
    case 'cost': {
      const order = ['detail', 'table', 'status', 'list'];
      return order.indexOf(renderer);
    }
    case 'training':
      return -1;
  }
}

function blockCompatibilityRank(kind: NativeResultPayload['kind'], block: ChatBlock): number {
  if (block.type === 'forecast' || block.type === 'chart') return -1;
  if (!('view' in block.data)) return -1;
  const view = block.data.view;
  const windowId = block.type === 'view' ? block.windowId : undefined;
  if (windowId?.startsWith('health-') || windowId?.startsWith('daily-')) return -1;
  if (kind === 'cost') {
    if (view.source.id === 'usage') {
      if (blockedRenderers.has(view.renderer)) return -1;
      return view.renderer === 'chart' ? 0 : 1;
    }
    if (windowId?.startsWith('google-')) return -1;
    const rank = viewCompatibilityRank('cost', view.renderer);
    return rank < 0 ? -1 : rank + 2;
  }
  if (view.source.id === 'usage') return -1;
  if (kind === 'task' && windowId?.startsWith('google-')) return -1;
  const rank = viewCompatibilityRank(kind, view.renderer);
  if (rank < 0) return -1;
  if (kind === 'calendar' && windowId?.startsWith('google-')) return 0;
  return rank + 1;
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
      entry = { at: now, windowBindings: new Map(), candidates: [] };
      this.turns.set(key, entry);
    } else {
      entry.at = now;
    }
    return entry;
  }

  private upsertCandidate(entry: TurnEntry, incoming: StoredCandidate): void {
    if (!validPayload(incoming.payload)) return;
    const existing = entry.candidates.find((candidate) => candidate.dedupeKey === incoming.dedupeKey);
    if (!existing) {
      entry.candidates.push(incoming);
      return;
    }
    if (existing.payload.kind === 'calendar' && incoming.payload.kind === 'calendar') {
      const merged = dedupeCalendarEvents([...existing.payload.events, ...incoming.payload.events]);
      if (merged.length > 0) {
        existing.payload = { kind: 'calendar', events: merged };
        if (incoming.fallback) existing.fallback = incoming.fallback;
      }
      return;
    }
    existing.payload = incoming.payload;
    if (incoming.fallback) existing.fallback = incoming.fallback;
  }

  private removeDeletedCalendarEvents(
    entry: TurnEntry,
    deleted: readonly { readonly calendarId: string; readonly eventId: string }[],
  ): { readonly pruned: boolean; readonly remaining?: StoredCandidate } {
    if (deleted.length === 0) return { pruned: false };
    const removed = new Set(deleted.map((item) => `${item.calendarId}\0${item.eventId}`));
    let pruned = false;
    let remainingCalendar: StoredCandidate | undefined;
    for (let index = entry.candidates.length - 1; index >= 0; index--) {
      const candidate = entry.candidates[index]!;
      if (candidate.payload.kind !== 'calendar') continue;
      const remaining = candidate.payload.events.filter((event) => !removed.has(`${event.calendarId}\0${event.eventId}`));
      if (remaining.length !== candidate.payload.events.length) {
        pruned = true;
      }
      if (remaining.length === 0) {
        entry.candidates.splice(index, 1);
      } else {
        candidate.payload = { kind: 'calendar', events: remaining };
        remainingCalendar = candidate;
      }
    }
    return { pruned, ...(remainingCalendar ? { remaining: remainingCalendar } : {}) };
  }

  /** Binds a verified payload directly to an exact `windowId`/`viewId` created by a trusted tool (e.g. `health_show`). */
  bindWindow(ownerId: string, turnId: string, windowId: string, payload: NativeResultPayload, now = Date.now()): void {
    if (!ownerId || !turnId || !windowId || !validPayload(payload)) return;
    const entry = this.getOrCreate(ownerId, turnId, now);
    entry.windowBindings.set(windowId, payload);
  }

  clearWindow(ownerId: string, turnId: string, windowId: string): void {
    const entry = this.turns.get(this.key(ownerId, turnId));
    entry?.windowBindings.delete(windowId);
  }

  /** Reads an explicit verified payload bound to a `windowId` in this exact turn. */
  forWindow(ownerId: string, turnId: string, windowId: string, now = Date.now()): NativeResultPayload | undefined {
    this.prune(now);
    const entry = this.turns.get(this.key(ownerId, turnId));
    const payload = entry?.windowBindings.get(windowId);
    return payload && validPayload(payload) ? payload : undefined;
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
  }): { readonly voiceArchive?: { readonly viewId: string; readonly view: GeneratedView; readonly payload: NativeResultPayload | null } } {
    if (!input.ownerId || !input.turnId) return {};
    const derived = taskCandidate(input.toolName, input.result) ??
      usageCandidate(input.toolName, input.toolInput, input.result);
    const staged = input.staged ?? [];
    const deleted = input.deletedCalendarEvents ?? [];
    if (!derived && staged.length === 0 && deleted.length === 0) return {};
    const entry = this.getOrCreate(input.ownerId, input.turnId, input.now ?? Date.now());
    const deletion = this.removeDeletedCalendarEvents(entry, deleted);
    for (const candidate of staged) this.upsertCandidate(entry, candidate);
    if (derived) this.upsertCandidate(entry, derived);
    const archived = derived ?? (staged.length > 0 ? entry.candidates.find((c) => c.dedupeKey === staged.at(-1)!.dedupeKey) : undefined);
    if (archived?.fallback && validPayload(archived.payload)) {
      const viewId = archived.payload.kind === 'calendar'
        ? `google-${input.turnId}`
        : `native-${archived.dedupeKey}`;
      return {
        voiceArchive: {
          viewId,
          view: archived.fallback.view,
          payload: archived.payload,
        },
      };
    }
    if (deletion.pruned) {
      if (deletion.remaining?.fallback && validPayload(deletion.remaining.payload)) {
        return {
          voiceArchive: {
            viewId: `google-${input.turnId}`,
            view: deletion.remaining.fallback.view,
            payload: deletion.remaining.payload,
          },
        };
      }
      return {
        voiceArchive: {
          viewId: `google-${input.turnId}`,
          view: calendarFallbackSpec({ title: 'Calendar updated', items: [{ title: 'Calendar event deleted' }] }, 0).view,
          payload: null,
        },
      };
    }
    return {};
  }

  /** Returns the verified calendar payload recorded in this exact `(ownerId, turnId)`, if any. */
  calendarForTurn(ownerId: string, turnId: string, now = Date.now()): Extract<NativeResultPayload, { kind: 'calendar' }> | undefined {
    this.prune(now);
    const entry = this.turns.get(this.key(ownerId, turnId));
    const match = entry?.candidates.find(
      (candidate): candidate is StoredCandidate & { payload: Extract<NativeResultPayload, { kind: 'calendar' }> } =>
        candidate.payload.kind === 'calendar' && validPayload(candidate.payload),
    );
    return match?.payload;
  }

  /** Resolves the verified payload explicitly bound to a trusted Voice window (`viewId`, `view`) in this exact turn. */
  resolveVoiceWindow(
    ownerId: string,
    turnId: string,
    viewId: string,
    view: GeneratedView,
    now = Date.now(),
  ): NativeResultPayload | undefined {
    this.prune(now);
    const entry = this.turns.get(this.key(ownerId, turnId));
    const explicit = entry?.windowBindings.get(viewId);
    if (!explicit || !validPayload(explicit)) return undefined;
    if (explicit.kind === 'training') return explicit;
    if (blockedRenderers.has(view.renderer) || viewCompatibilityRank(explicit.kind, view.renderer) < 0) {
      entry!.windowBindings.delete(viewId);
      return undefined;
    }
    return explicit;
  }

  /**
   * Takes and clears all verified candidates for `(ownerId, turnId)` and links them to eligible
   * same-message blocks. Reuses existing compatible blocks without duplicating them, skips unrelated
   * or specialized blocks, and appends clean `GeneratedView` v1 fallbacks in Chat when needed.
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

    // 1. Bind explicit window-scoped verified results (e.g. `health_show` workouts) to their exact block.
    for (const block of finalBlocks) {
      if (results.length >= nativeResultLimits.resultsPerMessage) break;
      if (block.type !== 'view' || !block.windowId || usedBlockIds.has(block.id)) continue;
      const payload = entry.windowBindings.get(block.windowId);
      if (!payload || !validPayload(payload)) continue;
      usedBlockIds.add(block.id);
      results.push({ version: nativeResultVersion, blockId: block.id, ...payload });
    }

    // 2. Match remaining verified tool candidates to existing compatible blocks, or append a clean fallback view.
    for (const candidate of entry.candidates) {
      if (results.length >= nativeResultLimits.resultsPerMessage) break;
      if (!validPayload(candidate.payload)) continue;

      let bestBlock: ChatBlock | undefined;
      let bestRank = Number.POSITIVE_INFINITY;
      for (const block of finalBlocks) {
        if (usedBlockIds.has(block.id)) continue;
        const rank = blockCompatibilityRank(candidate.payload.kind, block);
        if (rank >= 0 && rank < bestRank) {
          bestRank = rank;
          bestBlock = block;
        }
      }

      if (bestBlock) {
        usedBlockIds.add(bestBlock.id);
        results.push({ version: nativeResultVersion, blockId: bestBlock.id, ...candidate.payload });
        continue;
      }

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
