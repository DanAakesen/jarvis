import type { FactoryTimelineContents } from '@jarvis/contracts';
import type { ReleaseComparison, ReleaseEvidenceReader, ReleaseJob } from '../github/release-evidence.js';
import type { GithubWebhookMapping } from '../github/webhook-mapping.js';
import { safeErrorFields } from '../logging.js';
import { linkedIssueNumbers, refsIssueNumbers, type PullNaming } from './board.js';
import type { Project } from './projects.js';
import { productionWorkflows, testFlightUpload } from './release-delivery.js';
import type { IncomingObservation, ReleaseTimelineStore, TimelinePointRecord } from './release-timeline.js';

/** How long a run's jobs or a comparison are retried before the release keeps "unconfirmed" or "unknown". */
const evidenceRetryMs = 24 * 60 * 60_000;
const checksPerPass = 4;
const maxPullReads = 20;
const supportingJob = /^(?:plan|result|prerequisite)$|infrastructure|readiness|release result|comparison|acceptance/iu;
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
  point: Pick<TimelinePointRecord, 'kind' | 'outcome'>, jobs: readonly ReleaseJob[],
): { readonly delivery: TimelinePointRecord['delivery']; readonly detail: string } {
  if (point.kind === 'testflight') {
    const uploads = jobs.flatMap((job) => job.steps).filter((step) => uploadStep.test(step.name));
    if (uploads.length === 0) return { delivery: 'unconfirmed', detail: 'The run failed; whether it uploaded is not known' };
    return uploads.some((step) => step.conclusion === 'success')
      ? { delivery: 'uploaded', detail: 'Uploaded to TestFlight, but a later step did not succeed; Apple availability is not confirmed' }
      : { delivery: 'none', detail: 'Nothing was uploaded' };
  }
  const applied = jobs.filter((job) => job.conclusion === 'success' && !supportingJob.test(job.name)).map((job) => job.name);
  const named = applied.join(', ').slice(0, 200);
  if (point.outcome !== 'success') {
    return applied.length > 0
      ? { delivery: 'unconfirmed', detail: `Partly applied (${named}), but the release did not pass` }
      : { delivery: 'none', detail: 'Nothing was deployed' };
  }
  if (applied.length > 0) return { delivery: 'live', detail: `Deployed: ${named}` };
  return jobs.some((job) => job.conclusion === 'success' && /infrastructure/iu.test(job.name))
    ? { delivery: 'none', detail: 'Only infrastructure was deployed; no application changed' }
    : { delivery: 'none', detail: 'Nothing was deployed (superseded or unchanged)' };
}

/**
 * The changes in a release, with the issues each one names. A change whose issue cannot be told says so (`issues: null`)
 * and makes the list partial, so no count is taken from it.
 */
export async function releaseContents(input: {
  readonly repository: string;
  readonly base: string;
  readonly head: string;
  readonly comparison: ReleaseComparison;
  readonly knownIssues: ReadonlySet<number>;
  readonly naming: (number: number) => Promise<PullNaming>;
}): Promise<FactoryTimelineContents> {
  const { repository, comparison, knownIssues } = input;
  const reads = new Map<number, Promise<PullNaming | null>>();
  const commits: FactoryTimelineContents['commits'] = [];
  for (const { sha, message } of comparison.status === 'behind' ? [] : [...comparison.commits].reverse()) {
    const title = message.split('\n')[0]!.trim().slice(0, 200);
    const issues = new Set([...linkedIssueNumbers(message, repository), ...refsIssueNumbers(message, repository)]);
    const leading = Number(/^(\d{1,9}):\s/u.exec(title)?.[1]);
    if (knownIssues.has(leading)) issues.add(leading);
    const suffix = Number(/\(#(\d{1,9})\)$/u.exec(title)?.[1]);
    let pr: number | null = null;
    let named = false;
    if (suffix && knownIssues.has(suffix)) issues.add(suffix);
    else if (suffix && (reads.has(suffix) || reads.size < maxPullReads)) {
      const read = reads.get(suffix) ?? input.naming(suffix).catch(() => null);
      reads.set(suffix, read);
      const naming = await read;
      if (naming) {
        pr = suffix;
        named = true;
        for (const issue of [...naming.linkedIssues, ...naming.refsIssues ?? []]) issues.add(issue);
      }
    }
    commits.push({
      sha, title, url: `https://github.com/${repository}/commit/${sha}`, pr,
      issues: named || issues.size > 0 ? [...issues].sort((left, right) => left - right) : null,
    });
  }
  const reason = comparison.status === 'behind' ? 'Older than the previous delivered release, so it adds nothing'
    : comparison.status === 'diverged' ? 'Built from another branch than the previous release; some changes may already have been in it'
      : comparison.total > comparison.commits.length ? `Only ${comparison.commits.length} of ${comparison.total} changes are listed`
        : commits.some((commit) => commit.issues === null) ? 'Some changes have no known issue' : null;
  return {
    status: reason === null || comparison.status === 'behind' ? 'complete' : 'partial',
    reason, base: input.base, head: input.head, commits,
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

  /** A delivery or comparison that cannot be read is retried by later passes, then left as not known. */
  async function check(store: ReleaseTimelineStore, project: Project, knownIssues: ReadonlySet<number>): Promise<void> {
    const evidence = deps.evidence();
    if (!evidence) return;
    for (const point of (await store.unchecked(project.id, checksPerPass)).reverse()) {
      const expired = deps.now() - point.eventAt > evidenceRetryMs;
      const failed = (stage: 'jobs' | 'contents') => deps.log.warn({ stage }, 'factory.release_evidence_unavailable');
      if (!point.deliveryChecked) {
        try {
          const read = deliveryFromJobs(point, await evidence.jobs(project.repo, point.runId!, point.attempt));
          await store.saveDelivery(point.id, read.delivery, read.detail);
        } catch {
          failed('jobs');
          if (expired) await store.saveDelivery(point.id, point.delivery, point.deliveryDetail);
        }
      }
      if (point.contents) continue;
      const unknown = (reason: string) =>
        store.saveContents(point.id, { status: 'unknown', reason, base: null, head: point.sha, commits: [] });
      try {
        const base = await store.previousDelivered(project.id, point);
        if (!base) await unknown('No earlier release to compare with');
        else {
          await store.saveContents(point.id, await releaseContents({
            repository: project.repo, base, head: point.sha, knownIssues,
            comparison: await evidence.compare(project.repo, base, point.sha), naming: await deps.naming(project.repo),
          }));
        }
      } catch {
        failed('contents');
        if (expired) await unknown('The changes could not be read');
      }
    }
  }

  return {
    observed(project, observation) {
      enqueue(project.id, async () => {
        const store = deps.store();
        if (!store) return;
        await store.observe(project.id, observation, true);
        await check(store, project, new Set(observation.members.map((member) => member.number)));
      });
    },
    boardChanged(projectId, refresh) {
      if (prompted.has(projectId) || !deps.store()) return;
      prompted.add(projectId);
      enqueue(projectId, async () => {
        prompted.delete(projectId);
        if (!await deps.store()!.hasPending(projectId)) return;
        const project = (await deps.projects()).find((candidate) => candidate.id === projectId && candidate.active);
        if (project) await refresh(project);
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
