import { canForceXWatchPromptWake, createPiBackgroundSlotService } from '../../pi/activation-slots.js';
import type sql from 'mssql';
import type { FastifyBaseLogger } from 'fastify';
import type { ActivityAlert } from '../../alerts.js';
import type { ModelCatalogueReader } from '../../core/model-catalog.js';
import type { SettingsStore } from '../../core/settings.js';
import type { UsageStore } from '../../core/usage.js';
import { createProactiveEventStore } from '../../database/proactive-event-store.js';
import { createProactiveOutreachStore } from '../../database/proactive-outreach-store.js';
import type { SystemPushOutcome, SystemPushRequest } from '../push-delivery.js';
import type { ProactiveStore } from '../store.js';
import type { ProactiveSource, RunClaim, ScheduledRunResult } from '../types.js';
import { createNowCardChannel, createPushChannel } from './channels.js';
import { createMemoryEventQueueStore } from './event-queue.js';
import { createMemoryOutreachStore, type OutreachStore } from './outreach-store.js';
import { createEventPipeline } from './pipeline.js';
import { createFoundryEventReasoner } from './reasoner.js';
import { createCostSpikeProducer, createSourceChangePoller } from './scheduled-producers.js';
import { ConfigurationError } from '../../configuration-error.js';
import type { EventQueueStore } from './event-queue.js';
import { eventSourceSwitches, contextOnlyReason, type OutreachChannel, type ProactiveEventSink } from './types.js';
import type { PiSituationService } from '../../pi/situation.js';
import { readBrainRoute } from '../../pi/brain/route.js';
import type { GoogleApiClient } from '../../google/api-client.js';
import { createGoogleChangeStore } from '../../database/google-change-store.js';
import { createGoogleChanges } from './google-changes.js';
import { explainEvents, type DecisionExplanation } from './priority/explain.js';
import type { EventExplainQuery } from './priority/types.js';

/** What reads the queue: the old one-shot pipeline, or the PI brain. */
export interface EventConsumer {
  wake(): void;
  start(): Promise<void>;
  tick(signal: AbortSignal): Promise<unknown>;
  enabled?(signal: AbortSignal): Promise<boolean>;
  runScheduled?(
    claim: RunClaim<{ id: string; slot: string | null; trigger: 'scheduled' | 'catchup' | 'manual' }>,
    signal?: AbortSignal,
  ): Promise<ScheduledRunResult>;
  deferScheduledSlot?(slot: string, now: Date): Promise<boolean>;
  /** False while new work may not be claimed, so a manual run is refused before it exists. */
  canClaim?(): Promise<boolean>;
}

export interface EventPathOptions {
  rankingContext?: import('./priority/service.js').PriorityServiceOptions['context'];
  pollWatches?: ((sink: ProactiveEventSink, signal: AbortSignal) => Promise<void>) | undefined;
  /** The old one-shot pipeline (switched off in production, deleted with #1887). */
  enabled: boolean;
  /** The PI brain reads the queue instead. It cannot run together with the old pipeline: two readers would split the events. */
  brain?: ((queue: EventQueueStore) => EventConsumer) | undefined;
  ownerObjectId: string;
  googleApiClient?: GoogleApiClient | undefined;
  settingsStore?: SettingsStore | undefined;
  timeZone?: string | undefined;
  pool?: sql.ConnectionPool | undefined;
  store: ProactiveStore;
  sources: readonly ProactiveSource[];
  situation?: PiSituationService | undefined;
  modelCatalogue?: ModelCatalogueReader | undefined;
  getCredentialToken?: ((scope: string, signal?: AbortSignal) => Promise<string | undefined>) | undefined;
  foundryProjectEndpoint?: string | undefined;
  systemPushSender?: ((request: SystemPushRequest, signal: AbortSignal) => Promise<SystemPushOutcome>) | undefined;
  nowCardFeed?: { record(alert: ActivityAlert): Promise<boolean> } | undefined;
  usageStore?: UsageStore | undefined;
  now: () => Date;
  logger?: FastifyBaseLogger | undefined;
}

export interface EventPath {
  sink: ProactiveEventSink;
  /** Persists proactive outreach records and feedback ratings for /proactive/outreach. */
  outreach?: OutreachStore | undefined;
  tick(signal: AbortSignal): Promise<unknown>;
  start(): Promise<void>;
  stop(): Promise<void>;
  runScheduled?: EventConsumer['runScheduled'];
  deferScheduledSlot?: EventConsumer['deferScheduledSlot'];
  canClaim?: EventConsumer['canClaim'];
  /** Why events were late or dropped, from their stored scores. */
  explain: (query: EventExplainQuery) => Promise<DecisionExplanation[]>;
}

/** How often deduplicated inputs are reported, so an unchanged source polled every tick does not log every tick. */
const DUPLICATE_REPORT_MS = 15 * 60_000;

/** The queue, rules, reasoner, tiers and producers, assembled. Undefined when switched off or not configured. */
export function createEventPath(options: EventPathOptions): EventPath | undefined {
  if (options.enabled && options.brain) {
    throw new ConfigurationError('JARVIS_PROACTIVE_EVENTS_ENABLED (the old one-shot pipeline) and the PI brain both read the event queue; turn the old pipeline off.');
  }
  if (!options.enabled && !options.brain) return undefined;
  const queue = options.pool
    ? createProactiveEventStore(options.pool, options.ownerObjectId) : createMemoryEventQueueStore();
  const outreach: OutreachStore = options.pool
    ? createProactiveOutreachStore(options.pool, options.ownerObjectId, () => options.store.settings.read())
    : createMemoryOutreachStore(undefined, options.store.items);
  let pipeline: EventConsumer;
  if (options.brain) {
    pipeline = options.brain(queue);
  } else {
    if (!options.modelCatalogue || !options.getCredentialToken || !options.foundryProjectEndpoint) {
      options.logger?.warn({ reason: 'model_not_configured' }, 'proactive.events_disabled');
      return undefined;
    }
    const getToken = options.getCredentialToken;
    const channels: OutreachChannel[] = [
      ...(options.nowCardFeed ? [createNowCardChannel(options.nowCardFeed)] : []),
      ...(options.systemPushSender ? [createPushChannel(options.systemPushSender)] : []),
    ];
    pipeline = createEventPipeline({
      queue, outreach, store: options.store, settingsStore: options.settingsStore,
      reasoner: createFoundryEventReasoner({
        modelCatalogue: options.modelCatalogue,
        foundryProjectEndpoint: options.foundryProjectEndpoint,
        getCredentialToken: async (scope, signal) => {
          const token = await getToken(scope, signal);
          if (!token) throw new Error('Model unavailable');
          return token;
        },
        ...(options.logger ? { logger: options.logger } : {}),
      }),
      contextSources: options.sources, channels,
      ...(options.usageStore ? { usageStore: options.usageStore } : {}),
      now: options.now,
      ...(options.logger ? { logger: options.logger } : {}),
    });
  }
  options.situation?.attachEvents(queue, () => pipeline.wake());
  // Inputs the queue already held unchanged, reported apart from the assessments PI admits.
  let duplicates = 0;
  let duplicatesReportedAt = 0;
  const reportDuplicates = () => {
    const at = options.now().getTime();
    if (duplicates === 0 || at - duplicatesReportedAt < DUPLICATE_REPORT_MS) return;
    options.logger?.info({ reason: 'duplicate_inputs', count: duplicates }, 'proactive.events');
    duplicates = 0;
    duplicatesReportedAt = at;
  };
  // The queue's one entrance. An event is not queued while a Proactive source it rests on is switched off: the one its own
  // source follows (GitHub and Worker results follow Factory) or one it declares as evidence (a failed reminder follows
  // Todos). One already queued when the switch goes off is settled by the reader.
  const sink: ProactiveEventSink = {
    async enqueue(event) {
      if (contextOnlyReason(event)) return;
      const resting = eventSourceSwitches(event);
      if (resting.length > 0 || event.source === 'github') {
        const { sources, repositoryEvents } = await options.store.settings.read();
        if (resting.some((source) => !sources[source])) return;
        // Repository events wake nothing unless the owner switched them on (#2238).
        if (event.source === 'github' && repositoryEvents !== true) return;
      }
      const result = await queue.enqueue(event, options.now());
      if (!result.inserted && !result.updated) duplicates += 1;
      if (result.updated || (result.inserted && event.baseline !== true)) pipeline.wake();
      return result;
    },
  };
  // Repository events already queued when they are off (a deploy, or the owner switching them off) are closed unread.
  // Idempotent: it reads the switch each time and closes only what is still pending.
  let closeRepositoryEventsDue = true;
  const closeRepositoryEvents = async () => {
    try {
      const { repositoryEvents } = await options.store.settings.read();
      if (repositoryEvents !== true) {
        const closed = await queue.closePending('github', options.now(), 'rule: repository_events_off');
        if (closed > 0) options.logger?.info({ closed }, 'proactive.repository_events_closed');
      }
      closeRepositoryEventsDue = false;
    } catch {
      options.logger?.warn({ reason: 'repository_events_close_failed' }, 'proactive.events');
    }
  };
  const totalCostDkk = options.usageStore?.totalCostDkk?.bind(options.usageStore);
  const costSpikes = totalCostDkk ? createCostSpikeProducer({
    sink, now: options.now, usageStore: { totalCostDkk },
    ...(options.logger ? { logger: options.logger } : {}),
    ...(pipeline.enabled ? { allowed: () => pipeline.enabled!(AbortSignal.timeout(5_000)).catch(() => false) } : {}),
  }) : undefined;
  const poller = createSourceChangePoller({
    sources: options.sources, pollWatches: options.pollWatches,
    sink, queue, now: options.now,
    settings: () => options.store.settings.read(),
    ...(options.googleApiClient && options.pool ? {
      googleChanges: createGoogleChanges({ google: options.googleApiClient, store: createGoogleChangeStore(options.pool, options.ownerObjectId),
        sink, now: options.now, warn: (source, reason) => options.logger?.warn({ source, reason }, 'proactive.event_source'),
        ...(options.settingsStore ? { settingsStore: options.settingsStore } : {}),
        ...(options.timeZone ? { timeZone: options.timeZone } : {}) }),
      googleSourceStatuses: () => options.store.sources.list(),
    } : {}),
    ...(options.situation ? {
      ...(options.brain ? { directPoll: async () => (await readBrainRoute(options.settingsStore))?.route === 'direct' } : {}),
      observe: (source, result, signal, readAt) => options.situation!.observe(source, result, signal, readAt),
    } : {}),
    ...(pipeline.enabled ? { allowed: () => pipeline.enabled!(AbortSignal.timeout(5_000)).catch(() => false) } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  const unsubscribe = options.store.settings.subscribePreferencesChanged(() => {
    closeRepositoryEventsDue = true;
    pipeline.wake();
  });
  return {
    sink, outreach, runScheduled: pipeline.runScheduled, deferScheduledSlot: pipeline.deferScheduledSlot,
    canClaim: pipeline.canClaim,
    explain: async (query) => {
      const now = options.now();
      const { schedule } = await options.store.settings.read();
      return explainEvents(queue, options.store.priorities, query, now, schedule, options.rankingContext, async () => {
        const slots = createPiBackgroundSlotService({ queue, proactive: options.store, now: () => now });
        return canForceXWatchPromptWake(await slots.status(), now, schedule);
      });
    },
    tick: async (signal) => {
      reportDuplicates();
      if (closeRepositoryEventsDue) await closeRepositoryEvents();
      try {
        const reconciled = await options.situation?.synchronizeFollowUps(AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
        if (reconciled?.changed) pipeline.wake();
      } catch {
        if (signal.aborted) return;
        options.logger?.warn({ reason: 'follow_up_sync_failed' }, 'proactive.events');
      }
      return pipeline.tick(signal);
    },
    async start() {
      await closeRepositoryEvents();
      await pipeline.start();
      costSpikes?.start();
      poller.start();
    },
    async stop() {
      unsubscribe();
      costSpikes?.stop();
      await poller.stop();
    },
  };
}
