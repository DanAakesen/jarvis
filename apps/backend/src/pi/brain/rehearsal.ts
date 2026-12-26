import { randomUUID } from 'node:crypto';
import type { RecordedEvent } from '../../database/proactive-event-store.js';
import { canRunWithinBudget, effectiveProactiveBudget, releaseUnusedSpend } from '../../proactive/budget.js';
import { createMemoryEventQueueStore, returnedHold, type EventQueueStore } from '../../proactive/events/event-queue.js';
import { eventSourceSwitches } from '../../proactive/events/types.js';
import { MAX_EVENT_ATTEMPTS } from '../../proactive/events/rules.js';
import type { PriorityPolicyStore } from '../../proactive/events/priority/policy.js';
import { scorerWorstCaseDkk } from '../../proactive/events/priority/model-scorer.js';
import { MAX_RANKING_PAYLOAD } from '../watch/store.js';
import {
  createPriorityService, MAX_SCORED_PER_SCREEN, SCORE_BATCH_SIZE, SCREEN_WINDOW, type PriorityServiceOptions, type ScreenResult,
} from '../../proactive/events/priority/service.js';
import type { PriorityScorer } from '../../proactive/events/priority/types.js';
import type { EventConsumer } from '../../proactive/events/wiring.js';
import { contentOf } from '../../proactive/events/content.js';
import { createMemoryProactiveStore, type ProactiveStore } from '../../proactive/store.js';
import { latestSlotAtOrBefore, monthKey } from '../../proactive/time.js';
import { proactiveNotificationAlert } from '../../push/reply-notifications.js';
import type { PiBackgroundSlotStatus } from '../activation-slots.js';
import type { PiBrainRunResult, PiGateway } from '../gateway.js';
import { PI_WAKE_PREFLIGHT_DKK } from '../pricing.js';
import type { PiStore } from '../store.js';
import type { PiBrainRun, PiRehearsalLog } from '../turns.js';
import type { BrainComms, BrainCommsSend } from './comms.js';
import type { DecisionLog, DecisionRecord } from './decision-log.js';
import { createBrain, heldEventNotice, type BrainOptions, type BrainTick } from './runner.js';

/**
 * A PI rehearsal: recorded events are copied into an in-memory queue and the real brain tick runs over the copies, with the real
 * screening service and scoring model, the real planner, claim order and admission rules, and the real gates of a wake (switch,
 * pause, spacing, daily turn fuse, daily allowance, monthly cap). Production state is only read. Nothing is claimed, settled, closed, folded or
 * rescored in the live queue, no turn is reserved, no message is stored or pushed, and nothing is logged with content.
 *
 * With `wake` (only inside the serving backend, through the gateway's `rehearseBrain`) the wake runs on the selected PI route: the MCP door
 * runs read-only tools for real and stubs the rest, and `message_dan` runs its checks and records the message instead of sending it.
 * Without it the wake is captured, not run. Every model call is stored as spend of kind `rehearsal`.
 *
 * With `look` the brain's own scheduled-look path runs once instead of a tick, for the 07:00 or 18:00 slot at or before `at`, over
 * the same copies (often none): the same wake message as the real look, with its run row and delivery held back as well.
 */

type LogFields = Record<string, string | number | boolean>;

/** The context readers of the real brain, so a rehearsed wake gets the context a real one would. */
export type BrainContextReaders = Pick<BrainOptions,
  'readWakeSources' | 'readLooseEnds' | 'takeLiveSourceContext' | 'readXWatchlist' | 'readChangeRecall' | 'readIndexedContext' |
  'readOwnerContext' | 'readMorningProfileSeed'>;

export interface RehearsalOptions {
  readonly recorded: readonly RecordedEvent[];
  /** The time the rehearsal runs at: queue order, decay, staleness and the day's turn count are judged against it. */
  readonly at: Date;
  readonly owner: string;
  readonly timeZone: string;
  /** Production stores, used for reads; the only write is spend of kind `rehearsal`. */
  readonly proactive: Pick<ProactiveStore, 'settings' | 'items' | 'spend' | 'runs'>;
  /** Read-only: a missing policy is not stored. */
  readonly policies: PriorityPolicyStore;
  readonly sourceInputs?: PriorityServiceOptions['sourceInputs'];
  readonly rankingContext?: PriorityServiceOptions['context'];
  readonly piStore: Pick<PiStore, 'readBrainSwitch' | 'latestProactiveMessageFeedback'> & Partial<Pick<PiStore, 'recentMorningCheckIns' | 'recentOutreach'>>;
  /** The production turn count, spacing and recovery figures as of `at` (read-only). */
  readonly slotStatus: (at: Date) => Promise<PiBackgroundSlotStatus>;
  /** How earlier events of each class ended in production (read-only). */
  readonly outcomeStats: EventQueueStore['outcomeStats'];
  readonly scorer: PriorityScorer;
  readonly pi?: PriorityServiceOptions['pi'];
  readonly route?: BrainOptions['route'];
  readonly brainSelection?: PiGateway['brainSelection'];
  readonly activePricingModel?: PiGateway['activePricingModel'];
  readonly context?: BrainContextReaders | undefined;
  /** Runs the wake on the active background route in rehearsal mode. Without it the wake is captured, not run. */
  readonly wake?: PiGateway['runBrain'] | undefined;
  /** Pretend a turn is free now (no spacing, daily turn fuse or spend today), to see what the wake would get. */
  readonly freeTurn?: boolean;
  /** Rehearse the scheduled look of the slot at or before `at` instead of a tick. */
  readonly look?: boolean;
  /** Ends the tick, the scoring and the wake. */
  readonly signal?: AbortSignal | undefined;
  /** The wall clock the spend is dated by. */
  readonly wallClock?: () => Date;
}

export interface RehearsedEvent {
  readonly id: string;
  readonly source: string;
  readonly kind: string;
  readonly summary: string;
  readonly receivedAt: Date;
  /** The content summary the scorer and PI see (`detail.content`), when the producer wrote one. */
  readonly content: string | null;
  readonly production: string;
  readonly score: string;
  readonly rehearsal: string;
}

export interface WouldBeMessage {
  /** `held_notice`: the one message the server would send itself if every try of the held message about the returned events is held too. */
  readonly from: 'message_dan' | 'x_watch' | 'tick' | 'look' | 'held_notice';
  readonly chat: string;
  readonly pushTitle: string | null;
  readonly pushBody: string | null;
}

export interface RehearsedWake {
  readonly activationType: string;
  readonly activationSource: string;
  readonly events: number;
  readonly body: string;
  readonly route: 'legacy' | 'direct';
  /** Actual wake evidence, absent during a preview. */
  readonly run?: {
    readonly ok: boolean;
    readonly outcome: string;
    readonly error?: string | undefined;
    readonly rounds?: number | undefined;
    readonly inputTokens: number;
    readonly cachedTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly capAccountedDkk: number;
    readonly costStatus: 'verified' | 'unverified';
    readonly outputTokens: number;
    readonly costDkk: number;
    readonly estimated: boolean;
    readonly statement: string;
    readonly calls: PiRehearsalLog['calls'];
    readonly refusalCodes: readonly string[];
  } | undefined;
}

export interface RehearsalReport {
  readonly at: Date;
  readonly loaded: number;
  readonly processedInProduction: number;
  readonly copied: number;
  readonly screening: ScreenResult | undefined;
  /** For a look: `done` when it reached the wake, else `skipped` (the reason is in the notes). */
  readonly tick: BrainTick['outcome'] | 'skipped';
  readonly claimed: number;
  /** The slot of a rehearsed scheduled look. */
  readonly look?: string | undefined;
  readonly wake: RehearsedWake | undefined;
  readonly events: readonly RehearsedEvent[];
  readonly messages: readonly WouldBeMessage[];
  /** Counts and codes the brain and the screening logged; never content. */
  readonly notes: readonly string[];
  readonly unresolved?: { holds: number; heldDkk: number } | 'unknown';
  readonly costDkk: number;
  readonly capAccountedDkk: number;
}

const notRun = (runId: string): PiBrainRunResult => ({
  ok: true, text: '', usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 }, costDkk: 0, capAccountedDkk: 0, costStatus: 'verified', estimated: false, outcome: 'ok',
  firstTextMs: null, totalMs: 0, toolResults: [], run: { runId, sent: [], actions: [], wrote: [], looked: [] },
});

const describeNote = (message: string, data: LogFields) =>
  `${message} ${Object.entries(data).map(([key, value]) => `${key}=${String(value)}`).join(' ')}`;

export async function rehearse(options: RehearsalOptions): Promise<RehearsalReport> {
  const now = () => options.at;
  const wallClock = options.wallClock ?? (() => new Date());
  const memory = createMemoryEventQueueStore();
  // History comes from production so scoring sees the same track record; everything else stays in memory.
  const queue: EventQueueStore = { ...memory, outcomeStats: options.outcomeStats };
  const original = new Map<string, string>();
  const currentSettings = await options.proactive.settings.read();
  const repeats: RecordedEvent[] = [];
  for (const entry of options.recorded) {
    const { event } = entry;
    // Keep disabled Notes and Notes-backed changes out of both scoring and the printed rehearsal.
    if (!currentSettings.sources.notes && eventSourceSwitches(event).includes('notes')) continue;
    const { id, inserted } = await memory.enqueue({
      source: event.source, kind: event.kind, dedupeKey: event.dedupeKey, summary: event.summary, detail: event.detail,
      occurredAt: event.occurredAt,
      ...(event.identity ? { identity: event.identity } : {}),
      ...(event.notBeforeAt ? { notBeforeAt: event.notBeforeAt } : {}),
      ...(event.signals ? { signals: event.signals } : {}),
    }, event.receivedAt);
    // A row production protects from the floor and folding stays protected in the copy.
    if (inserted && event.priorityProtected) memory.protect(id);
    if (inserted) original.set(id, event.id);
    else repeats.push(entry);
  }
  const toRecordedIds = (text: string) => [...original].reduce((result, [copy, id]) => result.replaceAll(copy, id), text);

  const notes: string[] = [];
  const note = (message: string) => (data: LogFields) => { notes.push(describeNote(message, data)); };
  let costDkk = 0;
  let capAccountedDkk = 0;
  const recordedCharges = new Set<string>();
  const attempted = new Set<string>();
  const continued = new Set<string>();
  const uncertain = new Set<string>();
  const reservations = new Map<string, number>();
  const realSpend = options.proactive.spend;
  const spend: RehearsalOptions['proactive']['spend'] = {
    ...(realSpend.reserveSpend ? {
      reserveSpend: async input => {
        const createdAt = wallClock();
        attempted.add(input.runId);
        uncertain.add(input.runId);
        const allowed = await realSpend.reserveSpend!({ ...input, createdAt, month: monthKey(createdAt), kind: 'rehearsal' });
        uncertain.delete(input.runId);
        if (allowed) reservations.set(input.runId, input.amount);
        return allowed;
      },
      releaseSpend: async runId => {
        // A top-up shares its ID with a request already sent. Only its eventual
        // usage can settle that hold, even when the top-up reply is lost.
        if (continued.has(runId) || !realSpend.releaseSpend) return;
        await realSpend.releaseSpend(runId);
        uncertain.delete(runId);
        reservations.delete(runId);
      },
    } : {}),
    monthTotal: (_month, view) => options.proactive.spend.monthTotal(monthKey(wallClock()), view),
    monthTotalOfKind: (month, kind) => options.proactive.spend.monthTotalOfKind(month, kind),
    dayTotals: (month, dayStart) => options.proactive.spend.dayTotals(month, dayStart),
    async record(entry) {
      // Only what reached a model is stored, always as rehearsal spend in the current month.
      if ((entry.capAccountedDkk ?? entry.estimatedDkk) <= 0 && entry.inputTokens + entry.outputTokens === 0) {
        await spend.releaseSpend?.(entry.runId);
        return;
      }
      const at = wallClock();
      await options.proactive.spend.record({ ...entry, kind: 'rehearsal', month: monthKey(at), createdAt: at });
      if (recordedCharges.has(entry.runId)) return;
      recordedCharges.add(entry.runId);
      reservations.delete(entry.runId);
      costDkk += entry.estimatedDkk;
      capAccountedDkk += entry.capAccountedDkk ?? entry.estimatedDkk;
    },
  };
  // Neither run rows nor the worker lease of a synthetic look belong in production.
  const proactive = { ...options.proactive, spend, runs: { ...createMemoryProactiveStore(options.owner).runs,
    async finish() { return true; }, async ownsRun() { return true; }, async heartbeat() { return true; }, async beginWake() { return true; } } };

  let screening: ScreenResult | undefined;
  const service = createPriorityService({
    queue, scorer: options.scorer, pi: options.pi, spend,
    policies: options.policies, context: options.rankingContext, sourceInputs: options.sourceInputs,
    log: (level, fields) => note(`pi.priority.${level}`)(fields),
  });
  const slotStatus = async (): Promise<PiBackgroundSlotStatus> => {
    const status = await options.slotStatus(now());
    return options.freeTurn ? {
      ...status, used: 0, remaining: status.allowed, xWatchPromptUsed: 0, lastAt: null, lastActivationType: null, nextAllowedAt: null,
      day: status.day && { ...status.day, todayDkk: 0, spent: false },
    } : status;
  };
  let wake: Omit<RehearsedWake, 'events'> | undefined;
  let result: PiBrainRunResult | undefined;
  const gateway: BrainOptions['gateway'] = {
    ...(options.brainSelection ? { brainSelection: options.brainSelection } : {}),
    ...(options.activePricingModel ? { activePricingModel: options.activePricingModel } : {}),
    async runBrain(input, signal) {
      wake = { route: input.route ?? 'legacy', activationType: input.activationType ?? 'event', activationSource: input.activationSource ?? 'event', body: toRecordedIds(input.body) };
      result = options.wake ? await options.wake(input, signal) : undefined;
      return result ?? notRun(input.runId);
    },
  };
  const tickMessages: BrainCommsSend[] = [];
  const comms = {
    async send(message: BrainCommsSend, run: PiBrainRun) {
      tickMessages.push(message);
      // Recorded as sent, as the real sender does, so the receipts a message covers are not told again at the end of the wake.
      run.sent.push({ title: message.notificationTitle ?? null, text: message.text, messageId: 'rehearsal',
        ...(message.actionIds?.length ? { actionIds: [...message.actionIds] } : {}) });
      return { messageId: 'rehearsal', sessionId: 'rehearsal', delivery: 'disabled' as const };
    },
  } satisfies BrainComms;
  const decisions: DecisionRecord[] = [];
  const decisionLog: DecisionLog = { async write(record) { decisions.push(record); } };

  // Rehearsal only reads from piStore: never expose write methods like recordTurnDelivery to createBrain.
  const piStore: BrainOptions['piStore'] = {
    readBrainSwitch: (owner, signal) => options.piStore.readBrainSwitch(owner, signal),
    latestProactiveMessageFeedback: (owner, signal, sources) => options.piStore.latestProactiveMessageFeedback(owner, signal, sources),
    ...(options.piStore.recentMorningCheckIns
      ? { recentMorningCheckIns: (owner, before, signal) => options.piStore.recentMorningCheckIns!(owner, before, signal) } : {}),
    ...(options.piStore.recentOutreach
      ? { recentOutreach: (owner, before, signal) => options.piStore.recentOutreach!(owner, before, signal) } : {}),
  };

  const brain = createBrain({
    ...options.context,
    queue, gateway, proactive, piStore, comms, decisionLog, route: options.route,
    owner: options.owner, timeZone: options.timeZone, now,
    slots: {
      status: slotStatus,
      async reconcile() { /* No turn was reserved. */ },
      async release(runId) { await releaseUnusedSpend(spend, runId); },
      // Reserve money only. No live event, daily turn, or delivery row belongs to rehearsal.
      async reserve(input) {
        const status = await slotStatus();
        if (options.wake && spend.reserveSpend) {
          // Round one reprices an existing provisional hold with zero observed usage.
          // It can still be released on a pre-transport refusal or a rejected request.
          if ((input.continuationObservedDkk ?? 0) > 0) continued.add(input.runId);
          const amount = (input.continuationObservedDkk ?? 0) + (input.worstCaseDkk ?? 0);
          const limit = effectiveProactiveBudget((await proactive.settings.read()).monthlyBudgetDkk);
          try {
            if (!await spend.reserveSpend({ runId: input.runId, kind: 'rehearsal', amount, limit, month: monthKey(now()), createdAt: now() })) {
              return { allowed: false, reason: 'budget_exhausted', status };
            }
          } catch {
            if (input.continuationObservedDkk === undefined) await releaseUnusedSpend(spend, input.runId).catch(() => undefined);
            return { allowed: false, reason: 'budget_exhausted', status };
          }
        } else if (input.continuationObservedDkk !== undefined) {
          const [settings, spent] = await Promise.all([proactive.settings.read(), spend.monthTotal(monthKey(wallClock()))]);
          if (!canRunWithinBudget(effectiveProactiveBudget(settings.monthlyBudgetDkk), spent + input.continuationObservedDkk, input.worstCaseDkk ?? 0)) {
            return { allowed: false, reason: 'budget_exhausted', status };
          }
        }
        return { allowed: true, status, reservedAt: now() };
      },
    },
    priority: { async screen(input) { screening = await service.screen(input); return screening; } },
    logger: { info: (data, message) => note(message)(data), warn: (data, message) => note(message)(data) },
  });
  const signal = options.signal ?? AbortSignal.timeout(REHEARSAL_DEADLINE_MS);
  const look = options.look ? latestSlotAtOrBefore(options.at, currentSettings.schedule).key : undefined;
  let tick: Pick<RehearsalReport, 'tick' | 'claimed'>;
  if (look) {
    await brain.runScheduled({ run: { id: randomUUID(), slot: look, trigger: 'scheduled' }, generation: 0 }, signal);
    tick = { tick: wake ? 'done' : 'skipped', claimed: decisions[0]?.events.length ?? 0 };
  } else {
    brain.wake();
    const result = await brain.tick(signal);
    tick = { tick: result.outcome, claimed: result.claimed };
  }

  const woken = new Map((decisions[0]?.events ?? []).map(({ id }, index) => [id, index + 1]));
  const recordedById = new Map(options.recorded.map((entry) => [entry.event.id, entry]));
  const production = (entry: RecordedEvent | undefined) => entry?.processedAt ? entry.outcome ?? 'processed' : 'pending';
  const copies = (await memory.explain({ limit: Number.MAX_SAFE_INTEGER })).reverse().map((row): RehearsedEvent => {
    const id = original.get(row.id) ?? row.id;
    const recorded = recordedById.get(id);
    const position = woken.get(row.id);
    const lead = row.collapsedInto ? original.get(row.collapsedInto) ?? row.collapsedInto : undefined;
    return {
      id, source: row.source, kind: row.kind, summary: recorded?.event.summary ?? '', content: contentOf(recorded?.event.detail),
      receivedAt: row.receivedAt,
      production: production(recorded),
      score: row.priority ? `${row.priority.score} ${row.priority.method} ${row.priority.reasons.join(',')}` : 'unscored',
      rehearsal: position !== undefined ? `in the wake (#${position})${!result ? ''
        : row.processedAt === null && returnedHold(row.outcome)
          ? `, would return for another wake: its message was held by ${returnedHold(row.outcome)!.code ?? returnedHold(row.outcome)!.reason}`
          : `, settled ${row.outcome ?? 'pending'}`}`
        : lead ? `folded into ${lead}`
          : row.processedAt ? row.outcome ?? 'settled'
            : 'still waiting',
    };
  });
  const events = [...copies, ...repeats.map(({ event }): RehearsedEvent => ({
    id: event.id, source: event.source, kind: event.kind, summary: event.summary, content: contentOf(event.detail), receivedAt: event.receivedAt,
    production: production(recordedById.get(event.id)), score: 'unscored',
    rehearsal: 'not copied: the same identity and content as an earlier event in this rehearsal',
  }))].sort((left, right) => left.receivedAt.getTime() - right.receivedAt.getTime());
  const log = result?.run.rehearsal;
  const fromTick = tickMessages.map((message): WouldBeMessage => {
    const alert = message.delivery?.push === false ? undefined : proactiveNotificationAlert({
      text: message.text, notificationTitle: message.notificationTitle ?? null, notificationBody: message.notificationBody ?? null,
      proactiveRunId: 'budget',
    });
    return { from: look ? 'look' : 'tick', chat: message.text, pushTitle: alert?.title ?? null, pushBody: alert?.body ?? null };
  });
  const fromWake = (log?.messages ?? []).map((message): WouldBeMessage => ({
    from: message.channel === 'chat' ? 'message_dan' : 'x_watch', chat: message.text, pushTitle: message.pushTitle, pushBody: message.pushBody,
  }));
  // The events the wake gave back with a held message: the server's one notice it would send once the tries run out. Nothing is sent.
  const returned = result ? (await memory.explain({ limit: Number.MAX_SAFE_INTEGER }))
    .filter((row) => woken.has(row.id) && row.processedAt === null && returnedHold(row.outcome))
    .flatMap(({ id }) => recordedById.get(original.get(id) ?? id)?.event ?? []) : [];
  const notice = returned.length ? heldEventNotice(returned) : undefined;
  const alert = notice && proactiveNotificationAlert({ text: notice.text, notificationTitle: notice.notificationTitle ?? null, notificationBody: notice.notificationBody ?? null });
  const fromHeld: WouldBeMessage[] = notice && alert ? [{ from: 'held_notice', chat: notice.text, pushTitle: alert.title, pushBody: alert.body }] : [];
  // A failed settlement may have committed. Read only this rehearsal's IDs,
  // including pending holds and the exact decimal values used by admission.
  let unresolved: RehearsalReport['unresolved'];
  const ids = [...new Set([...attempted, ...recordedCharges])];
  if (realSpend.rehearsalTotals && ids.length) {
    const totals = await realSpend.rehearsalTotals(ids).catch(() => undefined);
    if (!totals) unresolved = 'unknown';
    else {
      ({ costDkk, capAccountedDkk } = totals);
      if (totals.holds) unresolved = { holds: totals.holds, heldDkk: totals.heldDkk };
    }
  } else if (uncertain.size) {
    unresolved = 'unknown';
  } else if (reservations.size) {
    const heldDkk = [...reservations.values()].reduce((sum, amount) => sum + amount, 0);
    unresolved = { holds: reservations.size, heldDkk };
    capAccountedDkk += heldDkk;
  }
  return {
    ...(unresolved ? { unresolved } : {}),
    at: options.at, loaded: options.recorded.length,
    processedInProduction: options.recorded.filter(({ processedAt }) => processedAt !== null).length,
    copied: original.size, screening, ...tick, look, events, notes,
    wake: wake ? {
      ...wake, events: decisions[0]?.events.length ?? 0,
      ...(result ? { run: {
        ok: result.ok, outcome: result.outcome, error: result.error?.code, rounds: result.rounds,
        inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens,
        ...(result.usage.cacheUnknown || result.usage.estimatedInput ? {} : { cachedTokens: result.usage.cachedTokens }),
        ...(result.usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: result.usage.cacheWriteTokens }),
        capAccountedDkk: result.capAccountedDkk ?? result.costDkk, costStatus: result.costStatus ?? 'verified',
        costDkk: result.costDkk, estimated: result.estimated, statement: toRecordedIds(result.text),
        calls: log?.calls ?? [], refusalCodes: result.run.refusalCodes ?? [],
      } } : {}),
    } : undefined,
    messages: [...fromWake, ...fromTick, ...fromHeld],
    costDkk, capAccountedDkk,
  };
}

const oneLine = (text: string, max: number) => {
  const flat = Array.from(text.replace(/\s+/gu, ' ').trim());
  return flat.length > max ? `${flat.slice(0, max - 1).join('')}…` : flat.join('');
};

/** Plain text for the rehearsal's own terminal. Event summaries, tool arguments and messages are personal; they go nowhere else. */
export function formatRehearsal(report: RehearsalReport, options: { readonly showWake?: boolean } = {}): string {
  const lines: string[] = [];
  const add = (line = '') => lines.push(line);
  const screen = report.screening;
  const run = report.wake?.run;
  add(`PI rehearsal at ${report.at.toISOString()}. Nothing was sent and the live queue was not touched.`);
  add('What was not real:');
  if (run) {
    const tools = (handling: 'ran' | 'stubbed') => [...new Set(run.calls.filter((call) => call.handling === handling).map(({ tool }) => tool))].join(', ') || 'none';
    add(`- Stubbed, not run: ${tools('stubbed')}. Each told PI "Done.", so PI's later steps may differ from a real wake.`);
    add(`- Ran for real (read-only): ${tools('ran')}.`);
    add('- message_dan ran its checks and built its text but delivered nothing; its daily message limit and exact-repeat check were not applied.');
  } else {
    add('- The wake was not run (add --wake), so no tool ran and no message_dan check was made.');
  }
  add(report.look
    ? '- Not rehearsed: watches and the evening reflection. The look\'s run row was not written; its 07:00 check-in is a would-be message.'
    : '- Not rehearsed: watches, the evening reflection and the scheduled looks (rehearse one with --look).');
  add();
  add(`Loaded ${report.loaded} recorded events (${report.processedInProduction} already processed in production); ${report.copied} copied into an in-memory queue.`);
  add();
  add('1. Screening and scoring');
  add(screen
    ? `   Policy version ${screen.policyVersion}: ${screen.scoredByModel} scored by the model, ${screen.scoredByFallback} by the fallback, ${screen.deferred} left for a later screening.`
    : '   Not reached: the tick stopped before the queue was screened.');
  add('2. Plan');
  add(screen
    ? `   ${screen.closed} closed below the floor, ${screen.collapsed} folded into a burst lead, ${screen.held} closures held back, ${screen.ordered.length} ordered for the wake.`
    : '   Not reached.');
  add('3. Claim, admission and the gates of a wake');
  if (report.look) add(`   Scheduled look of slot ${report.look} (Copenhagen time), run as the real look runs.`);
  add(`   ${report.look ? 'Look' : 'Tick'} outcome: ${report.tick}${report.tick === 'done' ? ' (it reached the wake)' : ''}; ${report.claimed} claimed.`);
  add('4. PI wake');
  if (report.wake) {
    add(`   ${report.wake.activationType}/${report.wake.activationSource} with ${report.wake.events} events and a ${report.wake.body.length}-character message${options.showWake ? ':' : ' (--show-wake prints it).'}`);
    if (options.showWake) add(report.wake.body.split('\n').map((line) => `   | ${line}`).join('\n'));
    if (run) {
      const price = run.costStatus === 'unverified' ? 'unverified cost' : run.costDkk.toFixed(6) + ' DKK';
      const outcome = run.ok ? 'ok' : `failed (${run.error ?? run.outcome})`;
      add(`   ${report.wake.route} PI wake, ${outcome}, ${run.rounds ?? '?'} rounds, ${run.inputTokens} input tokens (${run.cachedTokens ?? 'unknown'} cached, ${run.cacheWriteTokens ?? 'unknown'} cache writes), ${run.outputTokens} output tokens, ${price}${run.estimated ? ' (estimated)' : ''}, ${run.capAccountedDkk.toFixed(6)} DKK against cap.`);
      if (run.calls.length === 0) add('   No tool calls.');
      for (const call of run.calls) {
        const label = call.handling === 'stubbed' ? 'STUBBED' : call.handling === 'message' ? 'MESSAGE' : 'ran';
        add(`   - ${label} ${call.tool} ${call.outcome}${call.note ? `: ${call.note}` : ''}`);
        add(`     arguments: ${oneLine(JSON.stringify(call.arguments) ?? '', 400)}`);
      }
      add(`   PI's closing statement: ${run.statement || '(none)'}`);
    } else {
      add('   Not run: started outside the serving backend (add --wake to run it there).');
    }
  } else {
    add('   No wake: see the tick outcome.');
  }
  add('5. Outreach, evidence check and notification text');
  if (!run) add('   Not rehearsed: they happen inside the wake, through message_dan.');
  else {
    const attempts = run.calls.filter(({ handling }) => handling === 'message');
    add(attempts.length === 0 ? '   PI did not call message_dan.' : `   ${attempts.length} message_dan attempt(s); refusal codes in order: ${run.refusalCodes.join(', ') || 'none'}.`);
    add('   Not rehearsed: the daily message limit and the exact-repeat check, which live in the Chat store\'s write.');
  }
  add();
  if (report.messages.length === 0) add('Would-be messages: none.');
  for (const [index, message] of report.messages.entries()) {
    add(`Would-be message ${index + 1} (${message.from}):`);
    if (message.from === 'held_notice') add(`   Only if the message about these events is still held after ${MAX_EVENT_ATTEMPTS} tries; until then they return to a later wake.`);
    add(`   Chat: ${message.chat}`);
    add(message.pushTitle === null && message.pushBody === null
      ? '   Push: none'
      : `   Push: ${message.pushTitle ?? ''} / ${message.pushBody ?? '(by the watch\'s own delivery choice)'}`);
  }
  if (report.unresolved === 'unknown') add('Reported rehearsal spend and total against cap unavailable. Check the spend ledger.');
  else {
    add(`Reported rehearsal spend ${report.costDkk.toFixed(6)} DKK. Total against cap ${report.capAccountedDkk.toFixed(6)} DKK.`);
    if (report.unresolved) add(`Unresolved reservations included in that total: ${report.unresolved.holds} (${report.unresolved.heldDkk.toFixed(6)} DKK).`);
  }
  add();
  add('Events (oldest first): id | source:kind | production outcome | rehearsal score | rehearsal outcome | summary | content');
  for (const event of report.events) {
    add(`  ${event.id} | ${event.source}:${event.kind} | ${event.production} | ${event.score} | ${event.rehearsal} | ${oneLine(event.summary, 80)} | ${event.content === null ? '-' : `content=${JSON.stringify(event.content)}`}`);
  }
  if (report.notes.length) {
    add();
    add('Brain and screening notes:');
    for (const line of report.notes) add(`  ${line}`);
  }
  return `${lines.join('\n')}\n`;
}

export interface RehearsalRequest {
  readonly ids?: readonly string[];
  readonly since?: Date;
  readonly until?: Date;
  readonly limit: number;
  readonly at?: Date;
  readonly freeTurn: boolean;
  readonly showWake: boolean;
  readonly wake: boolean;
  readonly look: boolean;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function instant(value: unknown, name: string): Date | undefined {
  if (value === undefined) return undefined;
  const at = typeof value === 'string' ? new Date(value) : new Date(Number.NaN);
  if (!Number.isFinite(at.getTime())) throw new RangeError(`--${name} is not a valid time.`);
  return at;
}

/** One validation for the command line and the loopback listener. */
export function parseRehearsalRequest(value: unknown): RehearsalRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RangeError('The request is not an object.');
  const input = value as Record<string, unknown>;
  const allowed = ['ids', 'since', 'until', 'limit', 'at', 'freeTurn', 'showWake', 'wake', 'look'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new RangeError('The request has an unknown field.');
  const ids = input.ids === undefined ? undefined
    : Array.isArray(input.ids) && input.ids.length > 0 && input.ids.length <= SCREEN_WINDOW &&
      input.ids.every((id) => typeof id === 'string' && uuid.test(id))
      ? (input.ids as string[]).map((id) => id.toLowerCase())
      : (() => { throw new RangeError('--ids takes event ids separated by commas.'); })();
  const look = input.look === true;
  if (look && input.at === undefined) throw new RangeError('--look needs --at, the time the look runs at.');
  if ((ids && input.since !== undefined) || (!look && ids === undefined && input.since === undefined) || (ids && input.until !== undefined)) {
    throw new RangeError('Give either --since (with an optional --until) or --ids.');
  }
  const limit = input.limit === undefined ? 50 : input.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > SCREEN_WINDOW) {
    throw new RangeError(`--limit is a whole number from 1 to ${SCREEN_WINDOW}.`);
  }
  const flag = (name: string) => {
    if (input[name] !== undefined && typeof input[name] !== 'boolean') throw new RangeError(`${name} is true or false.`);
    return input[name] === true;
  };
  const since = instant(input.since, 'since');
  const until = instant(input.until, 'until');
  const at = instant(input.at, 'at');
  return {
    ...(ids ? { ids } : {}), ...(since ? { since } : {}), ...(until ? { until } : {}), ...(at ? { at } : {}),
    limit, freeTurn: flag('freeTurn'), showWake: flag('showWake'), wake: flag('wake'), look: flag('look'),
  };
}

/** A rehearsal that has not finished by then is stopped, reported as failed, and the real brain is free again. */
export const REHEARSAL_DEADLINE_MS = 7 * 60_000;
/** The longest the real brain waits for a rehearsal, even if the rehearsal never lets go. */
const HOLD_LIMIT_MS = REHEARSAL_DEADLINE_MS + 60_000;

export interface RehearsalRunnerOptions extends Omit<RehearsalOptions, 'recorded' | 'at' | 'freeTurn' | 'wallClock'> {
  readonly load: (query: RehearsalRequest) => Promise<RecordedEvent[]>;
  /** True while the real brain is in a tick or a scheduled run. */
  readonly brainBusy?: () => boolean;
  /** Model-aware preflight worst-case cost for a rehearsed wake; null when verified pricing is unavailable. */
  readonly wakePreflightDkk?: () => number | null | Promise<number | null>;
}

/**
 * One rehearsal at a time, refused while the real brain is busy and when its worst case would pass the monthly cap. While it runs,
 * `active` is true, and the serving backend holds its real brain back (see `holdWhileRehearsing`).
 */
export function createRehearsalRunner(options: RehearsalRunnerOptions) {
  let active = false;
  return {
    get active(): boolean { return active; },
    async run(request: RehearsalRequest): Promise<{ readonly status: 'done' | 'refused' | 'failed'; readonly text: string }> {
      const refused = (text: string) => ({ status: 'refused' as const, text: `Refused: ${text}\n` });
      if (active) return refused('another rehearsal is running.');
      if (request.wake && !options.wake) return refused('the wake can only be rehearsed inside the serving backend.');
      active = true;
      // The seven-minute deadline is shorter than the shared ten-minute worker lease.
      const token = randomUUID();
      try {
        if (!await options.proactive.runs.acquireWorker(token, new Date())) return refused('another PI worker is active.');
        if (options.brainBusy?.()) return refused('a real PI wake is running; try again in a minute.');
        // A hung read, scorer or wake must not hold the real brain: at the deadline the run is aborted and the hold released.
        const deadline = AbortSignal.timeout(REHEARSAL_DEADLINE_MS);
        const attempt = attemptRun(request, deadline);
        attempt.catch(() => undefined);
        const expired = new Promise<'expired'>((resolve) => deadline.addEventListener('abort', () => resolve('expired'), { once: true }));
        const outcome = await Promise.race([attempt, expired]);
        if (outcome !== 'expired') return outcome;
        return {
          status: 'failed',
          text: `Failed: the rehearsal passed its ${REHEARSAL_DEADLINE_MS / 60_000}-minute deadline and was stopped. The real brain is free again; any model spend so far is stored as rehearsal spend.\n`,
        };
      } finally {
        await options.proactive.runs.releaseWorker(token).catch(() => undefined);
        active = false;
      }
    },
  };

  async function attemptRun(request: RehearsalRequest, signal: AbortSignal): Promise<{ readonly status: 'done' | 'refused'; readonly text: string }> {
    const refused = (text: string) => ({ status: 'refused' as const, text: `Refused: ${text}\n` });
    // A look needs no recorded events: without --ids or --since it runs over an empty queue.
    const recorded = request.ids || request.since ? await options.load(request) : [];
    if (recorded.length === 0 && !request.look) return { status: 'done', text: 'No recorded events match. Nothing was rehearsed.\n' };
    const at = request.at ?? new Date(Math.max(...recorded.map(({ event }) => event.receivedAt.getTime())) + 1_000);
    const settings = await options.proactive.settings.read();
    const batches = Math.ceil(Math.min(recorded.length, MAX_SCORED_PER_SCREEN) / SCORE_BATCH_SIZE);
    const gate = await options.route?.claimable();
    if (gate && 'blocked' in gate) return refused('the PI route is paused or unavailable.');
    const direct = gate?.pin.route === 'direct';
    if (direct && (!options.pi || !options.brainSelection?.()?.underlyingModel)) return refused('the PI model is unavailable.');
    const wakePreflightDkk = request.wake
      ? (options.wakePreflightDkk ? await options.wakePreflightDkk() : PI_WAKE_PREFLIGHT_DKK)
      : 0;
    if (wakePreflightDkk === null) {
      return refused('verified pricing for the active PI model is unavailable.');
    }
    // Reserve the maximum UTF-8 bytes per UTF-16 code unit without reading any personal context for preflight.
    const scoring = direct ? options.pi!.scorer.worstCaseDkk(SCORE_BATCH_SIZE, '界'.repeat(MAX_RANKING_PAYLOAD))
      : scorerWorstCaseDkk(SCORE_BATCH_SIZE, MAX_RANKING_PAYLOAD * 3);
    if (direct && scoring <= 0) return refused('verified pricing for PI screening is unavailable.');
    const worstCaseDkk = batches * scoring + wakePreflightDkk;
    const limitDkk = effectiveProactiveBudget(settings.monthlyBudgetDkk);
    const spentDkk = await options.proactive.spend.monthTotal(monthKey(new Date()));
    if (limitDkk <= 0 || !canRunWithinBudget(limitDkk, spentDkk, worstCaseDkk)) {
      return refused(`${spentDkk.toFixed(2)} of ${limitDkk.toFixed(2)} DKK is spent this month and the rehearsal could cost up to ${worstCaseDkk.toFixed(4)} DKK.`);
    }
    const report = await rehearse({
      ...options, recorded, at, signal, freeTurn: request.freeTurn, look: request.look, wake: request.wake ? options.wake : undefined,
    });
    return { status: 'done', text: formatRehearsal(report, { showWake: request.showWake }) };
  }
}

/**
 * The serving backend's real brain, held back while a rehearsal runs: a tick or a scheduled run waits until the rehearsal is over
 * (at most `HOLD_LIMIT_MS`), so two PI turns never run for the owner at once. `busy` says a real tick or scheduled run is under way; the rehearsal refuses then.
 * Without a running rehearsal every call goes straight through.
 */
export function holdWhileRehearsing(brain: EventConsumer, rehearsing: () => boolean): EventConsumer & { readonly busy: boolean } {
  let inFlight = 0;
  // The wait ends and the count goes up in one synchronous step, so a rehearsal cannot start in between.
  const turn = async <T>(run: () => Promise<T>): Promise<T> => {
    const until = Date.now() + HOLD_LIMIT_MS;
    while (rehearsing() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 1_000));
    inFlight += 1;
    try { return await run(); } finally { inFlight -= 1; }
  };
  return {
    get busy() { return inFlight > 0; },
    wake: () => brain.wake(),
    start: () => brain.start(),
    tick: (signal) => turn(() => brain.tick(signal)),
    ...(brain.enabled ? { enabled: brain.enabled.bind(brain) } : {}),
    ...(brain.deferScheduledSlot ? { deferScheduledSlot: brain.deferScheduledSlot.bind(brain) } : {}),
    // A route read, not a turn: a manual check must be refused while blocked, so it is not held.
    ...(brain.canClaim ? { canClaim: brain.canClaim.bind(brain) } : {}),
    ...(brain.runScheduled ? { runScheduled: (claim, signal) => turn(() => brain.runScheduled!(claim, signal)) } : {}),
  } satisfies EventConsumer & { readonly busy: boolean };
}
