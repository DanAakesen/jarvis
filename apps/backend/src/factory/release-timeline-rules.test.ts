import { describe, expect, it, vi } from 'vitest';
import type { ReleaseComparison } from '../github/release-evidence.js';
import { mapGithubWebhook } from '../github/webhook-mapping.js';
import { createReleaseCapture, deliveryFromJobs, releaseContents, releasePointOf } from './release-capture.js';
import {
  attachDecision, buildReleaseTimeline, issueCountOf, movementsOf, observationStep, observationSignature,
  type ReleaseTimelineStore, type TimelineData, type TimelineMember, type TimelineObservation, type TimelinePointRecord,
} from './release-timeline.js';

const at = (value: string) => Date.parse(value);
const member = (number: number, group: TimelineMember['group'], closedAt?: string): TimelineMember =>
  ({ number, group, title: `Item ${number}`, headline: 'Sample', ...(closedAt ? { closedAt } : {}) });
const release = (id: string, eventAt: string, recordedAt = eventAt) => ({ id, eventAt: at(eventAt), recordedAt: at(recordedAt) });

describe('giving a picture to its release', () => {
  const point = release('1', '2027-01-02T07:00:00Z');
  const picture = (started: string, observed = started) => ({ startedAt: at(started), observedAt: at(observed) });

  it('refuses a late reading and one that follows another release, even seconds later', () => {
    expect(attachDecision(point, [point], picture('2027-01-02T07:00:05Z'))).toBe('attach');
    expect(attachDecision(point, [point], picture('2027-01-02T07:20:01Z'))).toBe('missed');
    const next = release('2', '2027-01-02T07:00:20Z');
    expect(attachDecision(point, [point, next], picture('2027-01-02T07:01:00Z'))).toBe('missed');
    expect(attachDecision(next, [point, next], picture('2027-01-02T07:01:00Z'))).toBe('attach');
    // At the same instant the higher id is the newer one, so exactly one of the two gets the picture.
    const twin = release('2', '2027-01-02T07:00:00Z');
    expect([point, twin].map((one) => attachDecision(one, [point, twin], picture('2027-01-02T07:01:00Z')))).toEqual(['missed', 'attach']);
  });

  it('waits when the reads began before the release was recorded', () => {
    const delayed = release('1', '2027-01-02T07:00:00Z', '2027-01-02T07:00:10Z');
    expect(attachDecision(delayed, [delayed], picture('2027-01-02T07:00:08Z', '2027-01-02T07:00:12Z'))).toBe('wait');
  });

  it('extends an unchanged picture across reconciles and starts a new one after a gap or a change', () => {
    const members = [member(1, 'queued')];
    const latest = {
      firstSeenAt: at('2027-01-02T07:00:00Z'), lastSeenAt: at('2027-01-02T07:15:00Z'), complete: true,
      signature: observationSignature(members),
    };
    const incoming = (observed: string, list = members) =>
      ({ startedAt: at(observed), observedAt: at(observed), complete: true, members: list });
    expect(observationStep(latest, incoming('2027-01-02T07:30:00Z'))).toBe('extend');
    expect(observationStep(latest, incoming('2027-01-02T07:05:00Z'))).toBe('extend');
    expect(observationStep(latest, incoming('2027-01-02T08:00:00Z'))).toBe('insert');
    expect(observationStep(latest, incoming('2027-01-02T07:30:00Z', [member(1, 'working')]))).toBe('insert');
    expect(observationStep(latest, incoming('2027-01-02T07:05:00Z', [member(1, 'working')]))).toBe('ignore');
    // A release holding the partial picture must not turn complete because a later reading was.
    const partial = { ...latest, complete: false };
    expect(observationStep(partial, incoming('2027-01-02T07:36:00Z'))).toBe('insert');
    expect(observationStep(partial, { ...incoming('2027-01-02T07:30:00Z'), complete: false })).toBe('extend');
  });
});

describe('what moved and what is not known', () => {
  it('tells an item that aged out of Done from one that left for no known reason', () => {
    const before = [member(1, 'done', '2027-01-01T07:00:00Z'), member(2, 'done', '2027-01-02T07:00:00Z'), member(3, 'working')];
    expect(movementsOf(before, [member(4, 'queued')], at('2027-01-03T07:00:00Z'))).toEqual([
      { from: 'new', to: 'queued', count: 1, issues: [4] },
      { from: 'working', to: 'left', count: 1, issues: [3] },
      { from: 'done', to: 'expired', count: 1, issues: [1] },
      { from: 'done', to: 'left', count: 1, issues: [2] },
    ]);
  });

  it('names the real baseline across an unobserved night and across a clock change', () => {
    const observation = (id: string, members: TimelineMember[], first: string, last: string): TimelineObservation =>
      ({ id, members, complete: true, firstSeenAt: at(first), lastSeenAt: at(last) });
    // Copenhagen midnight of 28 March 2027 is 23:00 UTC; that night the clocks jump forward.
    const headers = [
      observation('1', [member(1, 'queued')], '2027-03-27T18:00:00Z', '2027-03-27T18:00:00Z'),
      observation('2', [member(1, 'working')], '2027-03-28T08:00:00Z', '2027-03-28T08:00:00Z'),
    ];
    const members = headers[1]!.members;
    const data: TimelineData = {
      project: { id: '1', repo: 'owner/app' }, at: at('2027-03-28T08:05:00Z'),
      now: { status: 'ready', observationId: '2', members, observedAt: at('2027-03-28T08:00:00Z'), complete: true, stale: false },
      latest: [], points: [], headers, observations: new Map(headers.map((entry) => [entry.id, entry])), historySince: at('2027-03-27T18:00:00Z'),
    };
    const { today, gaps, now } = buildReleaseTimeline(data);
    expect(today).toMatchObject({
      date: '2027-03-28', incomplete: true,
      changes: { since: { at: '2027-03-27T18:00:00.000Z', atMidnight: false }, incomplete: true },
    });
    expect(today.changes!.groups.working).toMatchObject({ before: 0, after: 1, added: [1] });
    expect(gaps).toEqual([{ from: '2027-03-27T18:00:00.000Z', to: '2027-03-28T08:00:00.000Z' }]);
    expect(now.changes).toBeNull();
    // Without a picture from before midnight there is nothing to compare today with.
    expect(buildReleaseTimeline({ ...data, headers: [headers[1]!] }).today.changes).toBeNull();
  });
});

const sha = (letter: string) => letter.repeat(40);
const workflow = (run: Record<string, unknown>) => mapGithubWebhook('workflow_run', {
  repository: { full_name: 'owner/app', default_branch: 'main' }, workflow: { name: 'Deploy' },
  workflow_run: {
    id: 9, name: 'Deploy', event: 'push', head_branch: 'main', head_sha: sha('a'), run_number: 7, run_attempt: 2, status: 'completed',
    conclusion: 'success', path: '.github/workflows/deploy.yml', updated_at: '2027-01-02T07:00:00Z', pull_requests: [], ...run,
  },
})!;
const uploadRun = { name: 'iOS TestFlight', event: 'workflow_dispatch', path: '.github/workflows/ios-testflight.yml' };
const job = (name: string, conclusion: string, step?: string) =>
  ({ name, conclusion, steps: step ? [{ name: 'Export and upload to TestFlight', conclusion: step }] : [] });

describe('which runs are releases and what they delivered', () => {
  it('takes uploads and production runs by attempt, and nothing skipped, unfinished or receipt-only', () => {
    expect(releasePointOf(workflow({}))).toMatchObject({ target: 'Deploy', attempt: 2, delivery: 'unconfirmed', deliveryChecked: false });
    expect(releasePointOf(workflow({ ...uploadRun, display_title: 'Upload TestFlight build 7' })))
      .toMatchObject({ target: 'TestFlight', build: 7, delivery: 'uploaded', deliveryChecked: true });
    for (const skipped of [{ conclusion: 'skipped' }, { status: 'in_progress', conclusion: null },
      { ...uploadRun, display_title: 'Check TestFlight build 6' }, { name: 'Deploy preview', path: '.github/workflows/deploy-preview.yml' }]) {
      expect(releasePointOf(workflow(skipped))).toBeNull();
    }
  });

  it('calls a server release live only when an application job ran, and an upload only when it uploaded', () => {
    const server = { kind: 'server' as const, outcome: 'success' as const, target: 'Deploy' };
    expect(deliveryFromJobs(server, [job('Plan', 'success'), job('Lint', 'success')]).delivery).toBe('unconfirmed');
    expect(deliveryFromJobs({ ...server, target: 'Runner deploy' }, [job('deploy', 'success')]).delivery).toBe('live');
    expect(deliveryFromJobs(server, [job('Plan', 'success'), job('Backend (ACR and Container Apps)', 'success')]).delivery).toBe('live');
    expect(deliveryFromJobs(server, [job('Plan', 'success'), job('Infrastructure (Bicep)', 'success'),
      job('Backend (ACR and Container Apps)', 'skipped')])).toMatchObject({ delivery: 'none', detail: expect.stringContaining('infrastructure') });
    expect(deliveryFromJobs(server, [job('Plan', 'success'), job('Release result and failure evidence', 'success')]).delivery).toBe('none');
    expect(deliveryFromJobs({ ...server, outcome: 'failure' }, [job('Backend (ACR and Container Apps)', 'success'),
      job('Deterministic runtime readiness', 'failure')]).delivery).toBe('unconfirmed');
    const upload = { kind: 'testflight' as const, outcome: 'failure' as const, target: 'TestFlight' };
    expect(deliveryFromJobs(upload, [job('Archive', 'failure', 'success')]).delivery).toBe('uploaded');
    expect(deliveryFromJobs(upload, [job('Archive', 'failure', 'skipped')]).delivery).toBe('none');
  });

  it('keeps the known link but counts nothing while a pull request cannot be read', async () => {
    const read = await releaseContents({
      repository: 'owner/app', base: sha('1'), head: sha('2'), knownIssues: new Set(),
      naming: async () => { throw new Error('GitHub is late'); },
      comparison: { status: 'ahead', total: 1, commits: [{ sha: sha('3'), message: 'Change (#41)\n\nRefs #12' }] },
    });
    expect(read).toMatchObject({ unread: true, contents: { status: 'partial', commits: [{ issues: [12] }] } });
    expect(issueCountOf(read.contents)).toBeNull();
  });

  it('lists unknown issue links as unknown and then counts nothing', async () => {
    const { contents } = await releaseContents({
      repository: 'owner/app', base: sha('1'), head: sha('2'), knownIssues: new Set([30]),
      naming: async (number) => {
        if (number !== 41) throw new Error('not a pull request');
        return { number, linkedIssues: [12], refsIssues: [13] };
      },
      comparison: { status: 'ahead', total: 4, commits: [
        { sha: sha('3'), message: '30: Change for a listed issue' }, { sha: sha('4'), message: 'Squashed change (#41)' },
        { sha: sha('5'), message: 'fix: tidy up\n\nRefs #14' }, { sha: sha('6'), message: 'Untracked tweak' },
      ] },
    });
    expect(contents.commits.map((commit) => [commit.pr, commit.issues])).toEqual([[null, null], [null, [14]], [41, [12, 13]], [null, [30]]]);
    expect(contents).toMatchObject({ status: 'partial', reason: 'Some changes have no known issue' });
    expect(issueCountOf(contents)).toBeNull();
  });
});

describe('capturing releases', () => {
  const unread: TimelinePointRecord = {
    id: '2', kind: 'server', target: 'Deploy', outcome: 'success', delivery: 'unconfirmed', deliveryDetail: 'Not confirmed',
    deliveryChecked: false, build: null, runId: 9, attempt: 1, sha: sha('a'), url: null, eventAt: at('2027-01-02T07:00:00Z'),
    recordedAt: at('2027-01-02T07:00:00Z'), observation: 'pending', observationId: null, observedAt: null, issueCount: null,
    contentsFinal: false,
  };
  const harness = (overrides: Partial<ReleaseTimelineStore> = {}, record: TimelinePointRecord = unread) => {
    let now = at('2027-01-02T07:05:00Z');
    let pending = false;
    const saveDelivery = vi.fn(async () => undefined);
    const saveContents = vi.fn<ReleaseTimelineStore['saveContents']>(async () => undefined);
    const deferEvidence = vi.fn(async () => undefined);
    const store = {
      hasPending: async () => pending, observe: async () => '1', unchecked: async () => [record], point: async () => record,
      observations: async () => new Map(),
      baseline: async () => ({ waiting: false, base: { id: '1', sha: sha('b'), eventAt: 0 }, unconfirmed: false }),
      saveDelivery, saveContents, deferEvidence, ...overrides,
    } as unknown as ReleaseTimelineStore;
    const evidence = {
      jobs: async () => { throw new Error('unavailable'); },
      compare: vi.fn(async (): Promise<ReleaseComparison> => { throw new Error('unavailable'); }),
    };
    const capture = createReleaseCapture({
      store: () => store, projects: async () => [{ id: '1', repo: 'owner/app', active: true } as never],
      evidence: () => evidence, naming: async () => async () => { throw new Error('late'); }, now: () => now,
      log: { warn: () => undefined },
    });
    const observe = async (when: string) => {
      now = at(when);
      capture.observed({ id: '1', repo: 'owner/app' } as never, { startedAt: now, observedAt: now, complete: true, members: [] });
      await capture.idle();
    };
    return { capture, evidence, observe, saveDelivery, saveContents, deferEvidence, wait: () => { pending = true; } };
  };

  it('asks for a new reading only while a release waits for its picture, and retries evidence later', async () => {
    const h = harness();
    const refresh = vi.fn(async () => undefined);
    h.capture.boardChanged('1', refresh);
    await h.capture.idle();
    expect(refresh).not.toHaveBeenCalled();
    h.wait();
    h.capture.boardChanged('1', refresh);
    await h.capture.idle();
    expect(refresh).toHaveBeenCalledTimes(1);

    await h.observe('2027-01-02T07:05:00Z');
    expect([h.saveDelivery.mock.calls, h.saveContents.mock.calls]).toEqual([[], []]);
    expect(h.deferEvidence).toHaveBeenCalledWith('2', at('2027-01-02T07:05:00Z'));
    await h.observe('2027-01-03T08:00:00Z');
    expect(h.saveDelivery).toHaveBeenCalledWith('2', 'unconfirmed', 'Not confirmed');
    expect(h.saveContents).toHaveBeenCalledWith(unread, expect.objectContaining({ status: 'unknown' }), { base: null, final: true });
  });

  it('compares nothing while an earlier delivery may still be the baseline, and keeps a late pull request open', async () => {
    const waiting = harness({ baseline: async () => ({ waiting: true }) }, { ...unread, deliveryChecked: true });
    await waiting.observe('2027-01-02T07:05:00Z');
    expect(waiting.evidence.compare).not.toHaveBeenCalled();
    expect(waiting.saveContents).not.toHaveBeenCalled();

    const late = harness({}, { ...unread, deliveryChecked: true });
    late.evidence.compare.mockImplementation(async () =>
      ({ status: 'ahead', total: 1, commits: [{ sha: sha('a'), message: '12: Change (#41)\n\nRefs #12' }] }));
    await late.observe('2027-01-02T07:05:00Z');
    expect(late.saveContents).toHaveBeenLastCalledWith(expect.anything(),
      expect.objectContaining({ status: 'partial', reason: 'Some pull requests could not be read' }),
      { base: expect.objectContaining({ id: '1' }), final: false });
    expect(late.deferEvidence).toHaveBeenCalledTimes(1);
    await late.observe('2027-01-03T08:00:00Z');
    expect(late.saveContents).toHaveBeenLastCalledWith(expect.anything(),
      expect.objectContaining({ status: 'partial' }), { base: expect.objectContaining({ id: '1' }), final: true });
  });
});
