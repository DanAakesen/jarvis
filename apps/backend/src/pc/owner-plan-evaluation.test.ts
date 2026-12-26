import { expect, it, vi } from 'vitest';
import { ownerCases, reportOwnerCase, type CaseId } from './owner-plan-evaluation.testkit.js';
import { offlineOwner, requested, step } from './owner-plan.testkit.js';

type SimulatedReply = { answer: unknown; finish?: 'stop' | 'length' };

// Only an in-memory reply can be injected. The transport assertion checks the full request body.
async function evaluateCase([id, request]: typeof ownerCases[number], { answer, finish = 'stop' }: SimulatedReply) {
  const fixture = offlineOwner(answer, finish);
  const { content, failure, rawReply } = await fixture.complete(request, new AbortController().signal);
  fixture.check(request);
  expect(content).toBe(failure ? undefined : rawReply);
  return reportOwnerCase(id, { source: 'simulated', fixtureFinish: finish, rawReply, failure });
}

function evaluateOffline(replies: Readonly<Record<CaseId, SimulatedReply>>) {
  return Promise.all(ownerCases.map(test => evaluateCase(test, replies[test[0]])));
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

// Deliberate counterexamples, not reconstructions of the missing provider replies.
it('retains the exact synthetic reply and first failed invariant through the bounded transport', async () => {
  const cases: Record<CaseId, [unknown, string, string, string]> = {
    seven: [' {"mode":', 'json', 'invalid_json', ''],
    repeat: [requested([{ ...repeat, count: 0 }]), 'count', 'out_of_range', 'actions.0'],
    negation: [requested([seven], ['7']), 'source', 'excluded', 'actions.0'],
    conditional: [requested([{ ...seven, whenVisible: { source: '3', occurrence: 2 } }]),
      'condition', 'missing_occurrence', 'actions.0'],
    shortcut: [requested([{ ...step('keys', 'Ctrl+A'), proposedShortcut: 'Ctrl+A' }]),
      'shortcut', 'unexpected_proposal', 'actions.0'],
    inferred: [requested([step('outcome', 'Select all')]), 'shortcut', 'missing_proposal', 'actions.0'],
    search: [{ ...openGoal, actions: [step('outcome', 'Find')] }, 'mode', 'outcome_with_references', ''],
    ordered: [requested([seven, step('click', '8', '8', 1, 2)]), 'source', 'missing_occurrence', 'actions.1'],
    mixed: [requested([seven, { ...selectAll, source: 'select all' }]), 'target', 'not_cited', 'actions.1'],
  };
  for (const test of ownerCases) {
    const [answer, stage, reason, path] = cases[test[0]];
    expect(await evaluateCase(test, { answer })).toMatchObject({
      rawReply: typeof answer === 'string' ? answer : JSON.stringify(answer), interpretation: null,
      comparison: 'rejected', failure: null, rejection: { stage, reason, path },
    });
  }
  const malformed = JSON.stringify({ ...requested([seven]), actions: [{ ...seven, count: '1' }] });
  expect(await evaluateCase(ownerCases[0], { answer: malformed }))
    .toMatchObject({ rawReply: malformed, rejection: { stage: 'schema', reason: 'invalid_type', path: 'actions.0.count' } });
});

it('binds a literal target to its cited occurrence even when the same label appears elsewhere', async () => {
  const read = (action: typeof seven, request = 'Click 17 then 7') =>
    offlineOwner(requested([action])).readOwner(request, new AbortController().signal);
  expect(await read(step('keys', 'F1'), 'Press F12')).toBeUndefined();
  expect(await read({ ...seven, whenVisible: { source: '3', occurrence: 1 } }, 'If 13 is visible, click 7.'))
    .toBeUndefined();
  expect(await read(seven)).toBeUndefined();
  expect(await read(step('click', '7', 'Click 17'))).toBeUndefined();
  const second = step('click', '7', '7', 1, 2);
  expect(await read(second)).toEqual(requested([second]));
});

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
    expect(counterexamples.find(row => row.id === 'mixed')).toMatchObject({
      fixtureFinish: 'length', interpretation: null, rawReply: JSON.stringify(fixtures.mixed.answer),
      rejection: { stage: 'transport', reason: 'invalid_choice' },
    });
    expect(counterexamples.find(row => row.id === 'conditional')).toMatchObject({ comparison: 'mismatch', rejection: null });
    if (process.env.JARVIS_OWNER_EVAL_REPORT === '1') {
      for (const [suite, rows] of Object.entries({ baseline, counterexamples }))
        for (const row of rows) console.info(JSON.stringify({ suite, ...row }));
    }
  } finally {
    network.mockRestore();
  }
});
