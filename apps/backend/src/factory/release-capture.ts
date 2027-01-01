import type { FactoryTimelineContents } from '@jarvis/contracts';
import type { ReleaseComparison, ReleaseEvidenceReader, ReleaseJob } from '../github/release-evidence.js';
import { comparisonCommitLimit } from '../github/release-evidence.js';
import type { GithubWebhookMapping } from '../github/webhook-mapping.js';
import { safeErrorFields } from '../logging.js';
import { linkedIssueNumbers, refsIssueNumbers, type PullNaming } from './board.js';
import type { Project } from './projects.js';
import { productionWorkflows, testFlightUpload } from './release-delivery.js';
import type { IncomingObservation, ReleaseTimelineStore, TimelinePointRecord } from './release-timeline.js';

/** How long a run's jobs or a comparison are retried before the release keeps "unconfirmed" or "unknown". */
const evidenceRetryMs = 24 * 60 * 60_000;
const checksPerPass = 4;
/** A failed reading is tried again no sooner than this, the Overview's own reconcile interval. */
const evidenceRetryIntervalMs = 15 * 60_000;
/** The jobs of this repository's release workflows that apply an application. Any other job is no proof. */
const applicationJobs: Readonly<Record<string, RegExp>> = {
  Deploy: /^(?:Backend|Web|Jarvis agent|PI agent) \(/u,
  'Runner deploy': /^deploy$/u,
};
const supportingJob = new RegExp('^(?:Plan|prerequisite|Infrastructure \\(Bicep\\)|Deterministic runtime readiness|' +
  'Manual managed chat comparison|Live conversation acceptance|Release result and failure evidence)$', 'u');
const uploadStep = /upload to testflight/iu;

export interface ReleasePointEvent {
  readonly source: 'run' | 'deployment';
  readonly sourceId: number;
  readonly attempt: number;
  readonly runId: number | null;
  readonly kind: TimelinePointRecord['kind'];
  readonly target: string;
  readonly outcome: TimelinePointRecord['outcome'];
  readonly delivery: TimelinePointRecord['delivery'];
  readonly deliveryDetail: string;
  readonly deliveryChecked: boolean;
  readonly build: number | null;
  readonly sha: string;
  readonly url: string | null;
  readonly eventAt: number;
}

/**
 * The release a webhook reports, if it is one: a finished TestFlight upload run, a finished production release run, or a
 * settled production deployment. Skipped runs carry no conclusion and receipt-only checks keep their own name.
 */
export function releasePointOf(mapping: GithubWebhookMapping): ReleasePointEvent | null {
  if (mapping.kind === 'deployment_status') {
    if (mapping.environment.toLowerCase() !== 'production' || (mapping.status !== 'success' && mapping.status !== 'failure')) return null;
    return {
      source: 'deployment', sourceId: mapping.id, attempt: 1, runId: mapping.workflowRunId ?? null, kind: 'server',
      target: 'production', outcome: mapping.status, delivery: mapping.status === 'success' ? 'live' : 'none',
      deliveryDetail: mapping.status === 'success' ? 'GitHub reported the production deployment succeeded'
        : 'The production deployment failed',
      deliveryChecked: true, build: null, sha: mapping.sha,
      url: mapping.workflowRunId ? `https://github.com/${mapping.repository}/actions/runs/${mapping.workflowRunId}` : null,
      eventAt: Date.parse(mapping.at),
    };
  }
  if (mapping.kind !== 'workflow_run' || mapping.status !== 'completed' || mapping.conclusion === null) return null;
  const name = mapping.recordedName ?? mapping.name;
  const build = testFlightUpload.exec(name)?.[1];
  const lower = name.toLowerCase();
  const server = productionWorkflows.has(lower);
  const eventAt = Date.parse(mapping.completedAt ?? mapping.startedAt ?? '');
  if ((!build && !server) || !Number.isFinite(eventAt)) return null;
  const outcome = mapping.conclusion;
  const uploaded = build !== undefined && outcome === 'success';
  return {
    source: 'run', sourceId: mapping.id, attempt: mapping.runAttempt ?? 1, runId: mapping.id,
    kind: build ? 'testflight' : 'server',
    target: build ? 'TestFlight' : lower.includes('runner') ? 'Runner deploy' : 'Deploy',
    outcome,
    delivery: uploaded ? 'uploaded' : 'unconfirmed',
    deliveryDetail: uploaded ? 'Uploaded to TestFlight; Apple availability is not confirmed'
      : outcome === 'success' ? 'The run succeeded; what it deployed is not confirmed yet'
        : outcome === 'failure' ? 'The release run failed' : 'The release run was cancelled',
    deliveryChecked: uploaded,
    build: build ? Number(build) : null,
    sha: mapping.headSha,
    url: mapping.url ?? null,
    eventAt,
  };
}

/** What a run delivered, from its jobs: a green run alone does not show that an application was deployed. */
export function deliveryFromJobs(
  point: Pick<TimelinePointRecord, 'kind' | 'outcome' | 'target'>, jobs: readonly ReleaseJob[],
): { readonly delivery: TimelinePointRecord['delivery']; readonly detail: string } {
  if (point.kind === 'testflight') {
    const uploads = jobs.flatMap((job) => job.steps).filter((step) => uploadStep.test(step.name));
    if (uploads.length === 0) return { delivery: 'unconfirmed', detail: 'The run failed; whether it uploaded is not known' };
    return uploads.some((step) => step.conclusion === 'success')
      ? { delivery: 'uploaded', detail: 'Uploaded to TestFlight, but a later step did not succeed; Apple availability is not confirmed' }
      : { delivery: 'none', detail: 'Nothing was uploaded' };
  }
  const succeeded = jobs.filter((job) => job.conclusion === 'success').map((job) => job.name);
  const applied = succeeded.filter((name) => applicationJobs[point.target]?.test(name));
  const named = applied.join(', ').slice(0, 200);
  if (applied.length > 0) {
    return point.outcome === 'success' ? { delivery: 'live', detail: `Deployed: ${named}` }
      : { delivery: 'unconfirmed', detail: `Partly applied (${named}), but the release did not pass` };
  }
  if (succeeded.some((name) => !supportingJob.test(name))) {
    return { delivery: 'unconfirmed', detail: 'No known application job succeeded, so what was deployed is not confirmed' };
  }
  if (point.outcome !== 'success') return { delivery: 'none', detail: 'Nothing was deployed' };
  return succeeded.some((name) => name.startsWith('Infrastructure'))
    ? { delivery: 'none', detail: 'Only infrastructure was deployed; no application changed' }
    : { delivery: 'none', detail: 'Nothing was deployed (superseded or unchanged)' };
}

/**
 * The changes in a release, with the issues each one names. A change whose issue cannot be told says so (`issues: null`)
 * and, like a pull request that cannot be read (`unread`), makes the list partial, so no count is taken from it.
 */
export async function releaseContents(input: {
  readonly repository: string;
  readonly base: string;
  readonly head: string;
  readonly comparison: ReleaseComparison;
  readonly knownIssues: ReadonlySet<number>;
  readonly naming: (number: number) => Promise<PullNaming>;
  /** A release since `base` may have delivered some of these already. */
  readonly earlierUnconfirmed?: boolean;
}): Promise<{ readonly contents: FactoryTimelineContents; readonly unread: boolean }> {
  const { repository, comparison, knownIssues } = input;
  const reads = new Map<number, Promise<PullNaming | null>>();
  const commits: FactoryTimelineContents['commits'] = [];
  let unread = false;
  const listed = comparison.status === 'behind' ? [] : comparison.commits.slice(0, comparisonCommitLimit);
  for (const { sha, message } of [...listed].reverse()) {
    const title = message.split('\n')[0]!.trim().slice(0, 200);
    const issues = new Set([...linkedIssueNumbers(message, repository), ...refsIssueNumbers(message, repository)]);
    const leading = Number(/^(\d{1,9}):\s/u.exec(title)?.[1]);
    if (knownIssues.has(leading)) issues.add(leading);
    const suffix = Number(/\(#(\d{1,9})\)$/u.exec(title)?.[1]);
    let pr: number | null = null;
    let named = false;
    if (suffix && knownIssues.has(suffix)) issues.add(suffix);
    else if (suffix) {
      const read = reads.get(suffix) ?? input.naming(suffix).catch(() => null);
      reads.set(suffix, read);
      const naming = await read;
      if (naming) {
        pr = suffix;
        named = true;
        for (const issue of [...naming.linkedIssues, ...naming.refsIssues ?? []]) issues.add(issue);
      } else unread = true;
    }
    commits.push({
      sha, title, url: `https://github.com/${repository}/commit/${sha}`, pr,
      issues: named || issues.size > 0 ? [...issues].sort((left, right) => left - right) : null,
    });
  }
  const reason = comparison.status === 'behind' ? null
    : input.earlierUnconfirmed ? 'An earlier release is not confirmed, so some of these may already have been delivered'
      : comparison.status === 'diverged' ? 'Built from another branch than the previous release; some changes may already have been in it'
        : comparison.total > listed.length ? `Only ${listed.length} of ${comparison.total} changes are listed`
          : unread ? 'Some pull requests could not be read'
            : commits.some((commit) => commit.issues === null) ? 'Some changes have no known issue' : null;
  return {
    unread,
    contents: {
      status: reason === null ? 'complete' : 'partial',
      reason: comparison.status === 'behind' ? 'Older than the previous delivered release, so it adds nothing' : reason,
      base: input.base, head: input.head, commits,
    },
  };
}

export interface ReleaseCaptureDeps {
  readonly store: () => ReleaseTimelineStore | null;
  readonly projects: () => Promise<readonly Project[]>;
  readonly evidence: () => ReleaseEvidenceReader | null;
  /** Reads what a pull request names, with one token for the whole release. */
  readonly naming: (repository: string) => Promise<(number: number) => Promise<PullNaming>>;
  readonly now: () => number;
  readonly log: { warn(fields: Record<string, unknown>, message: string): void };
}

export interface ReleaseCapture {
  /** An Overview was read: record it, give it to the releases it belongs to, then read what they delivered. */
  observed(project: Project, observation: IncomingObservation): void;
  /** Something changed: when a release still waits for its picture, have the Overview read now, whether or not anyone looks. */
  boardChanged(projectId: string, refresh: (project: Project) => Promise<unknown>): void;
  idle(): Promise<void>;
}

export function createReleaseCapture(deps: ReleaseCaptureDeps): ReleaseCapture {
  const chains = new Map<string, Promise<void>>();
  const prompted = new Set<string>();
  const enqueue = (projectId: string, work: () => Promise<void>) => {
    chains.set(projectId, (chains.get(projectId) ?? Promise.resolve()).then(work).catch((error: unknown) => {
      deps.log.warn(safeErrorFields(error), 'factory.release_capture_failed');
    }));
  };

  /**
   * Delivery first, then the changes against the last release proven to have delivered. What cannot be read is tried again
   * later, then left as not known.
   */
  async function check(store: ReleaseTimelineStore, project: Project, members: ReadonlySet<number>): Promise<void> {
    const evidence = deps.evidence();
    if (!evidence) return;
    const scope = { projectId: project.id, repository: project.repo };
    for (const { id } of await store.unchecked(scope, checksPerPass, deps.now() - evidenceRetryIntervalMs)) {
      let point = await store.point(scope, id);
      if (!point) continue;
      const expired = deps.now() - point.eventAt > evidenceRetryMs;
      const retry = async (stage: 'jobs' | 'contents') => {
        deps.log.warn({ stage }, 'factory.release_evidence_unavailable');
        await store.deferEvidence(id, deps.now());
      };
      if (!point.deliveryChecked) {
        try {
          const read = deliveryFromJobs(point, await evidence.jobs(project.repo, point.runId!, point.attempt));
          await store.saveDelivery(id, read.delivery, read.detail);
        } catch {
          await retry('jobs');
          if (expired) await store.saveDelivery(id, point.delivery, point.deliveryDetail);
        }
        // Saving a delivery changes what comparisons hold, so the release is read again.
        point = await store.point(scope, id);
        if (!point) continue;
      }
      if (point.contentsFinal) continue;
      const read = point;
      const unknown = (reason: string) =>
        store.saveContents(read, { status: 'unknown', reason, base: null, head: read.sha, commits: [] },
          { base: null, final: true });
      try {
        const baseline = await store.baseline(scope, read);
        if (baseline.waiting) continue;
        if (!baseline.base) {
          await unknown('No earlier confirmed release to compare with');
          continue;
        }
        const pictured = read.observationId
          ? (await store.observations(scope, [read.observationId])).get(read.observationId)?.members ?? [] : [];
        const listed = await releaseContents({
          repository: project.repo, base: baseline.base.sha, head: read.sha, earlierUnconfirmed: baseline.unconfirmed,
          knownIssues: new Set([...members, ...pictured.map((member) => member.number)]),
          comparison: await evidence.compare(project.repo, baseline.base.sha, read.sha), naming: await deps.naming(project.repo),
        });
        const final = !listed.unread || expired;
        await store.saveContents(read, listed.contents, { base: baseline.base, final });
        if (!final) await retry('contents');
      } catch {
        await retry('contents');
        if (expired) await unknown('The changes could not be read');
      }
    }
  }

  return {
    observed(project, observation) {
      enqueue(project.id, async () => {
        const store = deps.store();
        if (!store) return;
        await store.observe({ projectId: project.id, repository: project.repo }, observation, true);
        await check(store, project, new Set(observation.members.map((member) => member.number)));
      });
    },
    boardChanged(projectId, refresh) {
      if (prompted.has(projectId) || !deps.store()) return;
      prompted.add(projectId);
      enqueue(projectId, async () => {
        prompted.delete(projectId);
        const project = (await deps.projects()).find((candidate) => candidate.id === projectId && candidate.active);
        if (project && await deps.store()!.hasPending({ projectId, repository: project.repo })) await refresh(project);
      });
    },
    async idle() {
      let seen: Promise<void>[] = [];
      for (;;) {
        const current = [...chains.values()];
        if (current.every((chain) => seen.includes(chain))) return;
        seen = current;
        await Promise.all(current);
      }
    },
  };
}
