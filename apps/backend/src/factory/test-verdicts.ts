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
import { awaitsDanTest, linkedIssueNumbers, refsIssueNumbers } from './board.js';
import type { FactoryOverviewService } from './overview-service.js';
import type { Project } from './projects.js';
import {
  noteTag, parseTestNote, testBuildOf, testVerdictLabels, verdictComment, verdictMarker, verdictMarkerPrefix,
} from './test-handoff.js';
import type { StoredTestVerdict, TestVerdictRecord, TestVerdictStore } from './test-verdict-store.js';

const leaseSeconds = 120;
/** A verdict GitHub keeps refusing, or one so old that a newer test may have started, is given up. */
const maxAttempts = 30;
const maxPendingAgeMs = 6 * 60 * 60 * 1000;
export const testVerdictSweepMs = 60_000;

/** `replaced`: the test is no longer the one Dan answered, so nothing more is written and the verdict is given up. */
export type ApplyOutcome = 'saved' | 'unchanged' | 'unconfirmed' | 'replaced';

/** Whether the test now offered is the one answered. `unknown`: that could not be established. */
export type OfferedTest = 'same' | 'other' | 'unknown';

const testLabel = 'awaiting-test';
const claimLabel = 'copilotlocal';

/**
 * The pull requests that close or refer to the issue and merged since its test was last asked for, so any may be a newer build than
 * the one tried. Both times are GitHub's own.
 */
function mergedSinceAsked(timeline: readonly IssueTimelineEntry[], repository: string, issue: number): string[] {
  const asked = timeline.reduce((last, entry) =>
    entry.type === 'labeled' && entry.label.toLowerCase() === testLabel && entry.at ? Date.parse(entry.at) : last, 0);
  const pulls = `https://github.com/${repository}/pull/`.toLowerCase();
  return timeline.flatMap((entry) => entry.type === 'merged' && !(Date.parse(entry.at) < asked) &&
    entry.url.toLowerCase().startsWith(pulls) &&
    (linkedIssueNumbers(entry.text, repository).has(issue) || refsIssueNumbers(entry.text, repository).has(issue))
    ? [entry.url] : []);
}

type Answer = readonly [status: number, body: object];
const conflict: Answer = [409, { error: 'Refresh before sending a verdict', code: 'conflict' }];
const stale: Answer = [409, { error: 'Refresh before sending a verdict', code: 'stale' }];
const unconfirmed: Answer = [502, { error: 'Not confirmed yet. Send it again to check.', code: 'unconfirmed' }];
const unavailable: Answer = [503, { error: 'Nothing was saved. Try again.', code: 'unavailable' }];

/**
 * Writes one saved verdict to its issue, as far as that cannot reach a newer test or another developer's claim. The issue's
 * timeline orders comments and label changes, so no clock or updated time is needed:
 * - another test note, a later test request or a later verdict means the test was replaced;
 * - a claim is released only before anything is posted, and only when it is older than the test request;
 * - a test still labelled is answered only while `offered` finds it to be the same one; another one found before anything is
 *   posted gives the verdict up.
 * `unchanged` means this call left nothing on GitHub.
 */
export async function applyVerdict(
  github: GitHubIssueClient, repository: string, record: TestVerdictRecord,
  offered: (posted: boolean, timeline: readonly IssueTimelineEntry[]) => Promise<OfferedTest>,
): Promise<ApplyOutcome> {
  const { issue, verdict } = record;
  const own = testVerdictLabels[verdict];
  const opposite = testVerdictLabels[verdict === 'failed' ? 'approved' : 'failed'].name;
  let writing = false;
  let changed = false;
  let posted = false;
  try {
    // Neither read depends on the other, and reading them together mints one token.
    const [timeline, found] = await Promise.all([
      github.readTimeline!(repository, issue), github.readIssue(repository, issue),
    ]);
    if (!found) return 'replaced';
    const marker = verdictMarker(record.requestId);
    const at = timeline.findIndex((entry) => entry.type === 'commented' && entry.body.includes(marker));
    posted = at >= 0;
    const lastLabeled = (name: string) => timeline.reduce(
      (last, entry, index) => entry.type === 'labeled' && entry.label.toLowerCase() === name ? index : last, -1);
    const comments = timeline.flatMap((entry) => entry.type === 'commented' ? [entry] : []);
    if (!record.revision.startsWith(noteTag(parseTestNote(comments, repository.split('/')[0]!)))) return 'replaced';
    if (posted && (lastLabeled(testLabel) > at || timeline.slice(at + 1).some((entry) =>
      entry.type === 'commented' && entry.author.endsWith('[bot]') && entry.body.includes(verdictMarkerPrefix)))) {
      return 'replaced';
    }
    const labels = new Set(found.labels.map((name) => name.toLowerCase()));
    const testing = labels.has(testLabel);
    if (!posted && (!testing || found.state !== 'open')) return 'replaced';
    // A test that cannot be shown to be the same one is left alone and tried again. Asked right before the first write.
    if (testing && found.state === 'open') {
      const test = await offered(posted, timeline);
      if (test !== 'same') return test === 'other' && !posted ? 'replaced' : 'unconfirmed';
    }

    if (verdict === 'failed' && !posted && labels.has(claimLabel) && lastLabeled(claimLabel) <= lastLabeled(testLabel)) {
      writing = true;
      await github.removeLabel(repository, issue, 'CopilotLocal');
      changed = true;
    }
    if (!posted) {
      writing = true;
      await github.createComment(repository, issue, verdictComment({
        verdict, reasons: record.reasons, build: record.build, hasNote: record.note !== null,
      }), undefined, marker);
      posted = true;
    }
    // Once the test label is gone, a verdict label taken off again on pickup is not put back.
    const applied = at >= 0 && lastLabeled(own.name) > at;
    writing = true;
    if (testing || !applied) {
      await github.ensureLabel?.(repository, own.name, own.color, own.description);
      await github.addLabels(repository, issue, [own.name]);
    }
    if (labels.has(opposite) && (testing || lastLabeled(opposite) < at)) await github.removeLabel(repository, issue, opposite);
    // Last, so the test stays visible until the verdict is on the issue.
    if (testing) await github.removeLabel(repository, issue, testLabel);
    const after = new Set((await github.readIssue(repository, issue))?.labels.map((name) => name.toLowerCase()));
    return !after.has(testLabel) && (after.has(own.name) || applied) ? 'saved' : 'unconfirmed';
  } catch (error) {
    const refused = error instanceof GitHubIssueRequestError && error.status >= 400 && error.status < 500 && error.status !== 408;
    return !posted && !changed && (!writing || refused) ? 'unchanged' : 'unconfirmed';
  }
}

interface Dependencies {
  readonly store: TestVerdictStore;
  readonly github: GitHubIssueClient;
  readonly service: FactoryOverviewService;
}

/** Applies a saved verdict while holding it, and records how that went. `first` is the request that saved it. */
async function finish(
  app: FastifyInstance, { store, github, service }: Dependencies, project: Project, record: StoredTestVerdict,
  first: boolean, reqId?: string,
): Promise<ApplyOutcome> {
  if (!await store.lease(record.requestId, leaseSeconds)) return 'unconfirmed';
  // Events elsewhere say nothing about this test; a merge for its issue may, and only that has the first request read it again.
  const offered = async (posted: boolean, timeline: readonly IssueTimelineEntry[]): Promise<OfferedTest> => {
    const merged = new Set(mergedSinceAsked(timeline, project.repo, record.issue));
    // The first request has just read the test.
    if (first && merged.size === 0) return 'same';
    try {
      // Read afresh, so a build delivered since is seen.
      const item = (await service.checked(project, record.issue)).items.find((entry) => entry.issue.number === record.issue);
      const revision = item && !item.stale ? item.test?.revision : undefined;
      if (revision === undefined) return 'unknown';
      // Once posted only the build has to match: a draft pull request opened for the rework is not another build.
      if (posted ? testBuildOf(revision) !== testBuildOf(record.revision) : revision !== record.revision) return 'other';
      // That reading may not hold what merged while it was made.
      const since = mergedSinceAsked(await github.readTimeline!(project.repo, record.issue), project.repo, record.issue);
      return since.every((url) => merged.has(url)) ? 'same' : 'unknown';
    } catch {
      return 'unknown';
    }
  };
  let outcome = await applyVerdict(github, project.repo, record, offered);
  if (outcome === 'saved' || outcome === 'replaced') {
    await (outcome === 'saved' ? store.complete(record.requestId) : store.reject(record.requestId));
    app.publishFactoryBoardChange?.(project.id, 'factory_action', reqId);
  } else if (outcome === 'unchanged' && first) {
    await store.discard(record.requestId);
  } else {
    // An earlier attempt may have written something, so this one cannot say nothing changed.
    outcome = 'unconfirmed';
    await store.release(record.requestId);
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
      await store.reject(record.requestId);
      app.log.warn({ projectId: record.projectId, verdict: record.verdict, outcome: 'rejected', attempts: record.attempts },
        'factory.test_verdict');
      continue;
    }
    await finish(app, { store, github, service }, project, record, false);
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
        try {
          const existing = await store.get(submission.requestId);
          mayBeSaved = existing !== null && existing.status !== 'rejected';
          const project = (await projectStore.list()).find((candidate) => candidate.id === body.project && candidate.active);
          if (existing && existing.status !== 'rejected') {
            if (existing.fingerprint !== submission.fingerprint) return conflict;
            if (existing.status === 'done') return receipt;
            if (!project) return unconfirmed;
            return answerOf(await finish(app, { store, github, service }, project, existing, false, request.id));
          }
          if (!project) return [404, { error: 'Project not found' }];

          // Read together. The issue's answer still comes first, as a missing one has no comments to read.
          const reading = Promise.all([service.checked(project), github.readComments(project.repo, number)]);
          reading.catch(() => undefined);
          const issue = await github.readIssue(project.repo, number);
          if (!issue || issue.isPullRequest) return [404, { error: 'Issue not found' }];
          if (!awaitsDanTest(issue)) return stale;
          const [overview, comments] = await reading;
          const item = overview.items.find((entry) => entry.issue.number === number);
          if (item?.stale) return unavailable;
          const note = parseTestNote(comments, project.repo.split('/')[0]!);
          if (!item?.test || item.test.revision !== body.revision || !body.revision.startsWith(noteTag(note))) {
            service.invalidate(project.id);
            return stale;
          }

          if (existing) await store.discard(existing.requestId);
          const record: TestVerdictRecord = {
            ...submission, projectId: project.id, issue: number, revision: body.revision, verdict: body.verdict,
            build: note.build ?? null,
          };
          // A claim whose answer is lost may still have been committed.
          mayBeSaved = true;
          const claimed = await store.claim(record);
          if (claimed === 'conflict') return conflict;
          const stored = await store.get(record.requestId);
          if (!stored || stored.fingerprint !== record.fingerprint) return conflict;
          if (stored.status === 'done') return receipt;
          return answerOf(await finish(app, { store, github, service }, project, stored, claimed === 'claimed', request.id));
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
