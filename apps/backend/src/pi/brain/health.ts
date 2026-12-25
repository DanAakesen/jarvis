import { hasVerifiedPiPricing } from '../pricing.js';
import type { PiBrainSelection } from '../gateway.js';
import type { PiStoredTurn } from '../store.js';

export interface BrainHealth {
  /** `inactive` while the direct route is not the active one; `unknown` before PI's model has answered or failed once. */
  readonly status: 'ok' | 'degraded' | 'unknown' | 'inactive';
  readonly reason?: 'no_model' | 'model_not_priced' | 'failures';
  readonly consecutiveFailures: number;
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
}

/**
 * The direct route's health from the turn ledger, newest turn first. One failed, missing or malformed answer is degraded:
 * its changes are still waiting. Turns are matched by deployment name, and a cancelled turn says nothing about the model.
 * Failed screening calls are not turns, so their count since the last answer is passed in.
 */
export function brainHealth(
  turns: readonly PiStoredTurn[], selection: PiBrainSelection | undefined, active: boolean, screeningFailures = 0,
): BrainHealth {
  const own = turns.filter(turn => turn.kind === 'brain' && turn.model === selection?.model && turn.outcome !== 'cancelled');
  const firstSuccess = own.findIndex(turn => turn.outcome === 'ok');
  const consecutiveFailures = (firstSuccess === -1 ? own.length : firstSuccess) + screeningFailures;
  const reason = !selection ? 'no_model'
    : !hasVerifiedPiPricing(selection.underlyingModel) ? 'model_not_priced'
      : consecutiveFailures > 0 ? 'failures' : undefined;
  return {
    status: !active ? 'inactive' : reason ? 'degraded' : own.length ? 'ok' : 'unknown',
    ...(reason ? { reason } : {}),
    consecutiveFailures,
    lastSuccessAt: own[firstSuccess]?.at.toISOString() ?? null,
    lastFailureAt: own.find(turn => turn.outcome !== 'ok')?.at.toISOString() ?? null,
  };
}
