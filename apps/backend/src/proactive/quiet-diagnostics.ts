import type { JarvisQuietReason, UrgentSpacingBypassReason } from '@jarvis/contracts';
import type { DecisionExplanation } from './events/priority/explain.js';
import type { SourceStatus } from './types.js';
import type { WakeLogEntry } from './wake-log.js';

export interface BrainQuietDiagnostic {
  readonly status: 'delivered' | 'quiet' | 'delayed' | 'blocked' | 'failed' | 'unknown';
  readonly reason: JarvisQuietReason | null;
  readonly summary: string;
  readonly lastSuccessfulCheckAt: string | null;
  readonly deliveryConfirmed: boolean;
  readonly deliveryEvidence: 'chat_message' | 'none';
  readonly lastUrgentSpacingBypass?: { readonly at: string; readonly reason: UrgentSpacingBypassReason };
  readonly sourceHealth: {
    readonly missing: readonly string[];
    readonly stale: readonly string[];
    readonly failed: readonly string[];
    readonly disabled: readonly string[];
  };
}

export interface WakeQuietDiagnostic {
  readonly quietReason: JarvisQuietReason | null;
  readonly deliveryConfirmed: boolean;
  readonly lastSuccessfulCheckAt: string | null;
}

export interface EventExplainQuietDiagnostic {
  readonly quietReason: JarvisQuietReason | null;
  readonly deliveryConfirmed: boolean;
}

export interface BrainQuietInput {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly budgetState: 'ok' | 'warn' | 'exhausted';
  readonly slotsRemaining: number;
  readonly slotsQuiet: boolean;
  readonly lastTick: { readonly at: string; readonly outcome: string } | null;
  readonly lastWake: { readonly at: string; readonly outcome: string } | null;
  readonly lastSuccessfulWakeAt: string | null;
  readonly lastOutreach: { readonly at: string; readonly outcome: 'sent' | 'quiet' | 'held'; readonly reason?: string } | null;
  readonly lastDigest: { readonly at: string; readonly outcome: string } | null;
  readonly lastUrgentSpacingBypass?: { readonly at: string; readonly reason: UrgentSpacingBypassReason } | null;
  readonly situation: {
    readonly missingSources: readonly string[];
    readonly staleSources: readonly string[];
    readonly disabledSources: readonly string[];
  };
  readonly sources?: readonly SourceStatus[];
}

function timeOf(value: string | undefined | null): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

// The ticker's real outcomes (`brainTickOutcomes`) plus the older words an earlier ticker wrote. A newer tick with one of these
// says why nothing is going out now, so an older delivery or digest no longer answers "why quiet?".
const budgetTickOutcomes = new Set(['budget_exhausted', 'budget']);
const delayedTickOutcomes = new Set(['spaced', 'daily_budget', 'daily_cap', 'paced', 'waiting', 'quiet_hours', 'slots', 'busy']);
const failedTickOutcomes = new Set(['failed', 'error', 'route_blocked', 'claim_lost']);
const tickSupersedesDelivery = new Set(['off', 'paused', 'no_sources', 'policy_changed', ...budgetTickOutcomes, ...delayedTickOutcomes, ...failedTickOutcomes]);

function delayedSummary(input: BrainQuietInput): string {
  switch (input.lastTick?.outcome) {
    case 'daily_budget': return 'Today\'s background wake allowance is used up; checks resume after the next reset.';
    case 'daily_cap': return 'The daily limit on background turns was reached; checks resume after the next reset.';
    case 'paced': return 'Ordinary checks are spread over the day; the next one runs when the day\'s pace opens it.';
    case 'spaced': return 'The last background wake was too recent; the next check waits for the minimum gap.';
    case 'quiet_hours': return 'Checks are waiting because it is quiet hours.';
    default:
      return input.slotsRemaining === 0
        ? 'Daily background wake allowance is used up until the next reset.'
        : 'Checks are waiting for the next scheduled wake window.';
  }
}

export function classifyBrainQuietDiagnostic(input: BrainQuietInput): BrainQuietDiagnostic {
  const bypassFields = input.lastUrgentSpacingBypass
    ? { lastUrgentSpacingBypass: input.lastUrgentSpacingBypass }
    : {};
  const failedSources = (input.sources ?? [])
    .filter((source) => source.enabled && source.state === 'unavailable' && Boolean(source.reason && !/not_configured|missing|disconnect/i.test(source.reason)))
    .map((source) => source.id)
    .sort();
  const staleFromStore = (input.sources ?? [])
    .filter((source) => source.enabled && source.state === 'stale')
    .map((source) => source.id);
  const missingFromStore = (input.sources ?? [])
    .filter((source) => source.enabled && source.state === 'unavailable' && (!source.reason || /not_configured|missing|disconnect/i.test(source.reason)))
    .map((source) => source.id);
  const disabledFromStore = (input.sources ?? [])
    .filter((source) => !source.enabled || source.state === 'disabled')
    .map((source) => source.id);

  const missing = [...new Set([...input.situation.missingSources, ...missingFromStore])].sort();
  const stale = [...new Set([...input.situation.staleSources, ...staleFromStore])].sort();
  const disabled = [...new Set([...input.situation.disabledSources, ...disabledFromStore])].sort();
  const sourceHealth = { missing, stale, failed: failedSources, disabled };

  const lastSuccessfulCheckAt = input.lastSuccessfulWakeAt
    ?? (input.lastWake?.outcome === 'ok' ? input.lastWake.at : null);

  // Delivery is confirmed ONLY when a real owner-visible message was persisted in chat
  // (never from push-provider acceptance or a completed background check alone).
  // A delivery only answers "why quiet?" while nothing newer says otherwise: a later pause, failure,
  // budget stop, held notice or silent check outranks an older successful message or digest.
  const outreachDelivered = input.lastOutreach?.outcome === 'sent';
  const digestDelivered = input.lastDigest?.outcome === 'digest sent outreach';
  const deliveredAt = Math.max(
    outreachDelivered ? timeOf(input.lastOutreach?.at) : 0,
    digestDelivered ? timeOf(input.lastDigest?.at) : 0,
  );
  const currentBlock = !input.available || input.paused || !input.enabled || input.budgetState === 'exhausted';
  const newerThanDelivery = (at: string | undefined) => timeOf(at) > deliveredAt;
  const supersededByNewerEvidence = currentBlock
    || (input.lastTick !== null && newerThanDelivery(input.lastTick.at) && tickSupersedesDelivery.has(input.lastTick.outcome))
    || (input.lastWake !== null && newerThanDelivery(input.lastWake.at))
    || (input.lastOutreach !== null && !outreachDelivered && newerThanDelivery(input.lastOutreach.at))
    || (input.lastDigest !== null && !digestDelivered && newerThanDelivery(input.lastDigest.at));
  const deliveryConfirmed = (outreachDelivered || digestDelivered) && !supersededByNewerEvidence;
  const deliveryEvidence = deliveryConfirmed ? 'chat_message' as const : 'none' as const;

  if (deliveryConfirmed) {
    return {
      status: 'delivered',
      reason: null,
      summary: outreachDelivered
        ? 'Jarvis sent a message to chat on its latest wake.'
        : 'Jarvis delivered a scheduled digest message to chat.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: true,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (!input.available) {
    return {
      status: 'blocked',
      reason: 'unknown',
      summary: 'Background PI is not wired on this backend.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (input.paused || !input.enabled || input.lastTick?.outcome === 'off' || input.lastTick?.outcome === 'paused') {
    return {
      status: 'blocked',
      reason: 'paused',
      summary: input.paused
        ? 'Proactive monitoring is paused.'
        : 'Background PI is currently switched off.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (input.budgetState === 'exhausted' || budgetTickOutcomes.has(input.lastTick?.outcome ?? '') || input.lastWake?.outcome === 'budget_exhausted') {
    return {
      status: 'blocked',
      reason: 'budget',
      summary: 'Jarvis stayed quiet because the monthly proactive or PI budget ceiling was reached.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (input.lastOutreach?.outcome === 'held') {
    const heldReason = input.lastOutreach.reason?.toLowerCase() ?? '';
    const isDeliveryFailure = heldReason.includes('deliver') || heldReason.includes('push') || heldReason.includes('write') || heldReason.includes('failed');
    return {
      status: isDeliveryFailure ? 'failed' : 'quiet',
      reason: isDeliveryFailure ? 'failed_delivery' : 'filtered',
      summary: input.lastOutreach.reason ?? 'A candidate update was held before delivery.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (failedTickOutcomes.has(input.lastTick?.outcome ?? '') || (input.lastWake && input.lastWake.outcome !== 'ok')) {
    return {
      status: 'failed',
      reason: failedSources.length > 0 ? 'failed_source' : 'failed_delivery',
      summary: failedSources.length > 0
        ? `A recent check failed with unhealthy sources: ${failedSources.join(', ')}.`
        : 'The latest background check did not complete cleanly.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (delayedTickOutcomes.has(input.lastTick?.outcome ?? '') || input.slotsRemaining === 0 || input.slotsQuiet) {
    return {
      status: 'delayed',
      reason: 'delayed',
      summary: delayedSummary(input),
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (input.lastTick?.outcome === 'no_sources') {
    return {
      status: 'quiet',
      reason: 'missing_source',
      summary: 'No source is switched on for background checks.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (input.lastTick?.outcome === 'policy_changed') {
    return {
      status: 'quiet',
      reason: 'filtered',
      summary: 'The last check was dropped because the source policy changed while it ran.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (failedSources.length > 0) {
    return {
      status: 'failed',
      reason: 'failed_source',
      summary: `One or more sources reported errors: ${failedSources.join(', ')}.`,
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (missing.length > 0) {
    return {
      status: 'quiet',
      reason: 'missing_source',
      summary: `Expected sources are disconnected or missing: ${missing.join(', ')}.`,
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (stale.length > 0) {
    return {
      status: 'quiet',
      reason: 'stale_source',
      summary: `One or more sources are stale: ${stale.join(', ')}.`,
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (input.lastTick?.outcome === 'idle' || input.lastTick?.outcome === 'empty') {
    return {
      status: 'quiet',
      reason: 'no_new_evidence',
      summary: 'Jarvis checked and found no new events or changes since the previous check.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  if (input.lastOutreach?.outcome === 'quiet' || input.lastDigest?.outcome === 'digest chose silence' || input.lastWake?.outcome === 'ok') {
    return {
      status: 'quiet',
      reason: 'intentional_silence',
      summary: 'Jarvis completed its check and decided nothing warranted interrupting you.',
      lastSuccessfulCheckAt,
      deliveryConfirmed: false,
      deliveryEvidence,
      ...bypassFields,
      sourceHealth,
    };
  }

  return {
    status: 'unknown',
    reason: 'unknown',
    summary: 'No completed background check is recorded yet.',
    lastSuccessfulCheckAt,
    deliveryConfirmed: false,
    deliveryEvidence,
    ...bypassFields,
    sourceHealth,
  };
}

export function classifyWakeQuietDiagnostic(entry: WakeLogEntry): WakeQuietDiagnostic {
  const codes = new Set(entry.outcomes.map((outcome) => outcome.code));
  const deliveryConfirmed = entry.messages.length > 0 || codes.has('sent') || codes.has('asked');
  const failed = codes.has('failed') || codes.has('running') || codes.has('unknown');
  const lastSuccessfulCheckAt = failed ? null : entry.at;

  if (deliveryConfirmed) {
    return { quietReason: null, deliveryConfirmed: true, lastSuccessfulCheckAt };
  }
  if (codes.has('exhausted')) {
    return { quietReason: 'budget', deliveryConfirmed: false, lastSuccessfulCheckAt };
  }
  if (codes.has('failed') || codes.has('write_failed')) {
    return { quietReason: 'failed_delivery', deliveryConfirmed: false, lastSuccessfulCheckAt: null };
  }
  if (codes.has('held')) {
    return { quietReason: 'filtered', deliveryConfirmed: false, lastSuccessfulCheckAt };
  }
  if (codes.has('quiet') || codes.has('profile') || codes.has('calendar') || codes.has('task')) {
    const unchanged = entry.outcomes.some((outcome) => outcome.code === 'quiet' && outcome.reason === 'unchanged');
    return {
      quietReason: unchanged ? 'no_new_evidence' : 'intentional_silence',
      deliveryConfirmed: false,
      lastSuccessfulCheckAt,
    };
  }
  return {
    quietReason: failed ? 'unknown' : 'intentional_silence',
    deliveryConfirmed: false,
    lastSuccessfulCheckAt,
  };
}

export function classifyEventExplainQuietDiagnostic(
  explanation: Pick<DecisionExplanation, 'state' | 'outcome' | 'nextStep' | 'why'>,
): EventExplainQuietDiagnostic {
  const outcome = explanation.outcome ?? '';

  if (explanation.state === 'handled') {
    if (outcome === 'x:inbox_only') return { quietReason: null, deliveryConfirmed: false };
    if (outcome === 'x:chat_saved' || outcome === 'background_outreach:sent' || outcome === 'digest sent outreach') {
      return { quietReason: null, deliveryConfirmed: true };
    }
    if (outcome.startsWith('held_notice_sent:delivery_error')) {
      return { quietReason: 'failed_delivery', deliveryConfirmed: false };
    }
    if (outcome.startsWith('held_notice_sent:')) {
      return { quietReason: null, deliveryConfirmed: true };
    }
    if (outcome.startsWith('background_outreach:held:delivery_error')) {
      return { quietReason: 'failed_delivery', deliveryConfirmed: false };
    }
    if (outcome.startsWith('background_outreach:held:') || outcome === 'digest outreach held' || outcome.startsWith('quiet_after_hold:')) {
      if (outcome.includes('budget')) return { quietReason: 'budget', deliveryConfirmed: false };
      if (outcome.includes('pause')) return { quietReason: 'paused', deliveryConfirmed: false };
      return { quietReason: 'filtered', deliveryConfirmed: false };
    }
    if (outcome === 'background_outreach:quiet:unchanged') {
      return { quietReason: 'no_new_evidence', deliveryConfirmed: false };
    }
    if (outcome.startsWith('background_outreach:quiet') || outcome.startsWith('digest chose silence')) {
      return { quietReason: 'intentional_silence', deliveryConfirmed: false };
    }
    return { quietReason: 'intentional_silence', deliveryConfirmed: false };
  }

  if (explanation.state === 'closed_below_floor' || explanation.state === 'collapsed') {
    return { quietReason: 'filtered', deliveryConfirmed: false };
  }

  if (explanation.state === 'waiting') {
    if (outcome.startsWith('background_outreach:held:delivery_error')) {
      return { quietReason: 'failed_delivery', deliveryConfirmed: false };
    }
    if (outcome.startsWith('background_outreach:held:')) {
      if (outcome.includes('budget')) return { quietReason: 'budget', deliveryConfirmed: false };
      if (outcome.includes('pause')) return { quietReason: 'paused', deliveryConfirmed: false };
      return { quietReason: 'filtered', deliveryConfirmed: false };
    }
    return { quietReason: 'delayed', deliveryConfirmed: false };
  }

  if (outcome === 'stale' || outcome === 'baseline') return { quietReason: 'filtered', deliveryConfirmed: false };
  const lowered = `${outcome} ${explanation.why}`.toLowerCase();
  if (lowered.includes('budget')) return { quietReason: 'budget', deliveryConfirmed: false };
  if (lowered.includes('pause')) return { quietReason: 'paused', deliveryConfirmed: false };
  if (lowered.includes('stale')) return { quietReason: 'stale_source', deliveryConfirmed: false };
  if (lowered.includes('missing') || lowered.includes('disconnect')) return { quietReason: 'missing_source', deliveryConfirmed: false };
  if (lowered.includes('delivery')) return { quietReason: 'failed_delivery', deliveryConfirmed: false };
  if (lowered.includes('error') || lowered.includes('fail')) return { quietReason: 'failed_source', deliveryConfirmed: false };
  if (lowered.includes('unchanged') || lowered.includes('no new')) return { quietReason: 'no_new_evidence', deliveryConfirmed: false };
  return { quietReason: 'unknown', deliveryConfirmed: false };
}
