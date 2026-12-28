import { describe, expect, it } from 'vitest';
import { describeReleases } from './release-delivery.js';
import type { GitGraph, ReleaseViewRecords } from './release-view.js';

const now = Date.parse('2026-12-28T12:00:00Z');
const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const shaOf = (id: number) => String(id).repeat(40).slice(0, 40);

/** As the push producer records it: the version is the commit and the status is still "building". */
function release(id: number, hours: number, extra: Partial<ReleaseViewRecords['releases'][number]> = {}) {
  return {
    id: String(id), version: shaOf(id), sha: shaOf(id), status: 'building' as const,
    createdAt: hoursAgo(hours), releasedAt: null, ...extra,
  };
}

function run(
  releaseId: number, hours: number, conclusion: 'success' | 'failure' | 'cancelled' | null, workflow = 'Deploy',
) {
  return {
    id: `${releaseId}${hours}${workflow}`, workflow, trigger: 'push', headSha: shaOf(releaseId),
    status: conclusion ? 'completed' as const : 'in_progress' as const, conclusion,
    startedAt: hoursAgo(hours), completedAt: conclusion ? hoursAgo(hours - 0.1) : null,
    releaseId: String(releaseId), pullRequestNumber: null, taskId: null,
  };
}

const records = (
  releases: ReleaseViewRecords['releases'], workflowRuns: ReleaseViewRecords['workflowRuns'] = [],
  deployments: ReleaseViewRecords['deployments'] = [],
): ReleaseViewRecords => ({ releases, pullRequests: [], workflowRuns, deployments });

const states = (data: ReleaseViewRecords) =>
  describeReleases(data, null, now).map(({ id, state }) => `${id}:${state}`);

describe('describeReleases', () => {
  it('names a commit-versioned release by its change and never repeats the hash', () => {
    const graph: GitGraph = {
      fetchedAt: hoursAgo(0), truncated: false, branches: [],
      commits: [{ sha: shaOf(1), message: 'Keep the composer visible (#12)\n\nBody', author: 'a', committedAt: hoursAgo(1), parents: [] }],
    };
    const [named, unnamed, tagged] = describeReleases(records([
      release(1, 1), release(2, 2), release(3, 3, { version: '42' }),
    ]), graph, now);

    expect([named!.title, unnamed!.title, tagged!.title]).toEqual(['Keep the composer visible (#12)', null, 'Release 42']);
  });

  it('does not call a commit without deployment evidence running, whatever its age or unrelated checks', () => {
    const result = describeReleases(records(
      [release(1, 0.1), release(2, 72, { status: 'released' })],
      [run(1, 0.1, null, 'CI'), run(2, 72, 'success', 'Check TestFlight build 7'), run(2, 72, 'success', 'CodeQL')],
      [{ id: 'd', releaseId: '2', environment: 'ios-testflight', status: 'success', at: hoursAgo(72) }],
    ), null, now);

    expect(result.map(({ state, detail }) => ({ state, detail }))).toEqual([
      { state: 'merged', detail: 'No deployment is recorded for this change' },
      { state: 'merged', detail: 'No deployment is recorded for this change' },
    ]);
  });

  it('separates a running deployment from one that never reported back', () => {
    expect(states(records(
      [release(1, 1), release(2, 30)], [run(1, 1, null), run(2, 30, null)],
    ))).toEqual(['1:deploying', '2:unconfirmed']);
  });

  it('marks the newest successful deployment current and only a proven later success supersedes', () => {
    expect(states(records(
      [release(1, 1), release(2, 5), release(3, 9), release(4, 13), release(5, 17)],
      [run(1, 1, 'failure'), run(2, 5, 'success'), run(3, 9, 'failure'), run(4, 13, 'cancelled'), run(5, 17, 'success')],
    ))).toEqual(['1:failed', '2:current', '3:superseded', '4:superseded', '5:released']);
    expect(states(records(
      [release(1, 1), release(2, 5)], [run(1, 1, 'cancelled'), run(2, 5, 'success')],
    ))).toEqual(['1:cancelled', '2:current']);
  });

  it('lets the newest proven attempt decide a commit that was deployed more than once', () => {
    expect(states(records([release(1, 9)], [run(1, 8, 'success'), run(1, 2, 'cancelled')]))).toEqual(['1:current']);
    expect(states(records([release(1, 9)], [run(1, 8, 'success'), run(1, 2, 'failure')]))).toEqual(['1:failed']);
    expect(states(records([release(1, 9)], [run(1, 8, 'failure'), run(1, 2, 'success')]))).toEqual(['1:current']);
    expect(states(records([release(1, 9)], [run(1, 8, 'failure'), run(1, 1, null)]))).toEqual(['1:deploying']);
  });

  it('keeps separate deployment targets apart and reports a failed one', () => {
    const mixed = records(
      [release(1, 1), release(2, 5)],
      [run(1, 1, 'success'), run(2, 5, 'success'), run(2, 5, 'failure', 'Runner deploy')],
    );
    expect(states(mixed)).toEqual(['1:current', '2:failed']);
  });

  it.each(['cancelled', null] as const)('never calls a partly deployed commit current or released (%s)', (other) => {
    const [partial, older] = describeReleases(records(
      [release(1, 6, { status: 'released', releasedAt: hoursAgo(5) }), release(2, 9)],
      [run(1, 6, 'success'), run(1, 5, other, 'Runner deploy'), run(2, 9, 'success')],
    ), null, now);

    expect(partial).toMatchObject({
      state: 'unconfirmed', deliveredAt: null, status: 'building', releasedAt: null,
      detail: `Deploy succeeded; Runner deploy ${other ? 'was cancelled' : 'never reported a result'}`,
    });
    // The newer backend is deployed, so the older one is not current either.
    expect(older!.state).toBe('released');
  });

  it('completes a partial release through a later success and keeps the backend current over a newer runner', () => {
    expect(states(records(
      [release(1, 1), release(2, 6)],
      [run(1, 1, 'success', 'Runner deploy'), run(2, 6, 'success'), run(2, 6, 'cancelled', 'Runner deploy')],
    ))).toEqual(['1:released', '2:current']);
  });

  it('reads a TestFlight upload as uploaded only, never as available or released', () => {
    const upload = 'Upload TestFlight build 376';
    // The successful upload is the oldest, so it covers none of the later attempts.
    const [uploaded, failed, cancelled, silent] = describeReleases(records(
      [release(1, 40, { status: 'released', releasedAt: hoursAgo(39) }), release(2, 2), release(3, 3), release(4, 30)],
      [run(1, 40, 'success', upload), run(2, 2, 'failure', upload), run(3, 3, 'cancelled', upload), run(4, 30, null, upload)],
    ), null, now);

    expect(uploaded).toMatchObject({
      state: 'unconfirmed', title: 'TestFlight build 376', deliveredAt: null, status: 'building', releasedAt: null,
      detail: 'Uploaded to TestFlight as build 376; Apple availability is not confirmed',
    });
    expect([failed, cancelled, silent].map((item) => [item!.state, item!.detail])).toEqual([
      ['failed', 'TestFlight upload run for build 376 failed'],
      ['cancelled', 'TestFlight upload run for build 376 was cancelled'],
      ['unconfirmed', 'TestFlight upload run for build 376 never reported a result'],
    ]);
    // A later upload proves nothing about an earlier commit, so its failure stays.
    expect(states(records(
      [release(1, 1), release(2, 2)], [run(1, 1, 'success', upload), run(2, 2, 'failure', upload)],
    ))).toEqual(['1:unconfirmed', '2:failed']);
  });

  it('never makes a preview, staging or runner-only history current', () => {
    const data = records(
      [release(1, 1), release(2, 2), release(3, 3)],
      [run(1, 1, 'success', 'Deploy preview'), run(2, 2, 'success', 'Deploy staging'), run(3, 3, 'success')],
    );
    expect(states(data)).toEqual(['1:unconfirmed', '2:unconfirmed', '3:current']);
    expect(describeReleases(data, null, now)[0]!.detail)
      .toBe('Deploy preview succeeded; no production deployment is recorded');
    expect(states(records(
      [release(1, 1), release(2, 2)], [run(1, 1, 'success', 'Runner deploy'), run(2, 2, 'success', 'Runner deploy')],
    ))).toEqual(['1:released', '2:released']);
  });

  it('never leaves a Release workflow failure as merely merged, or its success as deployed', () => {
    const [failed, built, other] = describeReleases(records(
      [release(1, 1), release(2, 2), release(3, 3)],
      [run(1, 1, 'failure', 'Release'), run(2, 2, 'success', 'Release'), run(3, 3, 'success', 'Post-deploy smoke')],
    ), null, now);

    expect([failed, built, other].map((item) => [item!.state, item!.detail])).toEqual([
      ['failed', 'Release workflow failed'],
      ['merged', 'Release workflow succeeded; no deployment is recorded'],
      ['merged', 'No deployment is recorded for this change'],
    ]);
  });

  it('counts a deploy run without a result, and a non-production deployment, as unconfirmed', () => {
    const data = records(
      [release(1, 1), release(2, 2)],
      [{ ...run(1, 1, 'success'), conclusion: null }],
      [{ id: 'd', releaseId: '2', environment: 'staging', status: 'success', at: hoursAgo(2) }],
    );

    expect(describeReleases(data, null, now).map(({ state, detail }) => [state, detail])).toEqual([
      ['unconfirmed', 'Deploy finished without a result'],
      ['unconfirmed', 'Deployment to staging succeeded; no production deployment is recorded'],
    ]);
  });
});
