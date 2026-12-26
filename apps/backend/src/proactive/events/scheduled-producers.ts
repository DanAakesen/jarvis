import { createHash } from 'node:crypto';
import type { UsageStore } from '../../core/usage.js';
import { copenhagenDateStart, dayKey, localTimeLabel, shiftDate } from '../time.js';
import type { ProactiveSource, SourceFact, SourceId, SourceResult, SourceStatus } from '../types.js';
import type { ProactiveSettings } from '../types.js';
import type { EventQueueStore } from './event-queue.js';
import { contentText, EVENT_CONTENT_KEY, eventContent } from './content.js';
import { newsDetail } from './news-evidence.js';
import { digestFact } from './digest.js';
import { clashEvents, factEvent } from './producers.js';
import { contextOnlyReason, NEWS_EVENT_MAX_AGE_MS, type ProactiveEventSink } from './types.js';

const SIX_HOURS_MS = 6 * 60 * 60_000;
const FIFTEEN_MINUTES_MS = 15 * 60_000;
const SOURCE_TIMEOUT_MS = 20_000;
const MAX_SEEN = 2_000;
/** Bounds the burst when a feed is read for the first time or after a long gap; the scorer and the daily limits bound the rest. */
const MAX_NEWS_PER_POLL = 12;
const SPIKE_MIN_DKK = 15;
const SPIKE_FACTOR = 3;
const digestObservationSources = new Set<SourceId>(['todos', 'health', 'nutrition']);
const observationEventSources = new Set<SourceId>([
  'news', 'travel', 'memory', 'location',
]);
const CHANGED_FACTS_IN_CONTENT = 5;

const factKey = (fact: SourceFact) => fact.identity ?? fact.ref;
const factState = (fact: SourceFact) => createHash('sha256')
  .update(JSON.stringify([fact.text, fact.startsAt ?? null, fact.endsAt ?? null, fact.dueAt ?? null])).digest('hex').slice(0, 16);
function snapshotOf(facts: readonly SourceFact[]): Map<string, string> {
  return new Map(facts.slice(0, 64).map(fact => [factKey(fact), factState(fact)]));
}

/**
 * The facts that are new or different since the last poll in this process, or the current ones when there is no earlier poll
 * to compare with. Location text is raw coordinates, so its label stands in for it.
 */
function changedFactsContent(
  source: SourceId, facts: readonly SourceFact[], previous: ReadonlyMap<string, string> | undefined,
): string | undefined {
  const changed = previous ? facts.filter(fact => previous.get(factKey(fact)) !== factState(fact)) : facts;
  const shown = (changed.length > 0 ? changed : facts).slice(0, CHANGED_FACTS_IN_CONTENT);
  const rest = (changed.length > 0 ? changed : facts).length - shown.length;
  return eventContent(
    changed.length > 0 && previous ? 'Changed items' : 'Current items',
    ...shown.map(fact => contentText(source === 'location' ? fact.label : fact.text, 100)),
    rest > 0 ? `+${rest} more` : undefined,
  );
}

export interface ProducerLogger {
  warn?: (data: Record<string, unknown>, message: string) => void;
}

/** Today's spend against the average of the previous seven days; a spike needs both a floor and a multiple. */
export function detectCostSpike(
  todayDkk: number,
  previousWeekDkk: number,
): { todayDkk: number; usualDkk: number } | undefined {
  const usualDkk = previousWeekDkk / 7;
  return todayDkk >= SPIKE_MIN_DKK && todayDkk >= SPIKE_FACTOR * Math.max(usualDkk, 1)
    ? { todayDkk, usualDkk } : undefined;
}

/** A spend check every six hours, aligned to the clock; one spike event a day at most. */
export function createCostSpikeProducer(options: {
  sink: ProactiveEventSink;
  usageStore: Required<Pick<UsageStore, 'totalCostDkk'>>;
  now: () => Date;
  intervalMs?: number;
  logger?: ProducerLogger;
  allowed?: () => Promise<boolean>;
}) {
  const interval = options.intervalMs ?? SIX_HOURS_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  async function fire() {
    const now = options.now();
    try {
      if (options.allowed && !await options.allowed()) return;
      const today = dayKey(now);
      const midnight = copenhagenDateStart(today);
      const [todayDkk, previousWeekDkk] = await Promise.all([
        options.usageStore.totalCostDkk(midnight, now),
        options.usageStore.totalCostDkk(copenhagenDateStart(shiftDate(today, -7)), midnight),
      ]);
      const spike = detectCostSpike(todayDkk, previousWeekDkk);
      if (spike) {
        await options.sink.enqueue({
          source: 'cost', kind: 'spike.daily', dedupeKey: `cost:spike:${today}`,
          summary: `Spend today is ${spike.todayDkk.toFixed(0)} DKK against about ${spike.usualDkk.toFixed(0)} DKK a day over the last week.`,
          detail: { todayDkk: Math.round(spike.todayDkk), usualDkk: Math.round(spike.usualDkk) },
          occurredAt: now,
        });
      }
    } catch {
      options.logger?.warn?.({ reason: 'cost_spike_event_failed' }, 'proactive.event_producer');
    }
  }

  function schedule() {
    if (stopped) return;
    const now = options.now().getTime();
    const next = new Date((Math.floor(now / interval) + 1) * interval);
    timer = setTimeout(() => {
      timer = undefined;
      void fire().finally(schedule);
    }, next.getTime() - now);
    timer.unref();
  }

  return {
    start() { schedule(); },
    stop() { stopped = true; if (timer) clearTimeout(timer); },
    fire,
  };
}

/**
 * The regular poll updates situation snapshots and finds calendar clashes. Production Google changes
 * use their own durable provider cursors so a bounded situation sample never limits event discovery.
 */
export function createSourceChangePoller(options: {
  pollWatches?: ((sink: ProactiveEventSink, signal: AbortSignal) => Promise<void>) | undefined;
  sources: readonly ProactiveSource[];
  sink: ProactiveEventSink;
  queue: Pick<EventQueueStore, 'hasSource'>;
  now: () => Date;
  intervalMs?: number;
  firstPollDelayMs?: number;
  logger?: ProducerLogger;
  settings: () => Promise<ProactiveSettings>;
  allowed?: () => Promise<boolean>;
  googleChanges?: (source: 'mail' | 'calendar', generation: string, signal: AbortSignal) => Promise<void>;
  googleSourceStatuses?: () => Promise<readonly SourceStatus[]>;
  directPoll?: () => Promise<boolean>;
  observe?: (source: SourceId, result: SourceResult, signal: AbortSignal, directReadAt?: Date) => Promise<{
    readonly changed: boolean;
    readonly baseline: boolean;
    readonly admissible: boolean;
  }>;
}) {
  const seen = new Set<string>();
  const baselined = new Set<string>();
  const digestBaselined = new Set<SourceId>();
  const digestSeen = new Map<string, unknown>();
  // What each polled source showed last time in this process, so a change event can name what changed.
  const factSnapshots = new Map<SourceId, Map<string, string>>();
  const disabled = new Set<string>();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling: Promise<void> | undefined;
  let stopped = false;

  // New articles from the last 48 hours go to PI, newest first and a few per poll, on the first read of a feed, after a gap
  // and after a restart alike. The queue's identity and material check keeps a story that was already queued or reviewed from
  // coming back, so a restart replays nothing. After a restart `newsVersions` is empty, so the newest stories are offered to the
  // queue again; the sink reports a duplicate as not inserted, and only a story the queue took counts toward the cap, so
  // those do not hold back older ones. A sink that reports nothing counts every offer. An article that is left over waits for
  // the next poll while it is in the window.
  const newsVersions = new Map<string, string>();
  async function collectNews(batch: NonNullable<SourceResult['newsBatch']>, now: Date) {
    const oldest = now.getTime() - NEWS_EVENT_MAX_AGE_MS;
    const articles = batch.articles
      .filter(article => article.publishedAt.getTime() >= oldest)
      .sort((left, right) => right.publishedAt.getTime() - left.publishedAt.getTime());
    let queued = 0;
    for (const article of articles) {
      const dedupeKey = 'news:article:' + article.key;
      const detail = newsDetail(article.evidence);
      const version = [...detail.feedVersions].sort().join(',');
      if (newsVersions.get(dedupeKey) === version) continue;
      if (queued >= MAX_NEWS_PER_POLL) break;
      const result = await options.sink.enqueue({
        source: 'news', kind: 'observation.changed', dedupeKey, material: article.key,
        summary: 'News article', occurredAt: article.publishedAt,
        signals: { importance: article.priority },
        detail,
      });
      if (!result || result.inserted || result.updated) queued += 1;
      newsVersions.set(dedupeKey, version);
      if (newsVersions.size > MAX_SEEN) newsVersions.delete(newsVersions.keys().next().value!);
    }
  }

  const deadline = () => AbortSignal.any([controller.signal, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]);
  // Reads remain concurrent. Each observation updates the same owner revision. On direct
  // give each writer its own turn and timeout, without refreshing the age of its evidence.
  let writing = Promise.resolve();
  function observe(source: SourceId, result: SourceResult, readSignal: AbortSignal, directReadAt?: Date) {
    const write = async () => {
      const signal = directReadAt ? deadline() : readSignal;
      try {
        if (directReadAt) signal.throwIfAborted();
        return await options.observe!(source, result, signal, directReadAt);
      } catch (error) {
        if (directReadAt && stopped) throw error;
        const { number, code } = (error ?? {}) as { number?: unknown; code?: unknown };
        const failure = signal.aborted ? 'timeout' : code === 'conflict' || code === 'invalid' || code === 'unavailable' ||
          code === 'redacted' ? code : typeof number === 'number' ? 'sql' : 'other';
        options.logger?.warn?.({
          reason: 'source_observe_failed', source, stage: 'observe',
          ...(directReadAt ? { failure, sourceState: result.state } : {}),
          ...(typeof number === 'number' && Number.isInteger(number) && number >= 0 && number <= 65535
            ? { sqlNumber: number } : {}),
        }, 'proactive.event_producer');
        throw error;
      }
    };
    if (!directReadAt) return write();
    // Never start a write with a provider response that arrived after its deadline.
    if (readSignal.aborted && !stopped) {
      options.logger?.warn?.({ reason: 'source_read_timeout', source }, 'proactive.event_source');
    }
    readSignal.throwIfAborted();
    const next = writing.then(write);
    writing = next.then(() => undefined, () => undefined);
    return next;
  }

  async function pollSource(source: ProactiveSource, settings: ProactiveSettings, direct: boolean) {
    const timeout = deadline();
    const now = options.now();
    let result: SourceResult;
    try {
      result = await source.read({ now, signal: timeout, settings });
    } catch {
      if (controller.signal.aborted) throw new DOMException('Polling stopped', 'AbortError');
      result = {
        source: source.id,
        state: 'unavailable',
        reason: timeout.aborted ? 'timeout' : 'read_failed',
        facts: [],
        observedAt: now.toISOString(),
      };
      options.logger?.warn?.({ reason: result.reason ?? 'read_failed', source: source.id }, 'proactive.event_source');
    }
    const newsBatch = result.newsBatch;
    if (newsBatch) { result = { ...result }; delete result.newsBatch; }
    const observation = options.observe ? await observe(source.id, result, timeout, direct ? now : undefined) : undefined;
    if (observation?.admissible === false) return;
    if (source.id === 'news' && newsBatch && observation) {
      await collectNews(newsBatch, now);
      return;
    }
    if (source.id === 'calendar' && result.state === 'ok' && settings.sources.weather && options.observe) {
      const weather = options.sources.find(entry => entry.id === 'weather');
      if (weather) {
        try {
          const weatherSignal = direct ? deadline() : timeout;
          if (direct) weatherSignal.throwIfAborted();
          const forecast = await weather.read({ now, signal: weatherSignal, settings, calendarFacts: result.facts });
          if (forecast.reason !== 'daily_forecast_reserved') {
            if (direct) await observe('weather', forecast, weatherSignal, now);
            else await options.observe('weather', forecast, timeout);
          }
        } catch {
          if (!direct || !stopped) options.logger?.warn?.({ reason: 'source_poll_failed', source: 'weather' }, 'proactive.event_producer');
        }
      }
    }
    if (digestObservationSources.has(source.id)) {
      if (result.state !== 'ok' || !observation) return;
      const baseline = !digestBaselined.has(source.id) && !await options.queue.hasSource(source.id);
      const today = dayKey(now);
      const facts = source.id === 'health' ? result.facts.filter(fact => fact.ref === `training:workouts:${today}`)
        : source.id === 'nutrition' ? result.facts.filter(fact => fact.ref === `nutrition:day:${today}`)
        : result.facts;
      if (source.id === 'nutrition' && !facts.length && localTimeLabel(now) >= '18:00') facts.push({
        ref: `nutrition:day:${today}`, kind: 'nutrition', label: "No meals recorded yet today",
        text: 'Jarvis has no meal entries for this date. Unlogged meals and actual intake are unknown.',
        observedAt: now.toISOString(), taskScope: 'personal',
      });
      if (baseline && !facts.length) {
        await options.sink.enqueue({
          source: source.id, kind: 'observation.baseline', dedupeKey: `${source.id}:digest-baseline`,
          summary: `${source.label} change tracking initialised.`, occurredAt: now, baseline: true,
        });
      }
      for (const fact of facts) {
        const event = digestFact(source.id, fact, now, baseline, settings.schedule);
        if (digestSeen.get(event.dedupeKey) === event.material) continue;
        await options.sink.enqueue(event);
        digestSeen.set(event.dedupeKey, event.material);
        if (digestSeen.size > MAX_SEEN) digestSeen.delete(digestSeen.keys().next().value as string);
      }
      digestBaselined.add(source.id);
      return;
    }
    if (source.id !== 'mail' && source.id !== 'calendar') {
      const kind = result.state === 'ok' ? 'observation.changed' : 'observation.unavailable';
      if (contextOnlyReason({ source: source.id, kind, detail: { reason: result.reason } })) return;
      const previousFacts = factSnapshots.get(source.id);
      if (result.state === 'ok') factSnapshots.set(source.id, snapshotOf(result.facts));
      // A full projection can lose the last successful status on failure. An empty success has no
      // authority receipts either. Keep a processed marker, distinct from other events such as watch changes.
      const tracked = observationEventSources.has(source.id);
      if (observation && tracked && result.state === 'ok' && !result.facts.length && !baselined.has(source.id)) {
        await options.sink.enqueue({
          source: source.id, kind: 'observation.baseline', dedupeKey: `${source.id}:source-baseline`, material: 'empty',
          summary: `${source.label} change tracking initialised.`, occurredAt: now, baseline: true,
        });
        baselined.add(source.id);
      }
      const recovered = observation?.changed && observation.baseline && tracked && result.state === 'ok' &&
        result.facts.length > 0 && (baselined.has(source.id) || await options.queue.hasSource(source.id, 'observation.baseline'));
      if (observation?.changed && (!observation.baseline || recovered) && (result.state !== 'ok' || tracked)) {
        const material = {
          state: result.state,
          reason: result.reason,
          facts: result.facts.slice(0, 16).map((fact) => [
            createHash('sha256').update(fact.identity ?? fact.ref).digest('hex').slice(0, 32),
            createHash('sha256').update(JSON.stringify([
              fact.text, fact.startsAt ?? null, fact.endsAt ?? null, fact.dueAt ?? null,
            ])).digest('hex').slice(0, 32),
            fact.startsAt ?? null,
            fact.endsAt ?? null,
            fact.dueAt ?? null,
          ]),
        };
        const fingerprint = createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 40);
        const content = result.state === 'ok' ? changedFactsContent(source.id, result.facts, previousFacts) : undefined;
        await options.sink.enqueue({
          source: source.id,
          kind,
          identity: `source-observation:${source.id}`,
          material,
          dedupeKey: `${source.id}:observation:${fingerprint}`,
          summary: result.state === 'ok'
            ? `${source.label} has a material change to review.`
            : `${source.label} could not be refreshed${result.reason ? `: ${result.reason}` : ''}.`,
          detail: {
            sourceState: result.state, reason: result.reason, refCount: result.facts.length,
            ...(content ? { [EVENT_CONTENT_KEY]: content } : {}),
          },
          occurredAt: now,
        });
      }
      return;
    }
    if (result.state !== 'ok') return;
    const id = source.id;
    const events = [
      ...(options.googleChanges ? [] : result.facts.map((fact) => factEvent(id, fact, now))),
      // Overlapping calendar entries are found in the facts just read; there is no second read.
      ...(id === 'calendar' ? clashEvents(result.facts, now) : []),
    ];
    const baseline = !baselined.has(id) && !await options.queue.hasSource(id);
    if (baseline && events.length === 0) {
      await options.sink.enqueue({
        source: id, kind: 'observation.baseline', dedupeKey: `${id}:source-baseline`,
        summary: `${source.label} change tracking initialised.`, occurredAt: now, baseline: true,
      });
    }
    for (const event of events) {
      if (seen.has(event.dedupeKey)) continue;
      await options.sink.enqueue({ ...event, baseline });
      seen.add(event.dedupeKey);
      if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value as string);
    }
    baselined.add(id);
  }

  async function poll() {
    if (options.allowed && !await options.allowed()) return;
    const settings = await options.settings();
    const direct = await options.directPoll?.() === true;
    for (const source of options.sources) {
      if (!settings.sources[source.id]) {
        disabled.add(source.id);
      } else if (disabled.delete(source.id)) {
        if (source.id === 'news') newsVersions.clear();
        for (const key of seen) {
          if (key.startsWith(`${source.id}:`)) seen.delete(key);
        }
      }
    }
    const enabled = options.sources.filter((source) =>
      source.id !== 'weather' && !settings.paused && settings.sources[source.id] &&
      (source.id === 'mail' || source.id === 'calendar' || options.observe !== undefined));
    if (options.pollWatches && !settings.paused && settings.sources.notes && settings.sources.news) {
      try { await options.pollWatches(options.sink, controller.signal); }
      catch { options.logger?.warn?.({ reason: 'watch_poll_failed' }, 'proactive.event_producer'); }
    }
    let googleStatuses: Promise<readonly SourceStatus[]> | undefined;
    for (let offset = 0; offset < enabled.length && !stopped; offset += 3) {
      await Promise.all(enabled.slice(offset, offset + 3).map(async (source) => {
        if (stopped) return;
        try {
          if (options.googleChanges && (source.id === 'mail' || source.id === 'calendar')) {
            const statuses = await (googleStatuses ??= options.googleSourceStatuses?.());
            const generation = statuses?.find(item => item.id === source.id)?.invalidatedAt ?? 'initial';
            try { await options.googleChanges(source.id, generation, controller.signal); }
            catch { options.logger?.warn?.({ reason: 'google_sync_failed', source: source.id }, 'proactive.event_source'); }
            if (stopped) return;
          }
          await pollSource(source, settings, direct);
        }
        catch {
          if (!direct || !stopped) options.logger?.warn?.({ reason: 'source_poll_failed', source: source.id }, 'proactive.event_producer');
        }
      }));
    }
  }

  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      polling = poll().finally(() => { polling = undefined; schedule(options.intervalMs ?? FIFTEEN_MINUTES_MS); });
    }, delay);
    timer.unref();
  }

  return {
    start() { schedule(options.firstPollDelayMs ?? 30_000); },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller.abort();
      await polling;
    },
    poll,
  };
}
