/**
 * Dan's verdict on one tested revision, from Factory to its issue. The verdict is saved in Jarvis first, then written to GitHub in
 * steps that can all be repeated, so a lost answer or a restart finishes it instead of doing it twice. It never merges, closes or
 * starts work, and Dan's note stays in Jarvis.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  factoryTestReasons, isFactoryTestVerdictRequest, type FactoryOverviewItem, type FactoryTestVerdictReceipt,
  type FactoryTestVerdictRequest,
} from '@jarvis/contracts';
import { GitHubIssueRequestError, type GitHubIssueClient } from '../github/issues.js';
import { awaitsDanTest } from './board.js';
import type { FactoryOverviewService } from './overview-service.js';
import type { Project } from './projects.js';
import { parseTestNote, testVerdictLabels, verdictComment, verdictMarker } from './test-handoff.js';
import type { StoredTestVerdict, TestVerdictRecord, TestVerdictStore } from './test-verdict-store.js';

const leaseSeconds = 120;
/** A verdict GitHub keeps refusing, or one so old that a newer test may have started, is given up. */
const maxAttempts = 30;
const maxPendingAgeMs = 6 * 60 * 60 * 1000;
export const testVerdictSweepMs = 60_000;

export type ApplyOutcome = 'saved' | 'unchanged' | 'unconfirmed';

/** Writes one saved verdict to its issue. `unchanged` means GitHub certainly holds nothing of it. */
export async function applyVerdict(
  github: GitHubIssueClient, repository: string, record: TestVerdictRecord,
): Promise<ApplyOutcome> {
  const { issue, verdict } = record;
  let writing = false;
  let posted = false;
  try {
    const marker = verdictMarker(record.requestId);
    posted = (await github.readComments(repository, issue)).some(({ body }) => body.includes(marker));
    if (!posted) {
      writing = true;
      await github.createComment(repository, issue, verdictComment({
        verdict, reasons: record.reasons, build: record.build, hasNote: record.note !== null,
      }), undefined, marker);
      posted = true;
    }
    const label = testVerdictLabels[verdict];
    await github.ensureLabel?.(repository, label.name, label.color, label.description);
    await github.addLabels(repository, issue, [label.name]);
    await github.removeLabel(repository, issue, testVerdictLabels[verdict === 'failed' ? 'approved' : 'failed'].name);
    if (verdict === 'failed') await github.removeLabel(repository, issue, 'CopilotLocal');
    // Last, so the test stays visible until the verdict is on the issue.
    await github.removeLabel(repository, issue, 'awaiting-test');
    const labels = (await github.readIssue(repository, issue))?.labels.map((name) => name.toLowerCase());
    return labels?.includes(label.name) && !labels.includes('awaiting-test') &&
      !(verdict === 'failed' && labels.includes('copilotlocal')) ? 'saved' : 'unconfirmed';
  } catch (error) {
    const refused = error instanceof GitHubIssueRequestError && error.status >= 400 && error.status < 500 && error.status !== 408;
    return !posted && (!writing || refused) ? 'unchanged' : 'unconfirmed';
  }
}

interface Dependencies {
  readonly store: TestVerdictStore;
  readonly github: GitHubIssueClient;
}

/** Applies a saved verdict while holding it, and records how that went. */
async function finish(
  app: FastifyInstance, { store, github }: Dependencies, project: Project, record: StoredTestVerdict, reqId?: string,
): Promise<ApplyOutcome> {
  if (!await store.lease(record.requestId, leaseSeconds)) return 'unconfirmed';
  let outcome = await applyVerdict(github, project.repo, record);
  if (outcome === 'saved') {
    await store.complete(record.requestId);
    app.publishFactoryBoardChange?.(project.id, 'factory_action', reqId);
  } else if (outcome === 'unchanged' && record.attempts === 0) {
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
export async function recoverTestVerdicts(app: FastifyInstance, now = Date.now): Promise<void> {
  const { testVerdictStore: store, githubIssueClient: github, projectStore } = app;
  if (!store || !github || !projectStore) return;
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
    // A retry can never report "unchanged" as final: an attempt before it may have reached GitHub.
    await finish(app, { store, github }, project, { ...record, attempts: record.attempts || 1 });
  }
}

export function registerTestVerdicts(
  app: FastifyInstance, overview: () => FactoryOverviewService | null, sweepMs = testVerdictSweepMs,
): void {
  let timer: NodeJS.Timeout | null = null;
  app.addHook('onReady', async () => {
    timer = setInterval(() => {
      if (!app.isStopping) void recoverTestVerdicts(app).catch(() => app.log.warn({}, 'factory.test_verdict_recovery_failed'));
    }, sweepMs);
    timer.unref();
  });
  app.addHook('onClose', async () => { if (timer) clearInterval(timer); });

  app.post<{ Params: { number: string }; Body: unknown }>(
    '/factory/issues/:number/verdict', { bodyLimit: 16 * 1024 }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!request.principal) return reply.code(403).send({ error: 'Forbidden' });
      const number = /^[1-9][0-9]{0,9}$/u.test(request.params.number) ? Number(request.params.number) : 0;
      if (number < 1 || number > 2_147_483_647) return reply.code(404).send({ error: 'Issue not found' });
      const { body } = request;
      // Validated here, not by a route schema, which would silently drop unknown fields and coerce types.
      if (!isFactoryTestVerdictRequest(body)) return reply.code(400).send({ error: 'Invalid verdict' });
      const { testVerdictStore: store, githubIssueClient: github, projectStore } = app;
      const service = overview();
      const unavailable = () => reply.code(503).send({ error: 'Nothing was saved. Try again.', code: 'unavailable' });
      if (!store || !github || !projectStore || !service) return unavailable();

      const submission = submissionOf(number, body);
      const receipt: FactoryTestVerdictReceipt = {
        requestId: body.requestId, verdict: body.verdict, issue: number, project: body.project,
      };
      const conflict = () => reply.code(409).send({ error: 'Refresh before sending a verdict', code: 'conflict' });
      const stale = () => reply.code(409).send({ error: 'Refresh before sending a verdict', code: 'stale' });
      const unconfirmed = () => reply.code(502)
        .send({ error: 'Not confirmed yet. Send it again to check.', code: 'unconfirmed' });
      const answer = (outcome: ApplyOutcome) => outcome === 'saved' ? reply.send(receipt)
        : outcome === 'unchanged' ? unavailable() : unconfirmed();
      // Once a verdict is saved, a failure no longer means nothing changed.
      let saved = false;
      try {
        const project = (await projectStore.list()).find((candidate) => candidate.id === body.project && candidate.active);
        const existing = await store.get(submission.requestId);
        if (existing && existing.status !== 'rejected') {
          if (existing.fingerprint !== submission.fingerprint) return conflict();
          if (existing.status === 'done') return reply.send(receipt);
          saved = true;
          if (!project) return unconfirmed();
          return answer(await finish(app, { store, github }, project, existing, request.id));
        }
        if (!project) return reply.code(404).send({ error: 'Project not found' });

        // The issue and its test note are read fresh; the delivery they belong to comes from the overview Dan was shown.
        const issue = await github.readIssue(project.repo, number);
        if (!issue || issue.isPullRequest) return reply.code(404).send({ error: 'Issue not found' });
        if (!awaitsDanTest(issue)) return stale();
        const shown = async () => (await service.detailed(project)).items.find((item) => item.issue.number === number);
        let item = await shown();
        if (item?.test?.revision !== body.revision) {
          service.invalidate(project.id);
          item = await shown();
        }
        const note = parseTestNote(await github.readComments(project.repo, number), project.repo.split('/')[0]!);
        if (!item?.test || item.test.revision !== body.revision || !sameNote(item.test, note)) {
          service.invalidate(project.id);
          return stale();
        }

        if (existing) await store.discard(existing.requestId);
        const record: TestVerdictRecord = {
          ...submission, projectId: project.id, issue: number, revision: body.revision, verdict: body.verdict,
          build: note.build ?? null,
        };
        const claimed = await store.claim(record);
        if (claimed === 'conflict') return conflict();
        saved = true;
        const stored = await store.get(record.requestId);
        if (!stored || stored.fingerprint !== record.fingerprint) return conflict();
        if (stored.status === 'done') return reply.send(receipt);
        return answer(await finish(app, { store, github }, project, stored, request.id));
      } catch {
        request.log.warn({ reqId: request.id, route: request.routeOptions.url }, 'factory.test_verdict_failed');
        return saved ? unconfirmed() : unavailable();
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

function sameNote(shown: NonNullable<FactoryOverviewItem['test']>, read: ReturnType<typeof parseTestNote>): boolean {
  return shown.try === read.try && shown.expect === read.expect && shown.build === read.build;
}
