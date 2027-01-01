import { createHash } from 'node:crypto';
import type {
  FactoryReleaseTimeline, FactoryReleaseTimelineDetail, FactoryTestDeviceKey, FactoryTimelineChange, FactoryTimelineContents,
  FactoryTimelineCounts, FactoryTimelineDaySummary, FactoryTimelineGroup, FactoryTimelineGroupChange, FactoryTimelineItem,
  FactoryTimelineNow, FactoryTimelinePlace, FactoryTimelinePoint,
} from '@jarvis/contracts';
import { localDateKey, localDayStart, shiftDateKey } from '../core/windows-show-data-time.js';

/** Release history (#3005): what the Overview listed at each TestFlight upload and server release, recorded as it happened. */

export const timelineTimeZone = 'Europe/Copenhagen';
export const timelineDoneWindowHours = 48;
export const timelinePageSize = 20;
export const timelineItemPageSize = 100;
/** Points read behind a page, so each row can find the nearest older observed release. */
export const timelineLookBehind = 200;
const summaryListLimit = 100;
/** A picture read later than this after a release is not that release's picture. */
export const observationMaxLagMs = 20 * 60_000;
/** Observations closer than this are continuous; more than the 15-minute reconcile apart is a gap. */
export const observationContinuityMs = 30 * 60_000;
const groups: readonly FactoryTimelineGroup[] = ['queued', 'working', 'toTest', 'done'];

/** One Overview item as it was listed, before the list was cut. */
export interface TimelineMember {
  readonly number: number;
  readonly group: FactoryTimelineGroup | 'decision';
  readonly title: string;
  readonly headline: string;
  readonly closedAt?: string;
  readonly openedAt?: string;
  readonly devices?: readonly FactoryTestDeviceKey[];
  /** The Overview could not confirm this item's evidence. */
  readonly uncertain?: true;
}

export interface TimelineObservationHeader {
  readonly id: string;
  /** The same membership was seen continuously between these two times. */
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly complete: boolean;
}

export interface TimelineObservation extends TimelineObservationHeader {
  readonly members: readonly TimelineMember[];
}

export interface IncomingObservation {
  /** When its reads began; a release recorded later may be missing from them. */
  readonly startedAt: number;
  /** When its reads ended, which is the picture's time. */
  readonly observedAt: number;
  readonly complete: boolean;
  readonly members: readonly TimelineMember[];
}

export interface TimelinePointRecord {
  readonly id: string;
  readonly kind: 'testflight' | 'server';
  readonly target: string;
  readonly outcome: 'success' | 'failure' | 'cancelled';
  readonly delivery: 'uploaded' | 'live' | 'none' | 'unconfirmed';
  readonly deliveryDetail: string;
  /** False until the run's jobs have said what was delivered. */
  readonly deliveryChecked: boolean;
  readonly build: number | null;
  readonly runId: number | null;
  readonly attempt: number;
  readonly sha: string;
  readonly url: string | null;
  readonly eventAt: number;
  readonly recordedAt: number;
  readonly observation: 'pending' | 'observed' | 'missed';
  readonly observationId: string | null;
  readonly observedAt: number | null;
  readonly issueCount: number | null;
  /** Read only where asked for; `issueCount` says enough for a row. */
  readonly contents?: FactoryTimelineContents | null;
  /** Read with the contents: they need no further reading. */
  readonly contentsFinal?: boolean;
  /** Changes whenever what the contents were compared against may have. */
  readonly comparisonVersion?: number;
}

/** A project's history belongs to the repository it was recorded from; moving the project hides it, never mixes it. */
export interface TimelineScope {
  readonly projectId: string;
  readonly repository: string;
}

export interface ReleaseBase {
  readonly id: string;
  readonly sha: string;
  readonly eventAt: number;
}

/** The release an earlier delivery is told from. `waiting` while one in between may still turn out to be it. */
export type ReleaseBaseline =
  | { readonly waiting: true }
  | {
    readonly waiting: false;
    /** Only a release proven to have delivered. */
    readonly base: ReleaseBase | null;
    /** A successful release in between is not proven either way, or was never recorded. */
    readonly unconfirmed: boolean;
  };

export interface ReleaseTimelineStore {
  historySince(scope: TimelineScope): Promise<number | null>;
  /** Newest first, older than the given point; null when that point is unknown. */
  points(
    scope: TimelineScope, options: { readonly olderThan?: string; readonly limit: number; readonly contents?: boolean },
  ): Promise<TimelinePointRecord[] | null>;
  /** With its contents. */
  point(scope: TimelineScope, id: string): Promise<TimelinePointRecord | null>;
  /** Observations last seen at or after `from`, and the newest one before that. */
  headers(scope: TimelineScope, from: number): Promise<TimelineObservationHeader[]>;
  observations(scope: TimelineScope, ids: readonly string[]): Promise<Map<string, TimelineObservation>>;
  /**
   * Records what was observed (extending an unchanged one) and, with `attach`, gives it to the releases it belongs to.
   * Returns the observation's id, or null when it is older than what is already recorded.
   */
  observe(scope: TimelineScope, incoming: IncomingObservation, attach: boolean): Promise<string | null>;
  hasPending(scope: TimelineScope): Promise<boolean>;
  /** Releases whose delivery or contents are still to be read and were not tried after `triedBefore`, oldest first. */
  unchecked(scope: TimelineScope, limit: number, triedBefore: number): Promise<TimelinePointRecord[]>;
  saveDelivery(pointId: string, delivery: TimelinePointRecord['delivery'], detail: string): Promise<void>;
  baseline(scope: TimelineScope, point: TimelinePointRecord): Promise<ReleaseBaseline>;
  /** Saves nothing when later evidence has changed what these were compared against. `point` is as it was read. */
  saveContents(
    point: TimelinePointRecord, contents: FactoryTimelineContents,
    basis: { readonly base: ReleaseBase | null; readonly final: boolean },
  ): Promise<void>;
  deferEvidence(pointId: string, at: number): Promise<void>;
}

/** Newest first; releases at the same instant are ordered by id so every reader agrees. */
export function compareReleases(left: Pick<TimelinePointRecord, 'eventAt' | 'id'>, right: Pick<TimelinePointRecord, 'eventAt' | 'id'>): number {
  return right.eventAt - left.eventAt || (BigInt(right.id) > BigInt(left.id) ? 1 : BigInt(right.id) < BigInt(left.id) ? -1 : 0);
}

/**
 * Whether an observation is the picture of a release. It is not once it was read too late or after another release: what
 * happened in between cannot be told apart, so that release keeps no picture instead of borrowing a later one.
 */
export function attachDecision(
  point: Pick<TimelinePointRecord, 'id' | 'eventAt' | 'recordedAt'>,
  releases: readonly Pick<TimelinePointRecord, 'id' | 'eventAt'>[],
  observation: Pick<IncomingObservation, 'startedAt' | 'observedAt'>,
): 'attach' | 'missed' | 'wait' {
  if (observation.observedAt - point.eventAt > observationMaxLagMs) return 'missed';
  if (releases.some((other) => other.id !== point.id && other.eventAt <= observation.observedAt && compareReleases(other, point) < 0)) {
    return 'missed';
  }
  return point.recordedAt > observation.startedAt ? 'wait' : 'attach';
}

/** Headlines move often and are only kept current; a new picture is a change of membership. */
export function observationSignature(members: readonly TimelineMember[]): string {
  const rows = members.map((member) => [member.number, member.group, member.uncertain ? 1 : 0, member.closedAt ?? ''])
    .sort((left, right) => (left[0] as number) - (right[0] as number));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/**
 * What an incoming observation does to the newest recorded one. A reading inside the newest one's span that saw the same,
 * as completely, is that observation; an older reading that saw something else is out of order and dropped.
 */
export function observationStep(
  latest: (Pick<TimelineObservationHeader, 'firstSeenAt' | 'lastSeenAt' | 'complete'> & { readonly signature: string }) | null,
  incoming: IncomingObservation,
): 'insert' | 'extend' | 'ignore' {
  if (!latest) return 'insert';
  if (latest.signature === observationSignature(incoming.members) && latest.complete === incoming.complete &&
      incoming.observedAt >= latest.firstSeenAt && incoming.observedAt - latest.lastSeenAt <= observationContinuityMs) return 'extend';
  return incoming.observedAt < latest.lastSeenAt ? 'ignore' : 'insert';
}

export function countsOf(members: readonly TimelineMember[]): FactoryTimelineCounts {
  const counts: FactoryTimelineCounts = { queued: 0, working: 0, toTest: 0, done: 0 };
  for (const { group } of members) if (group !== 'decision') counts[group] += 1;
  return counts;
}

const byNumber = (members: readonly TimelineMember[]) => new Map(members.map((member) => [member.number, member]));
const ascending = (left: number, right: number) => left - right;

export function groupChanges(
  before: readonly TimelineMember[], after: readonly TimelineMember[], limit = Number.POSITIVE_INFINITY,
): FactoryTimelineChange['groups'] {
  const from = byNumber(before);
  const to = byNumber(after);
  const fromCounts = countsOf(before);
  const toCounts = countsOf(after);
  return Object.fromEntries(groups.map((group): [FactoryTimelineGroup, FactoryTimelineGroupChange] => {
    const added = after.filter((member) => member.group === group && from.get(member.number)?.group !== group)
      .map((member) => member.number).sort(ascending);
    const removed = before.filter((member) => member.group === group && to.get(member.number)?.group !== group)
      .map((member) => member.number).sort(ascending);
    return [group, {
      before: fromCounts[group], after: toCounts[group], addedCount: added.length, removedCount: removed.length,
      added: added.slice(0, limit), removed: removed.slice(0, limit), truncated: added.length > limit || removed.length > limit,
    }];
  })) as FactoryTimelineChange['groups'];
}

const places: readonly FactoryTimelinePlace[] = ['new', 'queued', 'working', 'toTest', 'decision', 'done', 'expired', 'left'];

/** How items moved between two pictures, grouped by origin and destination; every item is listed. */
export function movementsOf(
  before: readonly TimelineMember[], after: readonly TimelineMember[], at: number,
): FactoryReleaseTimelineDetail['movements'] {
  const from = byNumber(before);
  const to = byNumber(after);
  const moves = new Map<string, { from: FactoryTimelinePlace; to: FactoryTimelinePlace; issues: number[] }>();
  const add = (origin: FactoryTimelinePlace, destination: FactoryTimelinePlace, issue: number) => {
    const key = `${origin}>${destination}`;
    const move = moves.get(key) ?? { from: origin, to: destination, issues: [] };
    move.issues.push(issue);
    moves.set(key, move);
  };
  for (const member of after) {
    const previous = from.get(member.number)?.group ?? 'new';
    if (previous !== member.group) add(previous, member.group, member.number);
  }
  for (const member of before) {
    if (to.has(member.number)) continue;
    const expired = member.group === 'done' && member.closedAt !== undefined &&
      Date.parse(member.closedAt) + timelineDoneWindowHours * 3_600_000 <= at;
    add(member.group, expired ? 'expired' : 'left', member.number);
  }
  return [...moves.values()]
    .sort((left, right) => places.indexOf(left.from) - places.indexOf(right.from) || places.indexOf(left.to) - places.indexOf(right.to))
    .map((move) => ({ from: move.from, to: move.to, count: move.issues.length, issues: move.issues.sort(ascending) }));
}

/** Periods with no observation at all, including up to now. */
export function observationGaps(
  headers: readonly TimelineObservationHeader[], now: number,
): { readonly from: number; readonly to: number }[] {
  const ordered = [...headers].sort((left, right) => left.firstSeenAt - right.firstSeenAt);
  const gaps: { from: number; to: number }[] = [];
  for (let index = 1; index < ordered.length; index += 1) {
    const from = ordered[index - 1]!.lastSeenAt;
    const to = ordered[index]!.firstSeenAt;
    if (to - from > observationContinuityMs) gaps.push({ from, to });
  }
  const last = ordered.at(-1)?.lastSeenAt;
  if (last !== undefined && now - last > observationContinuityMs) gaps.push({ from: last, to: now });
  return gaps;
}

const uncertain = (members: readonly TimelineMember[]) => members.some((member) => member.uncertain);

interface Picture {
  readonly members: readonly TimelineMember[];
  readonly complete: boolean;
  readonly at: number;
}

function changeBetween(
  before: Picture, after: Picture, since: FactoryTimelineChange['since'], gaps: readonly { from: number; to: number }[], limit: number,
): FactoryTimelineChange {
  return {
    since,
    incomplete: !before.complete || !after.complete || uncertain(before.members) || uncertain(after.members) ||
      gaps.some((gap) => gap.from < after.at && gap.to > before.at),
    groups: groupChanges(before.members, after.members, limit),
  };
}

const iso = (at: number) => new Date(at).toISOString();

export interface TimelineNowPicture {
  readonly status: 'ready' | 'pending' | 'unavailable';
  readonly observationId: string | null;
  readonly members: readonly TimelineMember[] | null;
  readonly observedAt: number | null;
  readonly complete: boolean;
  readonly stale: boolean;
}

export interface TimelineData {
  readonly project: { readonly id: string; readonly repo: string };
  readonly at: number;
  readonly now: TimelineNowPicture;
  /** The newest releases, for the Now row. */
  readonly latest: readonly TimelinePointRecord[];
  /** The page's releases and the older ones behind them, newest first. */
  readonly points: readonly TimelinePointRecord[];
  readonly headers: readonly TimelineObservationHeader[];
  readonly observations: ReadonlyMap<string, TimelineObservation>;
  readonly historySince: number | null;
}

/** A release that was never pictured reads as missed once no picture can be its own any more. */
function observationState(point: TimelinePointRecord, at: number): TimelinePointRecord['observation'] {
  return point.observation === 'pending' && at - point.eventAt > observationMaxLagMs ? 'missed' : point.observation;
}

function pictureOf(point: TimelinePointRecord, observations: TimelineData['observations']): (Picture & { id: string }) | null {
  if (point.observation !== 'observed' || !point.observationId || point.observedAt === null) return null;
  const observation = observations.get(point.observationId);
  return observation
    ? { id: point.id, members: observation.members, complete: observation.complete, at: point.observedAt } : null;
}

/**
 * The nearest older observed release of `releases`, which are newest first, and how many without a picture lie between.
 * A picture taken after `until` is never a baseline for an earlier one.
 */
function baselineFrom(releases: readonly TimelinePointRecord[], observations: TimelineData['observations'], until: number) {
  for (let skipped = 0; skipped < releases.length; skipped += 1) {
    const picture = pictureOf(releases[skipped]!, observations);
    if (picture && picture.at <= until) return { picture, skipped };
  }
  return null;
}

function changeFromRelease(
  releases: readonly TimelinePointRecord[], after: Picture, observations: TimelineData['observations'],
  gaps: readonly { from: number; to: number }[], limit: number,
): FactoryTimelineChange | null {
  const baseline = baselineFrom(releases, observations, after.at);
  return baseline && changeBetween(baseline.picture, after,
    { at: iso(baseline.picture.at), pointId: baseline.picture.id, skippedPoints: baseline.skipped }, gaps, limit);
}

export function issueCountOf(contents: FactoryTimelineContents | null): number | null {
  return contents?.status === 'complete' ? new Set(contents.commits.flatMap((commit) => commit.issues ?? [])).size : null;
}

/** `points` are newest first; `index` is the release to describe, the rest of the list being older ones. */
function pointView(
  points: readonly TimelinePointRecord[], index: number, data: Pick<TimelineData, 'at' | 'observations' | 'headers'>, limit: number,
): FactoryTimelinePoint {
  const point = points[index]!;
  const gaps = observationGaps(data.headers, data.at);
  const picture = pictureOf(point, data.observations);
  const older = points.slice(index + 1);
  return {
    id: point.id, kind: point.kind, target: point.target, at: iso(point.eventAt), outcome: point.outcome,
    delivery: point.delivery, deliveryDetail: point.deliveryDetail, build: point.build, attempt: point.attempt, sha: point.sha,
    url: point.url, issueCount: point.issueCount, observation: observationState(point, data.at),
    observedAt: picture ? iso(picture.at) : null,
    counts: picture ? countsOf(picture.members) : null,
    incomplete: picture ? !picture.complete || uncertain(picture.members) : false,
    changes: picture ? changeFromRelease(older, picture, data.observations, gaps, limit) : null,
    sincePreviousMs: older[0] ? point.eventAt - older[0].eventAt : null,
  };
}

/** A Now id pins the picture, the baseline release and the baseline's picture, so its detail never mixes two readings. */
export function nowId(
  observationId: string, baseline: { readonly id: string; readonly observationId: string } | null, observedAt: number, stale: boolean,
): string {
  return `now-${observationId}-${baseline?.id ?? '0'}-${baseline?.observationId ?? '0'}-${observedAt}-${stale ? 1 : 0}`;
}

export const nowIdPattern =
  /^now-([1-9][0-9]{0,18})-(0|[1-9][0-9]{0,18})-(0|[1-9][0-9]{0,18})-([0-9]{1,15})-([01])$/u;

function nowView(data: TimelineData): FactoryTimelineNow {
  const { now } = data;
  if (now.status !== 'ready' || !now.members || now.observedAt === null) {
    return { id: null, status: now.status, observedAt: null, stale: now.stale, incomplete: true, counts: null, changes: null };
  }
  const picture = { members: now.members, complete: now.complete, at: now.observedAt };
  // Releases that happened after this reading are not behind it.
  const releases = data.latest.filter((point) => point.eventAt <= picture.at);
  const baseline = baselineFrom(releases, data.observations, picture.at);
  const pinned = baseline && releases.find((point) => point.id === baseline.picture.id);
  return {
    id: now.observationId ? nowId(now.observationId,
      pinned?.observationId ? { id: pinned.id, observationId: pinned.observationId } : null, now.observedAt, now.stale) : null,
    status: 'ready', observedAt: iso(now.observedAt), stale: now.stale,
    incomplete: !now.complete || uncertain(now.members), counts: countsOf(now.members),
    changes: changeFromRelease(releases, picture, data.observations, observationGaps(data.headers, data.at), summaryListLimit),
  };
}

const newestBefore = (headers: readonly TimelineObservationHeader[], at: number) => headers
  .filter((header) => header.firstSeenAt < at)
  .sort((left, right) => right.firstSeenAt - left.firstSeenAt)[0];

/** The pictures a day is told by: the one standing at its start and, unless it is today, the last one seen during it. */
function dayPictures(date: string, headers: readonly TimelineObservationHeader[]) {
  const start = localDayStart(date, timelineTimeZone).getTime();
  const end = localDayStart(shiftDateKey(date, 1), timelineTimeZone).getTime();
  const last = newestBefore(headers, end);
  return { start, baseline: newestBefore(headers, start), last: last && last.lastSeenAt >= start ? last : undefined, end };
}

export function dayDates(points: readonly Pick<TimelinePointRecord, 'eventAt'>[]): string[] {
  return [...new Set(points.map((point) => localDateKey(new Date(point.eventAt), timelineTimeZone)))];
}

/** Which observations a page needs the membership of. */
export function observationIdsFor(
  data: Pick<TimelineData, 'points' | 'latest' | 'headers' | 'at'>, pageSize = timelinePageSize,
): string[] {
  const ids = new Set<string>();
  const wanted = (releases: readonly TimelinePointRecord[]) => {
    const first = releases.find((point) => point.observation === 'observed' && point.observationId);
    if (first) ids.add(first.observationId!);
  };
  wanted(data.latest);
  for (let index = 0; index < Math.min(pageSize, data.points.length); index += 1) {
    wanted(data.points.slice(index, index + 1));
    wanted(data.points.slice(index + 1));
  }
  for (const date of [localDateKey(new Date(data.at), timelineTimeZone), ...dayDates(data.points.slice(0, pageSize))]) {
    const { baseline, last } = dayPictures(date, data.headers);
    for (const header of [baseline, last]) if (header) ids.add(header.id);
  }
  return [...ids];
}

/** Net change of a local day; only a picture from before midnight can be its baseline. */
function daySummary(date: string, data: TimelineData): FactoryTimelineDaySummary {
  const today = date === localDateKey(new Date(data.at), timelineTimeZone);
  const { start, baseline, last, end } = dayPictures(date, data.headers);
  const stored = (header: TimelineObservationHeader | undefined, at: number): Picture | null => {
    const observation = header && data.observations.get(header.id);
    return observation ? { members: observation.members, complete: observation.complete, at } : null;
  };
  // A reading from an earlier day says nothing about today.
  const current: Picture | null = today && data.now.status === 'ready' && data.now.members && (data.now.observedAt ?? 0) >= start
    ? { members: data.now.members, complete: data.now.complete, at: data.now.observedAt! }
    : stored(last, Math.min(last?.lastSeenAt ?? 0, end - 1));
  // The last time the standing picture was seen before midnight, never a later reading.
  const before = stored(baseline, Math.min(baseline?.lastSeenAt ?? 0, start));
  const gaps = observationGaps(data.headers, data.at);
  const withinDay = gaps.some((gap) => gap.from < Math.min(end, data.at) && gap.to > start);
  return {
    date,
    counts: current ? countsOf(current.members) : null,
    incomplete: !current || !current.complete || uncertain(current.members) || withinDay,
    changes: before && current
      ? changeBetween(before, current, {
        at: iso(before.at), pointId: null, skippedPoints: 0, atMidnight: start - before.at <= observationContinuityMs,
      }, gaps, summaryListLimit)
      : null,
  };
}

export function buildReleaseTimeline(data: TimelineData, pageSize = timelinePageSize): FactoryReleaseTimeline {
  const page = data.points.slice(0, pageSize);
  const days = dayDates(page).map((date) => ({
    ...daySummary(date, data),
    points: page.flatMap((point, index) => localDateKey(new Date(point.eventAt), timelineTimeZone) === date
      ? [pointView(data.points, index, data, summaryListLimit)] : []),
  }));
  const oldest = page.at(-1);
  const pageStart = localDayStart(localDateKey(new Date(oldest?.eventAt ?? data.at), timelineTimeZone), timelineTimeZone).getTime();
  return {
    project: { id: data.project.id, repo: data.project.repo },
    generatedAt: iso(data.at),
    timeZone: timelineTimeZone,
    doneWindowHours: timelineDoneWindowHours,
    historySince: data.historySince === null ? null : iso(data.historySince),
    now: nowView(data),
    today: daySummary(localDateKey(new Date(data.at), timelineTimeZone), data),
    days,
    gaps: observationGaps(data.headers, data.at).filter((gap) => gap.to > pageStart)
      .slice(-50).map((gap) => ({ from: iso(gap.from), to: iso(gap.to) })),
    nextBefore: data.points.length > pageSize ? oldest!.id : null,
  };
}

export interface TimelineDetailData {
  readonly project: { readonly id: string; readonly repo: string };
  readonly at: number;
  /** The release and the older ones behind it, newest first; empty for a Now id. */
  readonly points: readonly TimelinePointRecord[];
  readonly nowPicture: {
    readonly id: string;
    readonly observation: TimelineObservation;
    readonly observedAt: number;
    readonly stale: boolean;
    readonly baselineId: string | null;
  } | null;
  /** The releases newer than the Now baseline, then the baseline itself. */
  readonly latest: readonly TimelinePointRecord[];
  readonly headers: readonly TimelineObservationHeader[];
  readonly observations: ReadonlyMap<string, TimelineObservation>;
  /** Where the Overview lists items right now; null when it could not be read. */
  readonly current: { readonly members: readonly TimelineMember[]; readonly stale: boolean } | null;
  /** Releases whose contents say which items they carried. */
  readonly releases: readonly TimelinePointRecord[];
  readonly offset: number;
}

function itemsOf(
  data: TimelineDetailData, numbers: readonly number[], current: ReadonlyMap<number, TimelineMember> | null,
  stale: boolean, pictures: readonly (readonly TimelineMember[])[],
): FactoryTimelineItem[] {
  const known = pictures.map(byNumber);
  return numbers.map((number) => {
    const listed = current?.get(number);
    const seen = listed ?? known.map((picture) => picture.get(number)).find((member) => member !== undefined);
    const carriedIn = data.releases.filter((release) =>
      release.contents?.commits.some((commit) => commit.issues?.includes(number))).sort(compareReleases).slice(0, 20);
    const release = (point: TimelinePointRecord) =>
      ({ pointId: point.id, at: iso(point.eventAt), outcome: point.outcome, delivery: point.delivery });
    return {
      number,
      title: seen?.title ?? null,
      url: `https://github.com/${data.project.repo}/issues/${number}`,
      current: listed ? { group: listed.group, headline: listed.headline, stale: stale || listed.uncertain === true } : null,
      ...(seen?.devices?.length ? { devices: [...seen.devices] } : {}),
      openedAt: seen?.openedAt ?? null,
      builds: carriedIn.filter((point) => point.kind === 'testflight').map((point) => ({ ...release(point), build: point.build })),
      servers: carriedIn.filter((point) => point.kind === 'server').map((point) => ({ ...release(point), target: point.target })),
    };
  });
}

function itemPage(numbers: readonly number[], offset: number) {
  const page = numbers.slice(offset, offset + timelineItemPageSize);
  return {
    page,
    itemsPage: {
      offset, limit: timelineItemPageSize, total: numbers.length,
      nextOffset: offset + page.length < numbers.length ? offset + page.length : null,
    },
  };
}

export function buildReleaseTimelineDetail(data: TimelineDetailData): FactoryReleaseTimelineDetail {
  const gaps = observationGaps(data.headers, data.at);
  const project = { id: data.project.id, repo: data.project.repo };
  if (data.nowPicture) {
    const { observation, observedAt, stale } = data.nowPicture;
    const picture = { members: observation.members, complete: observation.complete, at: observedAt };
    const releases = data.latest.filter((point) => point.id === data.nowPicture!.baselineId);
    const baseline = baselineFrom(releases, data.observations, picture.at);
    const skipped = data.latest.findIndex((point) => point.id === data.nowPicture!.baselineId);
    const changes = baseline && changeBetween(baseline.picture, picture,
      { at: iso(baseline.picture.at), pointId: baseline.picture.id, skippedPoints: Math.max(0, skipped) }, gaps, Number.POSITIVE_INFINITY);
    const movements = baseline ? movementsOf(baseline.picture.members, picture.members, picture.at) : [];
    const { page, itemsPage } = itemPage([...new Set(movements.flatMap((move) => move.issues))], data.offset);
    return {
      project,
      generatedAt: iso(data.at),
      point: null,
      now: {
        id: data.nowPicture.id, status: 'ready', observedAt: iso(observedAt), stale,
        incomplete: !observation.complete || uncertain(observation.members), counts: countsOf(observation.members), changes,
      },
      changes,
      movements,
      contents: null,
      itemsCurrent: stale ? 'stale' : 'ready',
      items: itemsOf(data, page, byNumber(observation.members), stale, [observation.members, baseline?.picture.members ?? []]),
      itemsPage,
    };
  }
  const point = data.points[0]!;
  const picture = pictureOf(point, data.observations);
  const baseline = picture ? baselineFrom(data.points.slice(1), data.observations, picture.at) : null;
  const movements = picture && baseline ? movementsOf(baseline.picture.members, picture.members, picture.at) : [];
  const contents = point.contents ?? {
    status: 'pending' as const, reason: 'The changes are still being read', base: null, head: point.sha, commits: [],
  };
  const { page, itemsPage } = itemPage([...new Set([
    ...movements.flatMap((move) => move.issues), ...contents.commits.flatMap((commit) => commit.issues ?? []),
  ])], data.offset);
  return {
    project,
    generatedAt: iso(data.at),
    point: pointView(data.points, 0, data, Number.POSITIVE_INFINITY),
    now: null,
    changes: picture ? changeFromRelease(data.points.slice(1), picture, data.observations, gaps, Number.POSITIVE_INFINITY) : null,
    movements,
    contents,
    itemsCurrent: !data.current ? 'unavailable' : data.current.stale ? 'stale' : 'ready',
    items: itemsOf(data, page, data.current && byNumber(data.current.members), data.current?.stale ?? false,
      [picture?.members ?? [], baseline?.picture.members ?? []]),
    itemsPage,
  };
}
