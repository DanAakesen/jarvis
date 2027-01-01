import { describe, expect, it } from 'vitest';
import {
  buildReleaseTimeline, buildReleaseTimelineDetail, issueCountOf, type TimelineData, type TimelineMember, type TimelineObservation,
  type TimelinePointRecord,
} from './release-timeline.js';

const at = (value: string) => Date.parse(value);
const member = (number: number, group: TimelineMember['group'], extra: Partial<TimelineMember> = {}): TimelineMember => ({
  number, group, title: `Sample item ${number}`,
  headline: { queued: 'Ready to start', working: 'Working on it', toTest: 'Ready for your test', done: 'Merged and live', decision: 'Waiting for your decision' }[group],
  ...extra,
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

// 15 + 2 = 17 queued at the upload, then 17 - 1 = 16 at the deployment; one working item leaves as another arrives.
const stable = range(102, 115).map((number) => member(number, 'queued'));
const first = [
  member(101, 'queued'), ...stable,
  member(201, 'working', { devices: ['iphone'], openedAt: '2026-12-28T09:00:00.000Z' }), member(202, 'working'),
  member(301, 'toTest'),
  member(401, 'done', { closedAt: '2027-01-01T12:00:00.000Z' }), member(402, 'done', { closedAt: '2026-12-31T07:20:00.000Z' }),
];
const uploaded = [
  member(101, 'queued'), ...stable, member(116, 'queued'), member(117, 'queued'),
  member(201, 'toTest', { devices: ['iphone'], openedAt: '2026-12-28T09:00:00.000Z' }), member(202, 'working'), member(203, 'working'),
  member(301, 'toTest'),
  member(401, 'done', { closedAt: '2027-01-01T12:00:00.000Z' }), member(402, 'done', { closedAt: '2026-12-31T07:20:00.000Z' }),
];
const deployed = [
  member(101, 'working'), ...stable, member(116, 'queued'), member(117, 'queued'),
  member(201, 'toTest', { devices: ['iphone'], openedAt: '2026-12-28T09:00:00.000Z' }),
  member(202, 'done', { closedAt: '2027-01-02T07:31:00.000Z', devices: ['backend'] }), member(203, 'working'),
  member(301, 'toTest'), member(401, 'done', { closedAt: '2027-01-01T12:00:00.000Z' }),
];

const observation = (id: string, members: TimelineMember[], firstSeen: string, lastSeen: string): TimelineObservation =>
  ({ id, members, complete: true, firstSeenAt: at(firstSeen), lastSeenAt: at(lastSeen) });
const observations = [
  observation('31', first, '2027-01-01T17:01:00.000Z', '2027-01-02T07:00:00.000Z'),
  observation('32', uploaded, '2027-01-02T07:11:00.000Z', '2027-01-02T07:11:00.000Z'),
  observation('33', deployed, '2027-01-02T07:33:00.000Z', '2027-01-02T09:55:00.000Z'),
];
const sha = (digit: string) => digit.repeat(40);
const commit = (digit: string, issue: number, pr: number) => ({
  sha: sha(digit), title: `${issue}: Sample change (#${pr})`, url: `https://github.com/owner/app/commit/${sha(digit)}`, pr, issues: [issue],
});
const point = (id: string, when: string, extra: Partial<TimelinePointRecord>): TimelinePointRecord => ({
  id, kind: 'server', target: 'Deploy', outcome: 'success', delivery: 'live', deliveryDetail: 'Deployed: Backend (ACR and Container Apps)',
  deliveryChecked: true, build: null, runId: 9000 + Number(id), attempt: 1, sha: sha(id.at(-1)!),
  url: `https://github.com/owner/app/actions/runs/${9000 + Number(id)}`, eventAt: at(when), recordedAt: at(when) + 5_000,
  observation: 'observed', observationId: null, observedAt: null, contents: null, ...extra,
  issueCount: issueCountOf(extra.contents ?? null),
});
const points = [
  point('14', '2027-01-02T07:32:00.000Z', {
    observationId: '33', observedAt: at('2027-01-02T07:33:00.000Z'),
    contents: { status: 'complete', reason: null, base: sha('1'), head: sha('4'), commits: [commit('4', 202, 502)] },
  }),
  point('13', '2027-01-02T07:30:00.000Z', {
    outcome: 'failure', delivery: 'none', deliveryDetail: 'Nothing was deployed', observation: 'missed',
    contents: { status: 'complete', reason: null, base: sha('1'), head: sha('3'), commits: [commit('3', 202, 502)] },
  }),
  point('12', '2027-01-02T07:10:00.000Z', {
    kind: 'testflight', target: 'TestFlight', delivery: 'uploaded', build: 412,
    deliveryDetail: 'Uploaded to TestFlight; Apple availability is not confirmed',
    observationId: '32', observedAt: at('2027-01-02T07:11:00.000Z'),
    contents: { status: 'complete', reason: null, base: sha('9'), head: sha('2'),
      // The preview upload already carried 202, which the deployment at 14 delivered to the server later.
      commits: [commit('2', 201, 501), commit('a', 202, 502)] },
  }),
  point('11', '2027-01-01T17:00:00.000Z', {
    observationId: '31', observedAt: at('2027-01-01T17:01:00.000Z'),
    contents: { status: 'unknown', reason: 'No earlier release to compare with', base: null, head: sha('1'), commits: [] },
  }),
];

const data = (): TimelineData => ({
  project: { id: '7', repo: 'owner/app' },
  at: at('2027-01-02T10:00:00.000Z'),
  now: {
    status: 'ready', observationId: '33', members: deployed, observedAt: at('2027-01-02T09:55:00.000Z'), complete: true, stale: false,
  },
  latest: points,
  points,
  headers: observations,
  observations: new Map(observations.map((entry) => [entry.id, entry])),
  historySince: at('2027-01-01T17:01:00.000Z'),
});

const detailBase = () => ({
  project: data().project, at: data().at, headers: observations, observations: data().observations,
  current: { members: deployed, stale: false }, releases: points, latest: points, offset: 0,
});
const fixtures = () => ({
  list: buildReleaseTimeline(data()),
  point: buildReleaseTimelineDetail({ ...detailBase(), points: points.slice(0), nowPicture: null }),
  now: buildReleaseTimelineDetail({
    ...detailBase(), points: [],
    nowPicture: {
      id: buildReleaseTimeline(data()).now.id!, observation: observations[2]!, observedAt: at('2027-01-02T09:55:00.000Z'),
      stale: false, baselineId: '14',
    },
  }),
});

describe('release timeline readout', () => {
  it('matches the client fixture', async () => {
    await expect(`${JSON.stringify(fixtures(), null, 2)}\n`)
      .toMatchFileSnapshot('../../../../packages/contracts/src/factory-release-timeline.fixtures.json');
  });

  it('keeps every row adding up, names the baseline it used and shows nothing for an unobserved release', () => {
    const { list } = fixtures();
    const rows = list.days.flatMap((day) => day.points);
    expect(rows.map((row) => [row.id, row.observation, row.counts?.queued ?? null])).toEqual(
      [['14', 'observed', 16], ['13', 'missed', null], ['12', 'observed', 17], ['11', 'observed', 15]]);
    expect(rows[0]!.changes).toMatchObject({ since: { pointId: '12', skippedPoints: 1 }, incomplete: false });
    expect(rows[0]!.changes!.groups.queued).toMatchObject({ before: 17, after: 16, addedCount: 0, removed: [101] });
    expect(rows[0]!.changes!.groups.working).toMatchObject({ before: 2, after: 2, added: [101], removed: [202] });
    expect(rows[1]).toMatchObject({ counts: null, changes: null, observedAt: null });
    expect(rows[2]!.changes!.groups.queued).toMatchObject({ before: 15, after: 17, added: [116, 117] });
    expect(rows[3]!.changes).toBeNull();
    for (const row of [rows[0]!, rows[2]!]) {
      for (const change of Object.values(row.changes!.groups)) expect(change.before + change.addedCount - change.removedCount).toBe(change.after);
    }
    expect(list.today).toMatchObject({ date: '2027-01-02', changes: { since: { at: '2027-01-01T23:00:00.000Z', atMidnight: true } } });
    expect(list.days.find((day) => day.date === '2027-01-01')).toMatchObject({ counts: { queued: 15 }, changes: null });
    expect(list.gaps).toEqual([]);
  });

  it('never compares an older Now reading with a later release', () => {
    const older = data();
    const list = buildReleaseTimeline({
      ...older,
      now: { ...older.now, observationId: '32', members: uploaded, observedAt: at('2027-01-02T07:12:00.000Z'), stale: true },
    });
    expect(list.now.changes).toMatchObject({ since: { pointId: '12', skippedPoints: 0 } });
    expect(list.now.changes!.groups.queued).toMatchObject({ addedCount: 0, removedCount: 0 });
  });

  it('separates what moved from what the release contains, expiry included', () => {
    const detail = fixtures().point;
    expect(detail.movements).toEqual([
      { from: 'queued', to: 'working', count: 1, issues: [101] },
      { from: 'working', to: 'done', count: 1, issues: [202] },
      { from: 'done', to: 'expired', count: 1, issues: [402] },
    ]);
    expect(detail.contents!.commits.flatMap((entry) => entry.issues)).toEqual([202]);
    expect(detail.items.find((item) => item.number === 202)).toMatchObject({
      current: { group: 'done' }, devices: ['backend'], servers: [{ pointId: '14' }, { pointId: '13' }],
      builds: [{ pointId: '12', build: 412, delivery: 'uploaded' }],
    });
    expect(detail.items.find((item) => item.number === 402)).toMatchObject({ current: null, title: 'Sample item 402' });
  });
});
