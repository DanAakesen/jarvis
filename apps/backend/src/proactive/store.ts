import { currentPiWorker } from './worker-context.js';
import { updateFeeds } from './source-priority.js';
import { backgroundTurnAllowance } from '@jarvis/contracts';
import { randomUUID } from 'node:crypto';
import { briefingSlotAliases, copenhagenDayStart, effectiveProactiveSchedule, isDefaultProactiveSchedule } from './time.js';
import {
  effectiveDailyOutreachLimit,
  effectiveDailyXWatchChecksLimit,
  proactiveSettingsRevision,
  ProactiveSettingsConflictError,
} from './preferences.js';
import {
  findingCategories, RELEASED_RUN_REASON, RUN_LEASE_MS, sourceIds, type FindingCategory, type Item, type ProactiveSchedule,
  type ProactiveSettings, type RunSummary, type SourceId, type SourceStatus, type SuggestionScope,
  type SuggestionScopePreference,
} from './types.js';
import { findingAllowed, itemAllowed } from './policy.js';
import { wakeLogEntry, type WakeFacts, type WakeLogEntry } from './wake-log.js';
import { createMemoryPriorityPolicyStore, type PriorityPolicyStore } from './events/priority/policy.js';

export const DEFAULT_NEWS_FEEDS = [
  'https://github.blog/changelog/feed/',
  'https://openai.com/news/rss.xml',
] as const;

export const sourceLabels: Record<SourceId, string> = {
  todos: 'Todo list',
  calendar: 'Calendar',
  mail: 'Mail',
  weather: 'Weather',
  factory: 'Factory',
  news: 'News',
  travel: 'Travel',
  x: 'X',
  health: 'Health and training',
  nutrition: 'Nutrition',
  notes: 'Notes',
  memory: 'Memory',
  location: 'Location',
};

export function defaultProactiveSettings(): ProactiveSettings {
  return {
    paused: false,
    monthlyBudgetDkk: 100,
    backgroundTurnsPerDay: backgroundTurnAllowance.defaultValue,
    sources: {
      todos: true,
      calendar: true,
      mail: true,
      weather: true,
      factory: true,
      news: true,
      travel: true,
      x: false,
      health: true,
      nutrition: true,
      notes: true,
      memory: true,
      location: true,
    },
    categories: Object.fromEntries(findingCategories.map((category) => [category, true])) as Record<FindingCategory, boolean>,
    suggestionScope: 'all',
    newsFeeds: [...DEFAULT_NEWS_FEEDS],
  };
}

export type ProactiveSchedulePatch = Partial<Pick<ProactiveSchedule, 'briefingTimes' | 'digestTimes'>>;

export type ProactiveSettingsPatch = Partial<Pick<ProactiveSettings,
  'paused' | 'monthlyBudgetDkk' | 'backgroundTurnsPerDay' | 'dailyOutreachLimit' | 'dailyXWatchChecksLimit' |
  'newsFeeds' | 'newsFeedItems' | 'brainInstructions' | 'repositoryEvents'
>> & {
  sources?: Partial<Record<SourceId, boolean>>;
  categories?: Partial<Record<FindingCategory, boolean>>;
  suggestionScope?: SuggestionScopePreference;
  schedule?: ProactiveSchedulePatch;
};
export type FeedbackAction = 'seen' | 'dismiss' | 'snooze' | 'useful' | 'wrong' | 'fewer' | 'undo_fewer';
export type FeedbackGuard = Pick<Item, 'state' | 'snoozedUntil' | 'feedback' | 'title' | 'body' | 'dueAt' | 'urgency'>;
export interface FindingInput {
  /** Set by the reminder ticker for an occurrence that is due for delivery. */
  shareReminderInChat?: true;
  /** The Chat line in place of `Reminder: <title>`; an event alert that was not delivered says so (#2413). */
  reminderChatText?: string;
  dedupeKey: string;
  /** Reuse a pre-upgrade Inbox card whose key ended in its Copenhagen review date. */
  adoptDatedInboxKey?: true;
  title: string;
  body: string;
  category: NonNullable<Item['category']>;
  suggestionScope?: SuggestionScope;
  ownerRequested?: boolean;
  relatedCategories?: FindingCategory[];
  urgency: Item['urgency'];
  dueAt: string | null;
  evidence: Item['evidence'];
  runId: string | null;
  eventStartAt?: string | null;
  eventEndAt?: string | null;
}

export interface FindingWriteGuard {
  runId: string;
  generation: number;
  signal: AbortSignal;
  check: () => void;
  now: () => Date;
}

export interface ProactiveSettingsStore {
  /** `signal` cancels a read that no longer has a caller; one still waiting for a database connection is never sent. */
  read(signal?: AbortSignal): Promise<ProactiveSettings>;
  patch(patch: ProactiveSettingsPatch, expectedRevision?: string): Promise<ProactiveSettings>;
  subscribePreferencesChanged(listener: () => void): () => void;
}
export interface ProactiveItemsStore {
  list(state: 'new' | 'seen' | 'open' | 'earlier' | 'all' | 'fewer' | 'asked_in_chat', limit: number, now: Date): Promise<Item[]>;
  get(id: string, markLoaded?: boolean): Promise<Item | undefined>;
  getMany(ids: readonly string[]): Promise<Pick<Item, 'id' | 'state'>[]>;
  /** Every finding whose snooze is still running, regardless of any list page size. Ids only. */
  snoozedIds(now: Date): Promise<string[]>;
  applyFeedback(id: string, action: FeedbackAction, snoozeUntil?: string, expected?: FeedbackGuard): Promise<Item | undefined>;
  upsertFinding(input: FindingInput, guard?: FindingWriteGuard): Promise<Item>;
  markTodoAdded(itemIds: readonly string[]): Promise<void>;
  renameEvidenceTaskPaths?(moves: readonly { readonly from: string; readonly to: string }[]): Promise<number>;
}
export interface ProactiveRunsStore {
  /** All active PI work, including reflection and the Inbox tail that outlives a scheduled run. */
  /** Synchronous fence for the memory store. SQL checks the same token under lock before commit. */
  ownsWorker?(token: string, now: Date): boolean;
  acquireWorker(token: string, now: Date): Promise<boolean>;
  renewWorker(token: string, now: Date): Promise<boolean>;
  releaseWorker(token: string): Promise<void>;
  workerBusy(now: Date): Promise<boolean>;
  claim(input: { trigger: RunSummary['trigger']; slot: string | null; now: Date; preparing?: boolean }): Promise<{ run: RunSummary; generation: number } | null>;
  /** Commits the boundary after which a crash must not automatically replay the work. */
  beginWake(id: string, generation: number, now: Date): Promise<boolean>;
  /** Extends a live lease only. An expired run counts as finished everywhere, so its holder cannot revive it. */
  heartbeat(id: string, generation: number, now: Date): Promise<boolean>;
  /** Read back a scheduled claim after losing a heartbeat response. */
  ownsRun(id: string, generation: number, now: Date): Promise<boolean>;
  /**
   * Ends a running claim. `done` once the lease has run out is stored as `failed`/`claim_lost` and returns false.
   * `freeReclaimed`: the run did nothing, so its release also lands after another process closed the run-out lease.
   */
  finish(id: string, generation: number, status: Exclude<RunSummary['status'], 'running'>, reason: string | null, findingCount: number, finishedAt: Date, freeReclaimed?: boolean, review?: boolean): Promise<boolean>;
  takeReview(token: string, runId?: string): Promise<{ runId: string; trigger: RunSummary['trigger'] } | undefined>;
  finishReview(token: string, runId: string, deferred: boolean): Promise<void>;
  latest(): Promise<RunSummary | null>;
  running(now: Date): Promise<RunSummary | null>;
  list(limit: number): Promise<RunSummary[]>;
  countManualSince(since: Date): Promise<number>;
  /** Fails runs whose lease has expired; a run another process is still holding stays with it. */
  markInterruptedOnStartup(now?: Date): Promise<number>;
}
export interface ProactiveSourceStatusStore {
  list(signal?: AbortSignal): Promise<SourceStatus[]>;
  upsert(status: SourceStatus, xStreamHolder?: string): Promise<void>;
}
export type ProactiveSpendKind = 'turn' | 'scoring' | 'rehearsal' | 'home';
export interface StandaloneSpend {
  runId: string; month: string; kind: 'scoring' | 'rehearsal' | 'turn'; createdAt: Date;
  amount: number; limit: number;
}
export interface ProactiveSpendStore {
  /** Scoring, rehearsal and Inbox calls have no live batch. A top-up replaces the same run's hold. */
  reserveSpend?(input: StandaloneSpend): Promise<boolean>;
  releaseSpend?(runId: string): Promise<void>;
  recoverSpend?(): Promise<void>;
  rehearsalTotals?(ids: readonly string[]): Promise<{ costDkk: number; capAccountedDkk: number; heldDkk: number; holds: number }>;
  /** A call without a kind is a model turn. Scoring, rehearsal and Home spend are stored with their own kind but count toward the same monthly cap; only turns and scoring count against the daily wake allowance. */
  record(input: {
    cache?: import('../core/usage-pricing.js').InputCache;
    judgmentCache?: import('../core/usage-pricing.js').InputCache | undefined;
    estimatedInput?: boolean;
    runId: string; month: string; inputTokens: number; outputTokens: number; estimatedDkk: number; createdAt: Date;
    /** Total cap charge, including any unpriced usage reserve. Never add this to estimatedDkk. */
    capAccountedDkk?: number;
    kind?: ProactiveSpendKind;
    wake?: WakeFacts;
  }): Promise<void>;
  /**
   * Everything spent in the month, whatever its kind. This is the figure the monthly cap is checked against. The
   * `reported` view is observed spend only: it leaves out Home's zero-token holds, which still count toward the cap.
   */
  monthTotal(month: string, view?: 'reported'): Promise<number>;
  /** The part of the month's spend that one kind accounts for. */
  monthTotalOfKind(month: string, kind: ProactiveSpendKind): Promise<number>;
  /**
   * The figures the daily allowance needs: everything spent in the month before `dayStart`, and what wakes and scoring spent
   * since then. Rehearsal spend counts toward the month but not toward the day.
   */
  dayTotals(month: string, dayStart: Date): Promise<{ readonly beforeDay: number; readonly day: number; readonly reportedDay?: number }>;
}
export interface ProactiveStore {
  recentWakes(limit: number): Promise<WakeLogEntry[]>;
  settings: ProactiveSettingsStore;
  items: ProactiveItemsStore;
  runs: ProactiveRunsStore;
  sources: ProactiveSourceStatusStore;
  spend: ProactiveSpendStore;
  /** Read-only operational settings for event screening. */
  priorities: PriorityPolicyStore;
}

function copyItem(item: Item): Item {
  return {
    ...item,
    evidence: item.evidence.map((fact) => ({ ...fact })),
    ...(item.relatedCategories === undefined ? {} : { relatedCategories: [...item.relatedCategories] }),
  };
}

/** A run that was released before doing anything: it keeps its slot open and uses no manual allowance. */
export function isReleased(run: RunSummary) {
  return run.status === 'skipped' && run.reason === RELEASED_RUN_REASON;
}

function runSummary(run: RunSummary & { generation: number; leaseUntil: number }): RunSummary {
  return {
    id: run.id,
    trigger: run.trigger,
    slot: run.slot,
    status: run.status,
    reason: run.status === 'running' ? null : run.reason,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    findingCount: run.findingCount,
  };
}

export function createMemoryProactiveStore(
  ownerObjectId: string = randomUUID(),
  current: () => Date = () => new Date(),
): ProactiveStore {
  void ownerObjectId;
  let settings = defaultProactiveSettings();
  const preferenceListeners = new Set<() => void>();
  const items = new Map<string, Item>();
  const findings = new Map<string, string>();
  const materials = new Map<string, string>();
  let worker: { token: string; until: number } | undefined;
  const runs: (RunSummary & { generation: number; leaseUntil: number; review?: { deferrals: number; token?: string } })[] = [];
  const sources = new Map<SourceId, SourceStatus>();
  const holds = new Map<string, StandaloneSpend>();
  const spend: {
    capAccountedDkk: number; month: string; estimatedDkk: number; runId: string; kind: ProactiveSpendKind; createdAt: Date;
    /** A Home reservation held for an unknown outcome: it counts toward the cap but is not observed spend. */
    hold: boolean;
  }[] = [];
  // Mirrors the SQL row mapper: a stored allowance above the contract maximum is read as the maximum.
  const copySchedule = (schedule: ProactiveSchedule | undefined): ProactiveSchedule | undefined =>
    schedule && !isDefaultProactiveSchedule(schedule)
      ? { briefingTimes: { ...schedule.briefingTimes }, digestTimes: [...schedule.digestTimes] }
      : undefined;
  const clamped = (): ProactiveSettings => {
    const schedule = copySchedule(settings.schedule);
    return {
      ...settings, sources: { ...settings.sources }, categories: { ...settings.categories },
      ...(settings.newsFeedItems ? updateFeeds(settings, {}) : { newsFeeds: [...settings.newsFeeds] }),
      ...(schedule ? { schedule } : {}),
      ...(settings.dailyOutreachLimit === undefined ? {} : { dailyOutreachLimit: effectiveDailyOutreachLimit(settings) }),
      ...(settings.dailyXWatchChecksLimit === undefined ? {} : { dailyXWatchChecksLimit: effectiveDailyXWatchChecksLimit(settings) }),
      backgroundTurnsPerDay: Math.min(settings.backgroundTurnsPerDay, backgroundTurnAllowance.maximum),
    };
  };

  const wakes: WakeLogEntry[] = [];
  return {
    async recentWakes(limit) { return wakes.slice(0, limit); },
    settings: {
      async read() {
        return clamped();
      },
      async patch(patch, expectedRevision) {
        if (expectedRevision !== undefined && proactiveSettingsRevision(clamped()) !== expectedRevision) {
          throw new ProactiveSettingsConflictError();
        }
        const previousCategories = { ...settings.categories };
        const previousScope = settings.suggestionScope;
        const previousPaused = settings.paused;
        const previousTurns = clamped().backgroundTurnsPerDay;
        const previousOutreachLimit = effectiveDailyOutreachLimit(settings);
        const previousXWatchLimit = effectiveDailyXWatchChecksLimit(settings);
        const previousSources = { ...settings.sources };
        const previousRepositoryEvents = settings.repositoryEvents === true;
        const previousSchedule = JSON.stringify(effectiveProactiveSchedule(settings.schedule));
        const currentEffectiveSchedule = effectiveProactiveSchedule(settings.schedule);
        const nextSchedule = patch.schedule === undefined
          ? copySchedule(settings.schedule)
          : copySchedule(effectiveProactiveSchedule({
            briefingTimes: patch.schedule.briefingTimes ?? currentEffectiveSchedule.briefingTimes,
            digestTimes: patch.schedule.digestTimes ?? currentEffectiveSchedule.digestTimes,
          }));
        const { schedule: _ignoredSchedule, ...restPatch } = patch;
        void _ignoredSchedule;
        settings = {
          ...settings,
          ...restPatch,
          sources: { ...settings.sources, ...patch.sources },
          categories: { ...settings.categories, ...patch.categories },
          ...updateFeeds(settings, patch),
          ...(nextSchedule ? { schedule: nextSchedule } : {}),
        };
        if (!nextSchedule) delete settings.schedule;
        for (const source of sourceIds) {
          if (previousSources[source] && !settings.sources[source]) {
            const previous = sources.get(source);
            const changedAt = current().getTime();
            const invalidatedAt = new Date(Math.max(
              changedAt,
              previous?.verifiedAt
                ? Date.parse(previous.verifiedAt)
                : previous?.observedAt ? Date.parse(previous.observedAt) : 0,
            )).toISOString();
            sources.set(source, {
              id: source,
              label: sourceLabels[source],
              enabled: true,
              state: 'stale',
              reason: 'source_disabled',
              observedAt: previous?.observedAt ?? invalidatedAt,
              verifiedAt: previous?.verifiedAt ?? previous?.observedAt ?? invalidatedAt,
              invalidatedAt,
            });
          }
        }
        if (patch.newsFeedItems || patch.newsFeeds || previousPaused !== settings.paused ||
            previousTurns !== clamped().backgroundTurnsPerDay ||
            previousOutreachLimit !== effectiveDailyOutreachLimit(settings) ||
            previousXWatchLimit !== effectiveDailyXWatchChecksLimit(settings) ||
            previousRepositoryEvents !== (settings.repositoryEvents === true) ||
            previousSchedule !== JSON.stringify(effectiveProactiveSchedule(settings.schedule)) ||
            sourceIds.some((source) => previousSources[source] !== settings.sources[source]) ||
            previousScope !== settings.suggestionScope ||
            findingCategories.some((category) => previousCategories[category] !== settings.categories[category])) {
          for (const listener of preferenceListeners) {
            try { listener(); } catch { /* A committed preference change remains successful. */ }
          }
        }
        return clamped();
      },
      subscribePreferencesChanged(listener) {
        preferenceListeners.add(listener);
        return () => preferenceListeners.delete(listener);
      },
    },
    items: {
      async list(state, limit, now) {
        const visible = [...items.values()].filter((item) => itemAllowed(settings, item)).filter((item) => {
          if (state === 'all') return true;
          if (state === 'asked_in_chat') return item.conversationState === state;
          if (state === 'fewer') return item.fewerLikeThis === true;
          if (state === 'new' || state === 'seen') return item.state === state;
          const isOpen = item.state === 'new' || item.state === 'seen' ||
            (item.state === 'snoozed' && item.snoozedUntil !== null && Date.parse(item.snoozedUntil) <= now.getTime());
          return state === 'earlier' ? !isOpen : isOpen;
        });
        return visible.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit).map(copyItem);
      },
      async get(id) {
        const item = items.get(id.toLowerCase());
        return item && itemAllowed(settings, item) ? copyItem(item) : undefined;
      },
      async getMany(ids) {
        return ids.flatMap((id) => {
          const item = items.get(id.toLowerCase());
          return item && itemAllowed(settings, item) ? [{ id: item.id, state: item.state }] : [];
        });
      },
      async snoozedIds(now) {
        return [...items.values()]
          .filter((item) => item.state === 'snoozed' && item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now.getTime())
          .map((item) => item.id);
      },
      async applyFeedback(id, action, snoozeUntil, expected) {
        const key = id.toLowerCase();
        const item = items.get(key);
        if (!item || !itemAllowed(settings, item)) return undefined;
        if (expected && (Object.keys(expected) as (keyof FeedbackGuard)[])
          .some((key) => item[key] !== expected[key])) return undefined;
        const state = action === 'dismiss' ? 'dismissed'
          : action === 'seen' && item.state === 'new' ? 'seen'
            : action === 'snooze' ? 'snoozed' : item.state;
        const feedback = action === 'useful' || action === 'wrong' ? action : item.feedback;
        const updated = {
          ...item,
          state,
          snoozedUntil: action === 'snooze' ? snoozeUntil! : item.snoozedUntil,
          feedback,
          fewerLikeThis: action === 'fewer' || (action !== 'undo_fewer' && item.fewerLikeThis === true),
        };
        items.set(key, updated);
        return copyItem(updated);
      },
      async upsertFinding(input, guard) {
        if (input.dedupeKey.length > 64) throw new RangeError('Dedupe key exceeds 64 characters');
        if (input.ownerRequested !== true &&
            !findingAllowed(settings, input.category, input.suggestionScope ?? 'unknown', input.relatedCategories)) {
          throw new Error('finding_not_allowed');
        }
        let existingKey = input.dedupeKey;
        let datedKeys: string[] = [];
        if (input.adoptDatedInboxKey) {
          const prefix = existingKey + ':';
          datedKeys = [...findings.keys()].filter(key => key.startsWith(prefix) &&
            /^\d{4}-\d{2}-\d{2}$/u.test(key.slice(prefix.length))).sort().reverse();
          if (!findings.has(existingKey)) {
            existingKey = datedKeys.find(key => items.get(findings.get(key)!)?.state === 'dismissed') ??
              datedKeys[0] ?? existingKey;
          }
        }
        const existingId = findings.get(existingKey);
        const existing = existingId ? items.get(existingId) : undefined;
        const material = JSON.stringify([input.dueAt, input.eventStartAt ?? null, input.eventEndAt ?? null]);
        const changed = existing !== undefined && (materials.get(existing.id) !== material ||
          (input.urgency === 'time_critical' && existing.urgency !== 'time_critical'));
        const item: Item = {
          id: existing?.id ?? randomUUID(),
          kind: 'finding',
          title: input.title,
          body: input.body,
          category: input.category,
          suggestionScope: input.suggestionScope ?? 'unknown',
          ...(input.ownerRequested === true ? { ownerRequested: true } : {}),
          ...(input.relatedCategories === undefined ? {} : { relatedCategories: [...input.relatedCategories] }),
          urgency: input.urgency,
          dueAt: input.dueAt,
          evidence: input.evidence.map((fact) => ({ ...fact })),
          state: existing ? (existing.state === 'dismissed' && changed ? 'new' : existing.state) : 'new',
          ...(!changed && existing?.conversationState ? { conversationState: existing.conversationState } : {}),
          snoozedUntil: existing?.snoozedUntil ?? null,
          feedback: existing?.feedback ?? null,
          fewerLikeThis: existing?.fewerLikeThis ?? false,
          runId: input.runId,
          todoAdded: existing?.todoAdded ?? false,
          createdAt: existing?.createdAt ?? new Date().toISOString(),
        };
        if (guard) {
          guard.check();
          guard.signal.throwIfAborted();
          const run = runs.find((entry) => entry.id === guard.runId);
          if (input.runId !== guard.runId || !run || run.status !== 'running' ||
              run.generation !== guard.generation || run.leaseUntil <= guard.now().getTime()) {
            throw new Error('lease_lost');
          }
        }
        currentPiWorker();
        items.set(item.id, item);
        for (const key of datedKeys) {
          const duplicate = items.get(findings.get(key)!);
          if (duplicate && duplicate.id !== item.id && duplicate.state !== 'dismissed') {
            items.set(duplicate.id, { ...duplicate, state: 'dismissed' });
          }
        }
        if (existingKey !== input.dedupeKey) findings.delete(existingKey);
        findings.set(input.dedupeKey, item.id);
        materials.set(item.id, material);
        return copyItem(item);
      },
      async markTodoAdded(itemIds) {
        for (const id of itemIds) {
          const item = items.get(id.toLowerCase());
          if (item) items.set(id.toLowerCase(), { ...item, todoAdded: true });
        }
      },
      async renameEvidenceTaskPaths(moves) {
        if (moves.length === 0) return 0;
        const byFrom = new Map(moves.map(({ from, to }) => [from, to]));
        let updated = 0;
        for (const [id, item] of items) {
          let changed = false;
          const evidence = item.evidence.map((entry) => {
            const nextPath = entry.task ? byFrom.get(entry.task.path) : undefined;
            if (!nextPath || nextPath === entry.task?.path) return entry;
            changed = true;
            return { ...entry, task: { ...entry.task!, path: nextPath } };
          });
          if (changed) {
            items.set(id, { ...item, evidence });
            updated += 1;
          }
        }
        return updated;
      },
    },
    runs: {
      ownsWorker(token, now) { return worker?.token === token && worker.until > now.getTime(); },
      async acquireWorker(token, now) {
        if (worker && worker.until > now.getTime()) return false;
        worker = { token, until: now.getTime() + RUN_LEASE_MS };
        return true;
      },
      async renewWorker(token, now) {
        if (worker?.token !== token || worker.until <= now.getTime()) return false;
        worker.until = now.getTime() + RUN_LEASE_MS;
        return true;
      },
      async releaseWorker(token) { if (worker?.token === token) worker = undefined; },
      async workerBusy(now) { return Boolean(worker && worker.until > now.getTime()); },
      async claim({ trigger, slot, now, preparing = false }) {
        let releasedHere = false;
        const reason = preparing && slot ? 'preparing' : null;
        for (const run of runs) {
          if (run.status === 'running' && run.leaseUntil <= now.getTime()) {
            const untouched = run.reason === 'preparing';
            releasedHere ||= untouched && slot === run.slot;
            Object.assign(run, {
              status: untouched ? 'skipped' : 'failed',
              reason: untouched ? RELEASED_RUN_REASON : 'lease_lost',
              finishedAt: now.toISOString(),
              generation: run.generation + 1,
            });
          }
        }
        const active = runs.some((run) => run.status === 'running' && run.leaseUntil > now.getTime());
        const slotKeys = slot === null ? null : new Set(briefingSlotAliases(slot));
        const slotRuns = slotKeys === null ? [] : runs.filter((run) => run.slot !== null && slotKeys.has(run.slot));
        if (releasedHere || active || slotRuns.some((run) => !isReleased(run))) return null;
        if (trigger === 'manual') {
          const manual = runs.filter((run) => run.trigger === 'manual' && !isReleased(run));
          if (manual.some((run) => Date.parse(run.startedAt) > now.getTime() - 5 * 60_000) ||
              manual.filter((run) => Date.parse(run.startedAt) >= copenhagenDayStart(now).getTime()).length >= 6) return null;
        }
        const startedAt = now.toISOString();
        const leaseUntil = now.getTime() + RUN_LEASE_MS;
        // A released slot run is written again, because a slot has one row for good.
        const reopened = slotRuns[0];
        if (reopened) {
          Object.assign(reopened, {
            trigger, status: 'running', reason, startedAt, finishedAt: null, findingCount: 0,
            generation: reopened.generation + 1, leaseUntil,
          });
          return { run: runSummary(reopened), generation: reopened.generation };
        }
        const run: RunSummary & { generation: number; leaseUntil: number } = {
          id: randomUUID(),
          trigger,
          slot,
          status: 'running',
          reason,
          startedAt,
          finishedAt: null,
          findingCount: 0,
          generation: 1,
          leaseUntil,
        };
        runs.push(run);
        return { run: runSummary(run), generation: run.generation };
      },
      async beginWake(id, generation, now) {
        const run = runs.find(entry => entry.id === id && entry.generation === generation &&
          entry.status === 'running' && entry.leaseUntil > now.getTime());
        if (!run) return false;
        run.reason = null;
        return true;
      },
      async ownsRun(id, generation, now) {
        return runs.some(run => run.id === id && run.generation === generation && run.status === 'running' &&
          run.leaseUntil > now.getTime());
      },
      async heartbeat(id, generation, now) {
        const run = runs.find((entry) => entry.id === id && entry.status === 'running' && entry.generation === generation &&
          entry.leaseUntil > now.getTime());
        if (!run) return false;
        run.leaseUntil = now.getTime() + RUN_LEASE_MS;
        return true;
      },
      async finish(id, generation, status, reason, findingCount, finishedAt, freeReclaimed = false, review = false) {
        const free = freeReclaimed && status === 'skipped' && reason === RELEASED_RUN_REASON;
        const run = runs.find((entry) => entry.id === id && (
          (entry.status === 'running' && entry.generation === generation) ||
          (free && entry.status === 'failed' && entry.generation === generation + 1 &&
            (entry.reason === 'lease_lost' || entry.reason === 'interrupted_by_restart'))));
        if (!run) return false;
        const lapsed = status === 'done' && run.leaseUntil <= finishedAt.getTime();
        Object.assign(run, {
          status: lapsed ? 'failed' : status, reason: lapsed ? 'claim_lost' : reason,
          findingCount, finishedAt: finishedAt.toISOString(),
        });
        if (review && !lapsed && status === 'done') run.review = { deferrals: 0 };
        return !lapsed;
      },
      async takeReview(token, runId) {
        const run = runs.find(row => row.review?.token === token) ?? runs
          .filter(row => row.review && row.review.deferrals < 3 && !row.review.token && (!runId || row.id === runId))
          .sort((a, b) => a.review!.deferrals - b.review!.deferrals)[0];
        if (!run?.review || (runId && run.id !== runId)) return;
        run.review.token = token;
        return { runId: run.id, trigger: run.trigger };
      },
      async finishReview(token, runId, deferred) {
        const run = runs.find(row => row.id === runId);
        if (run?.review?.token !== token) return;
        if (deferred) run.review = { deferrals: run.review.deferrals + 1 };
        else delete run.review;
      },
      async latest() {
        const run = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
        return run ? runSummary(run) : null;
      },
      async running(now) {
        const run = runs.find((entry) => entry.status === 'running' && entry.leaseUntil > now.getTime());
        return run ? runSummary(run) : null;
      },
      async list(limit) {
        return [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit).map(runSummary);
      },
      async countManualSince(since) {
        return runs.filter((run) => run.trigger === 'manual' && !isReleased(run) && Date.parse(run.startedAt) >= since.getTime()).length;
      },
      async markInterruptedOnStartup(now = new Date()) {
        let changed = 0;
        for (const run of runs) {
          if (run.status !== 'running' || run.leaseUntil > now.getTime()) continue;
          Object.assign(run, {
            status: run.reason === 'preparing' ? 'skipped' : 'failed',
            reason: run.reason === 'preparing' ? RELEASED_RUN_REASON : 'interrupted_by_restart', finishedAt: now.toISOString(),
            generation: run.generation + 1,
          });
          changed++;
        }
        return changed;
      },
    },
    sources: {
      async list() { return sourceIds.flatMap((id) => sources.has(id) ? [sources.get(id)!] : []); },
      async upsert(status) {
        const previous = sources.get(status.id);
        const verifiedAt = status.verifiedAt ?? status.observedAt ?? current().toISOString();
        const previousVerified = previous?.verifiedAt ?? previous?.observedAt;
        if (previousVerified && Date.parse(previousVerified) > Date.parse(verifiedAt)) return;
        if (previous?.invalidatedAt &&
            Date.parse(verifiedAt) <= Date.parse(previous.invalidatedAt)) {
          return;
        }
        sources.set(status.id, {
          ...status,
          observedAt: status.observedAt ?? previous?.observedAt ?? verifiedAt,
          verifiedAt,
          invalidatedAt: previous?.invalidatedAt ?? null,
        });
      },
    },
    spend: {
      async reserveSpend(input) {
        const previous = holds.get(input.runId);
        if (spend.some(row => row.runId === input.runId) || (previous && previous.month !== input.month)) return false;
        const used = spend.filter(row => row.month === input.month).reduce((sum, row) => sum + row.capAccountedDkk, 0)
          + [...holds.values()].filter(row => row.month === input.month && row.runId !== input.runId).reduce((sum, row) => sum + row.amount, 0);
        if (used + input.amount > input.limit) return false;
        holds.set(input.runId, input);
        return true;
      },
      async releaseSpend(id) { holds.delete(id); },
      async record(input) {
        holds.delete(input.runId);
        if (spend.some((entry) => entry.runId === input.runId)) return;
        if (input.wake) wakes.unshift(wakeLogEntry({
          id: input.runId, at: input.createdAt, facts: input.wake, source: null, scheduled: false,
          eventCount: input.wake.eventCount ?? 0, events: [], messages: [], actions: [], turnOutcome: null, result: null,
        }));
        spend.push({
          capAccountedDkk: input.capAccountedDkk ?? input.estimatedDkk,
          month: input.month, estimatedDkk: input.estimatedDkk, runId: input.runId, kind: input.kind ?? 'turn',
          createdAt: new Date(input.createdAt),
          hold: input.kind === 'home' && input.inputTokens === 0 && input.outputTokens === 0,
        });
      },
      async monthTotal(month, view) {
        return spend.filter(entry => entry.month === month && !(view === 'reported' && entry.hold))
          .reduce((total, entry) => total + (view === 'reported' ? entry.estimatedDkk : entry.capAccountedDkk), 0)
          + (view === 'reported' ? 0 : [...holds.values()].filter(row => row.month === month).reduce((sum, row) => sum + row.amount, 0));
      },
      async monthTotalOfKind(month, kind) {
        return spend.filter((entry) => entry.month === month && entry.kind === kind)
          .reduce((total, entry) => total + entry.estimatedDkk, 0);
      },
      async dayTotals(month, dayStart) {
        const inMonth = spend.filter((entry) => entry.month === month);
        const sum = (entries: typeof spend) => entries.reduce((total, entry) => total + entry.capAccountedDkk, 0);
        const today = inMonth.filter(entry => entry.createdAt >= dayStart && entry.kind !== 'rehearsal' && entry.kind !== 'home');
        const day = sum(today);
        const reportedDay = today.reduce((total, entry) => total + entry.estimatedDkk, 0);
        return {
          beforeDay: sum(inMonth.filter((entry) => entry.createdAt < dayStart)),
          day, ...(reportedDay === day ? {} : { reportedDay }),
        };
      },
    },
    priorities: createMemoryPriorityPolicyStore(),
  };
}
