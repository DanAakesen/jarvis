import type { UsageEntry, UsageStore } from '../core/usage.js';
import type { ProactiveStore } from '../proactive/store.js';
import { copenhagenDateStart, monthKey } from '../proactive/time.js';
import { brainTurnKinds, type PiStore } from './store.js';

export type SpendSurfaceBasis =
  | 'pi_turn_ledger_estimated_list_price'
  | 'proactive_spend_ledger_estimated_list_price'
  | 'usage_ledger_estimated_list_price'
  | 'partial_unverified'
  | 'unavailable';

export interface PiStatusSpending {
  readonly period: string;
  readonly periods: {
    readonly pi: { readonly key: string; readonly timeZone: 'UTC' };
    readonly usage: { readonly key: string; readonly timeZone: 'UTC' };
    readonly proactive: { readonly key: string; readonly timeZone: 'Europe/Copenhagen' };
  };
  readonly currency: 'DKK';
  readonly effectiveCapDkk: number;
  readonly defaultCapDkk: number;
  readonly capOverridden: boolean;
  readonly surfaces: {
    readonly pi: {
      readonly spentDkk: number;
      readonly turns: number;
      readonly unverifiedTurns?: number;
      readonly conservativeCapReserveDkk?: number;
      readonly verified: boolean;
      readonly basis: SpendSurfaceBasis;
      readonly note: string;
    };
    readonly proactive: {
      readonly spentDkk: number | null;
      readonly wakes: number | null;
      readonly brainTurnDkk: number | null;
      readonly scoringDkk: number | null;
      readonly unverifiedTurns?: number;
      readonly verified: boolean;
      readonly basis: SpendSurfaceBasis;
      readonly note: string;
    };
    readonly realtime: {
      readonly spentDkk: number | null;
      readonly entries: number | null;
      readonly unverifiedEntries: number | null;
      readonly verified: boolean;
      readonly basis: SpendSurfaceBasis;
      readonly note: string;
    };
    readonly mai: {
      readonly spentDkk: number | null;
      readonly entries: number | null;
      readonly unverifiedEntries: number | null;
      readonly verified: boolean;
      readonly basis: SpendSurfaceBasis;
      readonly note: string;
    };
  };
  readonly overlapNote: string;
}

export interface PiStatusSpendingDeps {
  readonly proactive?: Pick<ProactiveStore, 'spend'> | undefined;
  readonly piStore?: Pick<PiStore, 'spendSince'> | undefined;
  readonly usageStore?: Pick<UsageStore, 'list'> | undefined;
  readonly now?: (() => Date) | undefined;
}

function roundDkk(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function summarizeVoiceEntries(entries: readonly UsageEntry[], kind: 'realtime' | 'mai') {
  const matched = entries.filter((entry) => {
    if (entry.role !== 'voice') return false;
    const isMai = entry.metric === 'minutes' || (entry.model?.toLowerCase().includes('transcribe') ?? false);
    return kind === 'mai' ? isMai : !isMai;
  });
  let total = 0;
  let unverified = 0;
  for (const entry of matched) {
    if (entry.costStatus === 'unverified' || entry.costDkk === null) {
      unverified += 1;
    } else {
      total += entry.costDkk;
    }
  }
  const verified = unverified === 0;
  return {
    spentDkk: roundDkk(total),
    entries: matched.length,
    unverifiedEntries: unverified,
    verified,
    basis: (verified ? 'usage_ledger_estimated_list_price' : 'partial_unverified') as SpendSurfaceBasis,
    note: kind === 'mai'
      ? (verified
          ? 'MAI-Transcribe-2-Streaming transcription spend from the usage ledger.'
          : `${unverified} MAI-Transcribe usage ${unverified === 1 ? 'entry is' : 'entries are'} missing verified DKK pricing.`)
      : (verified
          ? 'Realtime Voice session spend from the usage ledger.'
          : `${unverified} Realtime Voice usage ${unverified === 1 ? 'entry is' : 'entries are'} missing verified DKK pricing.`),
  };
}

export async function buildPiStatusSpending(
  input: {
    readonly piSpentDkk: number;
    readonly piTurns: number;
    readonly piUnverifiedTurns?: number | undefined;
    readonly piConservativeCapReserveDkk?: number | undefined;
    readonly piPricingUnverified?: boolean | undefined;
    readonly effectiveCapDkk: number;
    readonly defaultCapDkk: number;
    readonly capOverridden?: boolean;
    readonly piConfigured: boolean;
  },
  deps: PiStatusSpendingDeps,
  signal: AbortSignal,
): Promise<PiStatusSpending> {
  const now = deps.now ? deps.now() : new Date();
  // PI chat turns, the usage ledger and the PI cap run on UTC months; the Proactive spend ledger is keyed by
  // the Copenhagen month. Each surface reads its own boundary, and the response names both periods.
  const proactivePeriod = monthKey(now);
  const period = now.toISOString().slice(0, 7);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const proactiveMonthStart = copenhagenDateStart(`${proactivePeriod}-01`);

  const [proactiveResult, brainResult, usageResult] = await Promise.all([
    deps.proactive
      ? Promise.all([
          deps.proactive.spend.monthTotal(proactivePeriod, 'reported'),
          deps.proactive.spend.monthTotalOfKind(proactivePeriod, 'scoring'),
        ]).then(([total, scoring]) => ({ ok: true as const, total, scoring })).catch(() => ({ ok: false as const }))
      : Promise.resolve({ ok: false as const }),
    deps.piStore
      ? deps.piStore.spendSince(proactiveMonthStart, brainTurnKinds, signal).then((spend) => ({ ok: true as const, spend })).catch(() => ({ ok: false as const }))
      : Promise.resolve({ ok: false as const }),
    deps.usageStore
      ? deps.usageStore.list(monthStart, now, 'month', now).then((report) => ({ ok: true as const, entries: report.entries })).catch(() => ({ ok: false as const }))
      : Promise.resolve({ ok: false as const }),
  ]);

  const brainUnverifiedTurns = brainResult.ok ? (brainResult.spend.unverifiedTurns ?? 0) : 0;
  // A failed or missing brain-turn read leaves the wake count unknown, so the surface can never be verified.
  const proactiveVerified = proactiveResult.ok && brainResult.ok && brainUnverifiedTurns === 0;
  const proactiveSurface = proactiveResult.ok
    ? {
        spentDkk: roundDkk(proactiveResult.total),
        wakes: brainResult.ok ? brainResult.spend.turns : null,
        brainTurnDkk: brainResult.ok ? roundDkk(brainResult.spend.costDkk) : null,
        scoringDkk: roundDkk(proactiveResult.scoring),
        ...(brainUnverifiedTurns > 0 ? { unverifiedTurns: brainUnverifiedTurns } : {}),
        verified: proactiveVerified,
        basis: (proactiveVerified ? 'proactive_spend_ledger_estimated_list_price' : 'partial_unverified') as SpendSurfaceBasis,
        note: proactiveVerified
          ? 'Background PI wakes and event-priority scoring tracked against the Proactive monthly budget.'
          : !brainResult.ok
            ? 'Background PI wake turns could not be read, so the wake count and turn cost are not verified.'
            : `${brainUnverifiedTurns} Background PI wake ${brainUnverifiedTurns === 1 ? 'turn is' : 'turns are'} missing verified DKK pricing.`,
      }
    : {
        spentDkk: null,
        wakes: null,
        brainTurnDkk: null,
        scoringDkk: null,
        verified: false,
        basis: 'unavailable' as const,
        note: 'Proactive spend ledger is unavailable on this backend.',
      };

  const piUnverifiedTurns = input.piUnverifiedTurns ?? 0;
  const piReserve = input.piConservativeCapReserveDkk ?? 0;
  const piPricingUnverified = input.piPricingUnverified === true;
  const piVerified = input.piConfigured && piUnverifiedTurns === 0 && !piPricingUnverified;
  const piBasis: SpendSurfaceBasis = !input.piConfigured
    ? 'unavailable'
    : piVerified
      ? 'pi_turn_ledger_estimated_list_price'
      : 'partial_unverified';
  const piNote = !input.piConfigured
    ? 'PI is not configured on this backend.'
    : piVerified
      ? 'Chat, warm, and smoke PI turns counted against the PI monthly cap.'
      : piUnverifiedTurns > 0
        ? `${piUnverifiedTurns} PI ${piUnverifiedTurns === 1 ? 'turn is' : 'turns are'} missing verified DKK pricing; a conservative cap reserve (${roundDkk(piReserve).toFixed(2)} DKK) is applied against the PI monthly cap.`
        : 'The active PI model does not have verified DKK pricing; new turns record unverified cost and apply a conservative cap reserve.';

  const unavailableVoice = (label: string) => ({
    spentDkk: null,
    entries: null,
    unverifiedEntries: null,
    verified: false,
    basis: 'unavailable' as const,
    note: `Usage ledger is unavailable; ${label} spend cannot be verified.`,
  });

  const realtimeSurface = usageResult.ok
    ? summarizeVoiceEntries(usageResult.entries, 'realtime')
    : unavailableVoice('Realtime Voice');
  const maiSurface = usageResult.ok
    ? summarizeVoiceEntries(usageResult.entries, 'mai')
    : unavailableVoice('MAI-Transcribe-2-Streaming');

  return {
    period,
    periods: {
      pi: { key: period, timeZone: 'UTC' },
      usage: { key: period, timeZone: 'UTC' },
      proactive: { key: proactivePeriod, timeZone: 'Europe/Copenhagen' },
    },
    currency: 'DKK',
    effectiveCapDkk: roundDkk(input.effectiveCapDkk),
    defaultCapDkk: roundDkk(input.defaultCapDkk),
    capOverridden: input.capOverridden ?? Math.abs(input.effectiveCapDkk - input.defaultCapDkk) > 1e-6,
    surfaces: {
      pi: {
        spentDkk: roundDkk(input.piSpentDkk),
        turns: input.piTurns,
        ...(piUnverifiedTurns > 0 ? { unverifiedTurns: piUnverifiedTurns } : {}),
        ...(piReserve > 0 ? { conservativeCapReserveDkk: roundDkk(piReserve) } : {}),
        verified: piVerified,
        basis: piBasis,
        note: piNote,
      },
      proactive: proactiveSurface,
      realtime: realtimeSurface,
      mai: maiSurface,
    },
    overlapNote: 'PI chat/warm/smoke turns count toward the PI monthly cap; Background PI wakes and scoring count toward the Proactive monthly budget and are excluded from PI chat turns; Realtime Voice and MAI-Transcribe-2-Streaming are recorded separately in the usage ledger. All DKK figures are estimated from configured list pricing rather than Azure invoice finals.',
  };
}
