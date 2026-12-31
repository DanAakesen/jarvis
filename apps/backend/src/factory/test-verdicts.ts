/**
 * Dan's verdict on one tested revision, from Factory to its issue. The verdict is saved in Jarvis first, then written to GitHub in
 * steps that can all be repeated, so a lost answer or a restart finishes it instead of doing it twice. It never merges, closes or
 * starts work, and Dan's note stays in Jarvis.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  factoryTestReasons, isFactoryTestVerdictRequest, type FactoryTestVerdictReceipt, type FactoryTestVerdictRequest,
} from '@jarvis/contracts';
import { GitHubIssueRequestError, type GitHubIssueClient, type IssueTimelineEntry } from '../github/issues.js';
import { awaitingTestLabel as testLabel, awaitsDanTest, linkedIssueNumbers, refsIssueNumbers } from './board.js';
import type { FactoryOverviewService, TestBasis } from './overview-service.js';
import type { Project } from './projects.js';
import {
  noteTag, parseTestNote, pullNumberOf, testBuildOf, testEvents, testVerdictLabels, verdictComment, verdictMarker,
} from './test-handoff.js';
import type { StoredTestVerdict, TestVerdictRecord, TestVerdictStore } from './test-verdict-store.js';

const leaseSeconds = 120;
/** A verdict GitHub keeps refusing, or one so old that a newer test may have started, is given up. */
const maxAttempts = 30;
const maxPendingAgeMs = 6 * 60 * 60 * 1000;
export const testVerdictSweepMs = 60_000;

/** `replaced`: the test is no longer the one Dan answered, so nothing more is written and the verdict is given up. */
export type ApplyOutcome = 'saved' | 'unchanged' | 'unconfirmed' | 'replaced';

/** Whether the delivery answered still stands. */
export type DeliveryAnswer = { readonly test: 'other' | 'unknown' } | {
  readonly test: 'same';
  /** Whether a later reading of the timeline still shows no delivery the answer lacks. */
  readonly covers: (timeline: readonly IssueTimelineEntry[]) => boolean;
  /** False once a merged pull request it was judged on closes or refers to the issue differently. Reads only those. */
  readonly stands: () => Promise<boolean>;
};

export interface VerdictCheck {
  delivery(timeline: readonly IssueTimelineEntry[], posted: boolean): Promise<DeliveryAnswer>;
  /** Renews this attempt's ownership; false once it has run out or another attempt or a newer verdict has taken over. */
  held(): Promise<boolean>;
}

class OwnershipLost extends Error {}

const claimLabel = 'copilotlocal';

/**
 * The pull requests behind which a later delivery could hide: they close or refer to the issue (or GitHub did not send their text),
 * may have merged, and the evidence neither read them as merged nor shows a later delivery. Fresh evidence only has to have read
 * one whose merge GitHub does not state.
 */
function unaccounted(
  timeline: readonly IssueTimelineEntry[], repository: string, issue: number, basis: TestBasis, fresh: boolean,
): number[] {
  return timeline.flatMap((entry) => {
    if (entry.type !== 'pull' || entry.mergedAt === null) return [];
    if (entry.text !== null && !linkedIssueNumbers(entry.text, repository).has(issue) &&
        !refsIssueNumbers(entry.text, repository).has(issue)) return [];
    const number = pullNumberOf(entry.url, repository);
    if (number === null) return [];
    const known = entry.mergedAt === undefined ? fresh && basis.read.has(number)
      : basis.merged.has(number) || (basis.deliveredAt !== null && Date.parse(entry.mergedAt) < basis.deliveredAt);
    return known ? [] : [number];
  });
}

type Answer = readonly [status: number, body: object];
const conflict: Answer = [409, { error: 'Refresh before sending a verdict', code: 'conflict' }];
const stale: Answer = [409, { error: 'Refresh before sending a verdict', code: 'stale' }];
const unconfirmed: Answer = [502, { error: 'Not confirmed yet. Send it again to check.', code: 'unconfirmed' }];
const unavailable: Answer = [503, { error: 'Nothing was saved. Try again.', code: 'unavailable' }];

/**
 * Writes one saved verdict to its issue, as far as that cannot reach a newer test or another developer's claim. The newest reading
 * of GitHub before the first write decides:
 * - another test note, a later test request or another verdict since means the test was replaced;
 * - a claim is released only before anything is posted, and only when it is older than the test request;
 * - a test still labelled is answered only while `check.delivery` finds its delivery to be the same one; another one found before
 *   anything is posted gives the verdict up.
 * Each write first renews ownership. `unchanged` means this call left nothing on GitHub.
 */
export async function applyVerdict(
  github: GitHubIssueClient, repository: string, record: TestVerdictRecord & { readonly createdAt: number },
  check: VerdictCheck,
): Promise<ApplyOutcome> {
  const { issue, verdict } = record;
  const own = testVerdictLabels[verdict];
  const opposite = testVerdictLabels[verdict === 'failed' ? 'approved' : 'failed'].name;
  const marker = verdictMarker(record.requestId);
  let writing = false;
  let changed = false;
  let posted = false;
  /** The newest test request or verdict the answer stands against. */
  let asked = record.asked;
  // Neither read depends on the other, and reading them together mints one token.
  const read = () => Promise.all([github.readTimeline!(repository, issue), github.readIssue(repository, issue)]);
  /** What one reading says; null when the answered test is gone. */
  const judge = ([timeline, found]: Awaited<ReturnType<typeof read>>) => {
    if (!found) return null;
    const at = timeline.findIndex((entry) => entry.type === 'commented' && entry.body.includes(marker));
    posted = at >= 0;
    const lastLabeled = (name: string) => timeline.reduce(
      (last, entry, index) => entry.type === 'labeled' && entry.label.toLowerCase() === name ? index : last, -1);
    const comments = timeline.flatMap((entry) => entry.type === 'commented' ? [entry] : []);
    if (!record.revision.startsWith(noteTag(parseTestNote(comments, repository.split('/')[0]!)))) return null;
    // Asked for again or answered anew: after our comment, or while we have none, since the answer was accepted. A row that
    // does not name what it was accepted on is judged by its time, counting the same second as later.
    const others = testEvents(timeline, true, marker);
    const latest = others.at(-1)?.name ?? '';
    if (posted ? others.some((entry) => entry.index > at)
      : asked !== null ? latest !== asked
        : others.some((entry) => Date.parse(entry.at ?? '') >= Math.floor(record.createdAt / 1000) * 1000)) return null;
    if (!posted) asked = latest;
    const labels = new Set(found.labels.map((name) => name.toLowerCase()));
    const testing = labels.has(testLabel);
    if (!posted && (!testing || found.state !== 'open')) return null;
    return { timeline, at, lastLabeled, labels, testing, open: found.state === 'open' };
  };
  const write = async (change: () => unknown) => {
    if (!await check.held()) throw new OwnershipLost();
    writing = true;
    await change();
  };
  try {
    let seen = judge(await read());
    if (!seen) return 'replaced';
    // A test that cannot be shown to be the same one is left alone and tried again.
    if (seen.testing && seen.open) {
      const delivery = await check.delivery(seen.timeline, posted);
      if (delivery.test !== 'same') return delivery.test === 'other' && !posted ? 'replaced' : 'unconfirmed';
      // Judging the delivery took a while, so what a write depends on is read once more, together and last: the issue, its
      // timeline and what the delivering pull requests name. Only the renewal of ownership comes between this and the write.
      const [latest, standing] = await Promise.all([read(), delivery.stands()]);
      seen = judge(latest);
      if (!seen) return 'replaced';
      if (seen.testing && seen.open) {
        if (!standing) return posted ? 'unconfirmed' : 'replaced';
        if (!delivery.covers(seen.timeline)) return 'unconfirmed';
      }
    }
    const { at, lastLabeled, labels, testing } = seen;

    if (verdict === 'failed' && !posted && labels.has(claimLabel) && lastLabeled(claimLabel) <= lastLabeled(testLabel)) {
      await write(() => github.removeLabel(repository, issue, 'CopilotLocal'));
      changed = true;
    }
    if (!posted) {
      await write(() => github.createComment(repository, issue, verdictComment({
        verdict, reasons: record.reasons, build: record.build, hasNote: record.note !== null,
      }), undefined, marker));
      posted = true;
    }
    // Once the test label is gone, a verdict label taken off again on pickup is not put back.
    const applied = at >= 0 && lastLabeled(own.name) > at;
    if (testing || !applied) {
      await write(() => github.ensureLabel?.(repository, own.name, own.color, own.description));
      await write(() => github.addLabels(repository, issue, [own.name]));
    }
    if (labels.has(opposite) && (testing || lastLabeled(opposite) < at)) {
      await write(() => github.removeLabel(repository, issue, opposite));
    }
    // Last, so the test stays visible until the verdict is on the issue.
    if (testing) await write(() => github.removeLabel(repository, issue, testLabel));
    const after = new Set((await github.readIssue(repository, issue))?.labels.map((name) => name.toLowerCase()));
    return !after.has(testLabel) && (after.has(own.name) || applied) ? 'saved' : 'unconfirmed';
  } catch (error) {
    if (error instanceof OwnershipLost) return 'unconfirmed';
    const refused = error instanceof GitHubIssueRequestError && error.status >= 400 && error.status < 500 && error.status !== 408;
    return !posted && !changed && (!writing || refused) ? 'unchanged' : 'unconfirmed';
  }
}

interface Dependencies {
  readonly store: TestVerdictStore;
  readonly github: GitHubIssueClient;
  readonly service: FactoryOverviewService;
}

/**
 * Whether the delivery Dan answered still stands. The first request's own reading does while it accounts for every delivery in the
 * timeline; otherwise, and always on recovery, it is read again. Only complete evidence says yes or no.
 */
async function checkDelivery(
  service: FactoryOverviewService, project: Project, record: TestVerdictRecord, first: TestBasis | undefined,
  timeline: readonly IssueTimelineEntry[], posted: boolean,
): Promise<DeliveryAnswer> {
  const missing = (basis: TestBasis, latest: readonly IssueTimelineEntry[], fresh: boolean) =>
    unaccounted(latest, project.repo, record.issue, basis, fresh);
  const same = (basis: TestBasis, fresh: boolean): DeliveryAnswer => ({
    test: 'same',
    covers: (latest) => missing(basis, latest, fresh).length === 0,
    stands: async () => !await service.edited(project, record.issue, basis),
  });
  if (first?.complete && missing(first, timeline, false).length === 0) return same(first, false);
  try {
    let read = await service.checked(project, record.issue, first ? missing(first, timeline, false) : []);
    // A delivery beyond the newest pull requests is read by name, once the test itself could be read.
    const beyond = read.item?.stale === false && read.basis.complete ? missing(read.basis, timeline, true) : [];
    if (beyond.length > 0) read = await service.checked(project, record.issue, beyond);
    const { item, basis } = read;
    const offered = item && !item.stale && basis.complete ? item.test?.revision : undefined;
    // A row that names no request holds a revision built without one; its timeline is judged by time for that instead.
    const revision = offered !== undefined && record.asked === null ? basis.legacyRevision ?? undefined : offered;
    if (revision === undefined) return { test: 'unknown' };
    // Once posted only the build has to match: a draft pull request opened for the rework is not another build.
    if (posted ? testBuildOf(revision) !== testBuildOf(record.revision) : revision !== record.revision) return { test: 'other' };
    return missing(basis, timeline, true).length === 0 ? same(basis, true) : { test: 'unknown' };
  } catch {
    return { test: 'unknown' };
  }
}

/** Applies a saved verdict while owning it, and records how that went. `first` is what the request that saved it read. */
async function finish(
  app: FastifyInstance, { store, github, service }: Dependencies, project: Project, record: StoredTestVerdict,
  reqId?: string, first?: TestBasis,
): Promise<ApplyOutcome> {
  const lease = await store.lease(record.requestId, leaseSeconds);
  if (lease === 'busy') return 'unconfirmed';
  let outcome: ApplyOutcome;
  if (lease === 'superseded') {
    // A newer answer for the issue was saved, so this one is never written.
    outcome = await store.abandon(record.requestId) ? 'replaced' : 'unconfirmed';
  } else {
    const { owner } = lease;
    outcome = await applyVerdict(github, project.repo, record, {
      held: () => store.renew(record.requestId, owner, leaseSeconds),
      delivery: (timeline, posted) => checkDelivery(service, project, record, first, timeline, posted),
    });
    // An attempt whose ownership ran out, or that a newer answer overtook, records nothing; a later one settles it.
    if (outcome === 'saved' || outcome === 'replaced') {
      const recorded = outcome === 'saved' ? store.complete(record.requestId, owner) : store.reject(record.requestId, owner);
      if (!await recorded) {
        outcome = 'unconfirmed';
        await store.release(record.requestId, owner);
      }
    } else if (outcome === 'unchanged' && first && await store.discard(record.requestId, owner)) {
      // Nothing was written anywhere, so nothing stays saved.
    } else {
      // An earlier attempt may have written something, so this one cannot say nothing changed.
      outcome = 'unconfirmed';
      await store.release(record.requestId, owner);
    }
  }
  if (outcome === 'saved' || outcome === 'replaced') {
    // Also for a verdict finished by the sweep, which no request of Dan's marks.
    service.acted();
    app.publishFactoryBoardChange?.(project.id, 'factory_action', reqId);
  }
  app.log.info({ projectId: project.id, verdict: record.verdict, outcome, attempts: record.attempts }, 'factory.test_verdict');
  return outcome;
}

/** Finishes verdicts that were saved but not confirmed on GitHub. */
export async function recoverTestVerdicts(
  app: FastifyInstance, overview: () => FactoryOverviewService | null, now = Date.now,
): Promise<void> {
  const { testVerdictStore: store, githubIssueClient: github, projectStore } = app;
  const service = overview();
  if (!store || !github?.readTimeline || !projectStore || !service) return;
  const pending = await store.pending(10);
  if (pending.length === 0) return;
  const projects = await projectStore.list();
  for (const record of pending) {
    const project = projects.find((candidate) => candidate.id === record.projectId && candidate.active);
    if (!project || record.attempts >= maxAttempts || now() - record.createdAt > maxPendingAgeMs) {
      if (await store.abandon(record.requestId)) {
        app.log.warn({ projectId: record.projectId, verdict: record.verdict, outcome: 'rejected', attempts: record.attempts },
          'factory.test_verdict');
      }
      continue;
    }
    await finish(app, { store, github, service }, project, record);
  }
}

export function registerTestVerdicts(
  app: FastifyInstance, overview: () => FactoryOverviewService | null, sweepMs = testVerdictSweepMs,
): void {
  let timer: NodeJS.Timeout | null = null;
  app.addHook('onReady', async () => {
    timer = setInterval(() => {
      if (!app.isStopping) {
        void recoverTestVerdicts(app, overview).catch(() => app.log.warn({}, 'factory.test_verdict_recovery_failed'));
      }
    }, sweepMs);
    timer.unref();
  });
  app.addHook('onClose', async () => { if (timer) clearInterval(timer); });

  // A client that gave up waiting sends the same request again while the first is still at work: both get its answer.
  const inFlight = new Map<string, { readonly fingerprint: string; readonly answer: Promise<Answer> }>();

  app.post<{ Params: { number: string }; Body: unknown }>(
    '/factory/issues/:number/verdict', { bodyLimit: 16 * 1024 }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!request.principal) return reply.code(403).send({ error: 'Forbidden' });
      const number = /^[1-9][0-9]{0,9}$/u.test(request.params.number) ? Number(request.params.number) : 0;
      if (number < 1 || number > 2_147_483_647) return reply.code(404).send({ error: 'Issue not found' });
      const { body } = request;
      // Validated here, not by a route schema, which would silently drop unknown fields and coerce types.
      if (!isFactoryTestVerdictRequest(body)) return reply.code(400).send({ error: 'Invalid verdict' });
      const send = ([status, payload]: Answer) => reply.code(status).send(payload);
      const { testVerdictStore: store, githubIssueClient: github, projectStore } = app;
      const service = overview();
      if (!store || !github?.readTimeline || !projectStore || !service) return send(unavailable);

      const submission = submissionOf(number, body);
      const running = inFlight.get(submission.requestId);
      if (running) return send(running.fingerprint === submission.fingerprint ? await running.answer : conflict);

      const receipt: Answer = [200, {
        requestId: body.requestId, verdict: body.verdict, issue: number, project: body.project,
      } satisfies FactoryTestVerdictReceipt];
      const answerOf = (outcome: ApplyOutcome) => outcome === 'saved' ? receipt
        : outcome === 'replaced' ? stale : outcome === 'unchanged' ? unavailable : unconfirmed;
      const decide = async (): Promise<Answer> => {
        // Until the store says this request holds nothing, and again once it may, a failure cannot say nothing was saved.
        let mayBeSaved = true;
        /** What one request ID already stands for. A refusal is final: a newer test is answered with a new request. */
        const standing = (saved: StoredTestVerdict) => saved.fingerprint !== submission.fingerprint ? conflict
          : saved.status === 'rejected' ? stale : saved.status === 'done' ? receipt : null;
        try {
          const existing = await store.get(submission.requestId);
          mayBeSaved = existing !== null && existing.status !== 'rejected';
          const project = (await projectStore.list()).find((candidate) => candidate.id === body.project && candidate.active);
          /** Answers a saved request as it stands, finishing one still pending. */
          const take = async (saved: StoredTestVerdict, first?: TestBasis): Promise<Answer> => standing(saved) ??
            (project ? answerOf(await finish(app, { store, github, service }, project, saved, request.id, first)) : unconfirmed);
          if (existing) return await take(existing);
          if (!project) return [404, { error: 'Project not found' }];

          // Read together. The issue's answer still comes first, as a missing one has no test to read.
          const reading = service.checked(project, number);
          reading.catch(() => undefined);
          const issue = await github.readIssue(project.repo, number);
          if (!issue || issue.isPullRequest) return [404, { error: 'Issue not found' }];
          const offered = {
            ...submission, projectId: project.id, issue: number, revision: body.revision, verdict: body.verdict,
          };
          /** Saves the refusal, without the note, so the same request stays refused whatever the issue shows later. */
          const refuse = async (answer: Answer): Promise<Answer> => {
            const held = await store.refuse({ ...offered, note: null, reasons: [], build: null, asked: null });
            return held.status === 'rejected' && held.fingerprint === submission.fingerprint ? answer : take(held);
          };
          if (!awaitsDanTest(issue)) return await refuse(stale);
          let { item, basis } = await reading;
          // A failed read of the delivery is kept for a while, so one that would decide against him is made again.
          if (item?.test && item.test.revision !== body.revision && !basis.complete) {
            ({ item, basis } = await service.checked(project, number, []));
          }
          if (item?.stale) return unavailable;
          const test = item?.test;
          const otherNote = basis.note !== null && !body.revision.startsWith(noteTag(basis.note));
          // Only a note, or a test read in full, can say Dan answered another one; without them nothing is refused or saved.
          if (!otherNote && (!test || (test.revision !== body.revision && !basis.complete))) return unavailable;
          if (otherNote || test?.revision !== body.revision) {
            service.invalidate(project.id);
            return await refuse(stale);
          }

          const record: TestVerdictRecord = { ...offered, build: test.build ?? null, asked: basis.asked };
          // A claim whose answer is lost may still have been committed.
          mayBeSaved = true;
          const claimed = await store.claim(record);
          // Another answer holds this test; this request stays refused also if that one is later given up.
          if (claimed === 'conflict') return await refuse(conflict);
          const stored = await store.get(record.requestId);
          // Removed again by another attempt at this request, which wrote nothing.
          if (!stored) return unconfirmed;
          return await take(stored, claimed === 'claimed' ? basis : undefined);
        } catch {
          request.log.warn({ reqId: request.id, route: request.routeOptions.url }, 'factory.test_verdict_failed');
          return mayBeSaved ? unconfirmed : unavailable;
        }
      };
      const answer = decide();
      inFlight.set(submission.requestId, { fingerprint: submission.fingerprint, answer });
      try {
        return send(await answer);
      } finally {
        inFlight.delete(submission.requestId);
      }
    });
}

/** The private note is part of what one request ID means, so only its hash identifies a repeat. */
function submissionOf(issue: number, body: FactoryTestVerdictRequest) {
  const note = body.note?.trim() || null;
  const reasons = factoryTestReasons.filter((reason) => body.reasons.includes(reason));
  return {
    requestId: body.requestId.toLowerCase(), reasons, note,
    fingerprint: createHash('sha256')
      .update(JSON.stringify([issue, body.project, body.revision, body.verdict, reasons, note])).digest('hex'),
  };
}
