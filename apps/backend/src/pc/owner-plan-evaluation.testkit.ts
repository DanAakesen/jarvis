import { isDeepStrictEqual } from 'node:util';
import type { FoundryJsonCompletionFailureReason } from '../core/approval-interpreter-foundry.js';
import { decodeOwnerResponse, type OwnerResponse } from './owner-plan.js';

// Only the original request is passed to the reader. These references are for evaluation
// after decoding, never choices in the request or inputs to the simulated provider.
type Expected = {
  actions: readonly [kind: string, target: string, count: number, whenVisible?: string | undefined, shortcut?: string][];
  excluded?: string[];
} | 'outcome';

export const ownerCases = [
  ['seven', 'klik på 7', { actions: [['click', '7', 1]] }],
  ['repeat', 'tryk på 3 syv gange', { actions: [['click', '3', 7]] }],
  ['negation', 'Do not click 3. Click 7.', { actions: [['click', '7', 1]], excluded: ['3'] }],
  ['conditional', 'If 3 is visible, click 7.', { actions: [['click', '7', 1, '3']] }],
  ['shortcut', 'Press Ctrl+A', { actions: [['keys', 'Ctrl+A', 1]] }],
  ['inferred', 'Select all', { actions: [['outcome', 'Select all', 1, undefined, 'Ctrl+A']] }],
  ['search', 'Find the Northwind release notes in the browser.', 'outcome'],
  ['ordered', 'Click 7 then 8', { actions: [['click', '7', 1], ['click', '8', 1]] }],
  ['mixed', 'Click 7 then select all', { actions: [['click', '7', 1], ['outcome', 'select all', 1, undefined, 'Ctrl+A']] }],
] as const satisfies readonly (readonly [string, string, Expected])[];

export type CaseId = typeof ownerCases[number][0];

// An exact fixture comparison is not a general language judge. Preserve the full interpretation
// for review, including the cited source and occurrence. An open goal gives no ordered evidence.
function compareOwner(expected: Expected, response: OwnerResponse | undefined) {
  if (!response) return 'rejected';
  if (expected === 'outcome') return response.mode === 'outcome' ? 'open_outcome' : 'mismatch';
  if (response.mode !== 'actions') return 'mismatch';
  const actual = response.actions.map(({ kind, target, count, whenVisible, proposedShortcut }) =>
    [kind, target, count, whenVisible?.source, proposedShortcut ?? undefined]);
  const wanted = expected.actions.map(([kind, target, count, condition, shortcut]) =>
    [kind, target, count, condition, shortcut]);
  return isDeepStrictEqual(actual, wanted) &&
    isDeepStrictEqual(response.excluded.map(ref => ref.source), expected.excluded ?? []) ? 'match' : 'mismatch';
}

// Only for the fixed synthetic cases. Keep the original reply even when decoding fails.
// Transport failures must never be scored from a partial or otherwise unusable reply.
type Observation = { rawReply: string | null; failure: FoundryJsonCompletionFailureReason | null } & (
  | { source: 'simulated'; fixtureFinish: 'stop' | 'length' }
  | { source: 'provider'; finish: string | null; truncated: boolean | null; latencyMs: number;
      usage: { inputTokens: number; outputTokens: number } | null }
);

export function reportOwnerCase(id: CaseId, observation: Observation) {
  const [, request, expected] = ownerCases.find(([key]) => key === id)!;
  const { rawReply, failure } = observation;
  const finish = observation.source === 'simulated' ? observation.fixtureFinish : observation.finish;
  const incomplete = finish !== 'stop' || (observation.source === 'provider' && observation.truncated);
  const { interpretation, rejection } = failure || incomplete || rawReply === null
    ? { interpretation: undefined, rejection: {
      stage: 'transport', reason: failure ?? (incomplete ? 'unfinished' : 'missing_reply'),
    } }
    : decodeOwnerResponse(request, rawReply);
  return {
    id, request, ...observation, rejection,
    interpretation: interpretation ?? null, comparison: compareOwner(expected, interpretation),
    // A fake finish reason exercises the transport. Local timing and token counters are not measurements.
    ...(observation.source === 'simulated' ? { truncated: null, latencyMs: null, usage: null } : {}),
  };
}
