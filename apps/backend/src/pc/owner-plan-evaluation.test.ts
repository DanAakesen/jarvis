import { expect, it, vi } from 'vitest';
import { ownerCases, reportOwnerCase, type CaseId } from './owner-plan-evaluation.testkit.js';
import { offlineOwner, requested, step } from './owner-plan.testkit.js';

type SimulatedReply = { answer: unknown; finish?: 'stop' | 'length' };

// Only an in-memory reply can be injected. The transport assertion checks the full request body.
async function evaluateOffline(replies: Readonly<Record<CaseId, SimulatedReply>>) {
  const rows = [];
  for (const testCase of ownerCases) {
    const [id, request] = testCase;
    const { answer, finish = 'stop' } = replies[id];
    const fixture = offlineOwner(answer, finish);
    const interpretation = await fixture.readOwner(request, new AbortController().signal);
    fixture.check(request);
    rows.push(reportOwnerCase(testCase, { source: 'simulated', fixtureFinish: finish, interpretation }));
  }
  return rows;
}

// Synthetic provider replies. No fixture reads or parses the prompt to choose its answer.
const seven = step('click', '7');
const repeat = step('click', '3', '3', 7);
const selectAll = { ...step('outcome', 'Select all'), proposedShortcut: 'Ctrl+A' };
const openGoal = { mode: 'outcome', actions: [], excluded: [] };
const fixtures: Record<CaseId, SimulatedReply> = {
  seven: { answer: requested([seven]) },
  repeat: { answer: requested([repeat]) },
  negation: { answer: requested([seven], ['3']) },
  conditional: { answer: requested([{ ...seven, whenVisible: { source: '3', occurrence: 1 } }]) },
  shortcut: { answer: requested([step('keys', 'Ctrl+A')]) },
  inferred: { answer: requested([selectAll]) },
  search: { answer: openGoal },
  ordered: { answer: requested([seven, step('click', '8')]) },
  mixed: { answer: requested([seven, { ...selectAll, source: 'select all', target: 'select all' }]) },
};

it('compares isolated interpretations without dispatch or simulated provider measurements', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
  try {
    const baseline = await evaluateOffline(fixtures);
    const counterexamples = await evaluateOffline({
      ...fixtures,
      seven: { answer: requested([repeat]) },
      repeat: { answer: requested([step('click', '3')]) },
      negation: { answer: requested([step('click', '3'), seven]) },
      conditional: { answer: requested([seven]) },
      shortcut: { answer: openGoal },
      inferred: { answer: requested([step('keys', 'Ctrl+A', 'Select all')]) },
      ordered: { answer: requested([seven]) },
      mixed: { answer: fixtures.mixed.answer, finish: 'length' },
    });
    expect(network).not.toHaveBeenCalled();
    for (const row of [...baseline, ...counterexamples]) {
      expect(row).toMatchObject({ source: 'simulated', latencyMs: null, truncated: null, usage: null });
    }
    expect(baseline.map(row => row.comparison)).toEqual([
      'match', 'match', 'match', 'match', 'match', 'match', 'open_outcome', 'match', 'match',
    ]);
    expect(Object.fromEntries(counterexamples.map(row => [row.id, row.comparison]))).toEqual({
      seven: 'rejected', repeat: 'mismatch', negation: 'mismatch', conditional: 'mismatch',
      shortcut: 'mismatch', inferred: 'rejected', search: 'open_outcome', ordered: 'mismatch', mixed: 'rejected',
    });
    expect(counterexamples.find(row => row.id === 'mixed')).toMatchObject({ fixtureFinish: 'length', interpretation: null });
    if (process.env.JARVIS_OWNER_EVAL_REPORT === '1') {
      for (const [suite, rows] of Object.entries({ baseline, counterexamples }))
        for (const row of rows) console.info(JSON.stringify({ suite, ...row }));
    }
  } finally {
    network.mockRestore();
  }
});
