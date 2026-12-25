import { describe, expect, it } from 'vitest';
import type { PiBrainSelection } from '../gateway.js';
import type { PiStoredTurn } from '../store.js';
import { brainHealth } from './health.js';

const terra: PiBrainSelection = { model: 'gpt-6.1-terra', underlyingModel: 'gpt-6.1-terra', effort: 'low' };
const turn = (minute: number, outcome: PiStoredTurn['outcome'], extra: Partial<PiStoredTurn> = {}): PiStoredTurn => ({
  kind: 'brain', messageId: null, model: terra.model, inputTokens: 1, cachedTokens: 0, outputTokens: 1, costDkk: 0.01,
  firstTextMs: null, totalMs: 100, outcome, at: new Date(Date.UTC(2026, 11, 25, 5, minute)), ...extra,
});

describe('direct brain health', () => {
  it('is degraded after one failed answer and counts only the failures since the last success, newest first', () => {
    expect(brainHealth([turn(3, 'timeout'), turn(2, 'failed'), turn(1, 'ok'), turn(0, 'failed')], terra, true)).toEqual({
      status: 'degraded', reason: 'failures', consecutiveFailures: 2,
      lastSuccessAt: '2026-12-25T05:01:00.000Z', lastFailureAt: '2026-12-25T05:03:00.000Z',
    });
    expect(brainHealth([turn(4, 'ok'), turn(3, 'timeout')], terra, true)).toMatchObject({ status: 'ok', consecutiveFailures: 0 });
  });

  it('claims nothing from Chat turns, another deployment or a cancelled wake', () => {
    const others = [turn(3, 'failed', { kind: 'chat' }), turn(2, 'failed', { model: 'gpt-6-luna' }), turn(1, 'cancelled')];
    expect(brainHealth(others, terra, true)).toEqual({
      status: 'unknown', consecutiveFailures: 0, lastSuccessAt: null, lastFailureAt: null,
    });
  });

  it('names a missing or unpriced model, and says nothing while another route is active', () => {
    expect(brainHealth([], undefined, true)).toMatchObject({ status: 'degraded', reason: 'no_model' });
    expect(brainHealth([], { model: 'mine', underlyingModel: 'mine', effort: 'low' }, true))
      .toMatchObject({ status: 'degraded', reason: 'model_not_priced' });
    expect(brainHealth([turn(0, 'failed')], terra, false)).toMatchObject({ status: 'inactive' });
  });

  it('counts screening calls that failed since the last answer, which leave no turn behind', () => {
    expect(brainHealth([turn(1, 'ok')], terra, true, 2)).toMatchObject({ status: 'degraded', reason: 'failures', consecutiveFailures: 2 });
  });
});
