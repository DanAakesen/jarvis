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
/** Pull requests one pass may read; a larger release is finished by later passes, which keep what was read. */
const pullReadsPerPass = comparisonCommitLimit;
const pullNamingTtlMs = 60 * 60_000;
const pullNamingsKept = 1000;
/** The jobs of this repository's release workflows that apply an application, by their exact names. */
export const applicationJobs: Readonly<Record<string, readonly string[]>> = {
  Deploy: ['Backend (ACR and Container Apps)', 'Web (Static Web Apps)', 'Jarvis agent (ACR and Foundry)',
    'PI agent (Copilot harness in Foundry)'],
  'Runner deploy': ['deploy'],
};
/** The other jobs of those workflows, none of which deploys an application. */
export const supportingJobs: readonly string[] = ['Plan', 'prerequisite', 'Infrastructure (Bicep)',
  'Deterministic runtime readiness', 'Manual managed chat comparison', 'Live conversation acceptance',
  'Release result and failure evidence'];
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
  const application = new Set(applicationJobs[point.target]);
  const ran = jobs.filter((job) => application.has(job.name) && job.conclusion !== 'skipped');
  const applied = ran.filter((job) => job.conclusion === 'success').map((job) => job.name);
  const named = applied.join(', ').slice(0, 200);
  if (applied.length > 0 && applied.length === ran.length && point.outcome === 'success') {
    return { delivery: 'live', detail: `Deployed: ${named}` };
  }
  if (ran.length > 0) {
    return {
      delivery: 'unconfirmed',
      detail: applied.length > 0 ? `Partly applied (${named}), but the release did not pass`
        : 'The deployment did not succeed; part of it may have been applied',
    };
  }
  const succeeded = jobs.filter((job) => job.conclusion === 'success').map((job) => job.name);
  if (succeeded.some((name) => !supportingJobs.includes(name))) {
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
    // Numbers are read from the whole first line; only what is shown is cut.
    const line = message.split('\n')[0]!.trim();
    const title = line.slice(0, 200);
    const issues = new Set([...linkedIssueNumbers(message, repository), ...refsIssueNumbers(message, repository)]);
    const leading = Number(/^(\d{1,9}):\s/u.exec(line)?.[1]);
    if (knownIssues.has(leading)) issues.add(leading);
    const suffix = Number(/\(#(\d{1,9})\)$/u.exec(line)?.[1]);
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
  /** An Overview was read: record it at once and give it to its releases. What they delivered is read afterwards. */
  observed(project: Project, observation: IncomingObservation): void;
  /** A reading shown as Now, recorded in turn with the builds' readings. Resolves its id. */
  keep(project: Project, observation: IncomingObservation): Promise<string | null>;
  /** Something changed: when a release still waits for its picture, have the Overview read now, whether or not anyone looks. */
  boardChanged(projectId: string, refresh: (project: Project) => Promise<unknown>): void;
  idle(): Promise<void>;
}

const scopeOf = (project: Project) => ({ projectId: project.id, repository: project.repo });

/** Work for one project runs one piece at a time, in the order asked. */
function createLane(failed: (error: unknown) => void) {
  const tails = new Map<string, Promise<void>>();
  return {
    tails,
    add<T>(key: string, work: () => Promise<T>): Promise<T> {
      const result = (tails.get(key) ?? Promise.resolve()).then(work);
      tails.set(key, result.then(() => undefined, failed));
      return result;
    },
  };
}

export function createReleaseCapture(deps: ReleaseCaptureDeps): ReleaseCapture {
  const failed = (error: unknown) => deps.log.warn(safeErrorFields(error), 'factory.release_capture_failed');
  // Reading GitHub can take minutes, so it never stands before a reading being recorded.
  const observations = createLane(failed);
  const enrichment = createLane(failed);
  const prompts = createLane(failed);
  const prompted = new Set<string>();
  const waiting = new Map<string, Set<number>>();
  const namings = new Map<string, { readonly naming: PullNaming; readonly at: number }>();

  /** Reads through what was read lately, and stops reading once the pass has had its share. */
  const namingWithin = (repository: string, budget: { reads: number }, read: (number: number) => Promise<PullNaming>) =>
    async (number: number): Promise<PullNaming> => {
      const key = `${repository.toLowerCase()}#${number}`;
      const known = namings.get(key);
      if (known && deps.now() - known.at < pullNamingTtlMs) return known.naming;
      if (budget.reads <= 0) throw new Error('The pull requests of this pass are all read');
      budget.reads -= 1;
      const naming = await read(number);
      namings.delete(key);
      namings.set(key, { naming, at: deps.now() });
      if (namings.size > pullNamingsKept) namings.delete(namings.keys().next().value!);
      return naming;
    };

  /**
   * Delivery first, then the changes against the last release proven to have delivered. What cannot be read is tried again
   * later, then left as not known.
   */
  async function check(store: ReleaseTimelineStore, project: Project, members: ReadonlySet<number>): Promise<void> {
    const evidence = deps.evidence();
    if (!evidence) return;
    const scope = scopeOf(project);
    const budget = { reads: pullReadsPerPass };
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
          comparison: await evidence.compare(project.repo, baseline.base.sha, read.sha),
          naming: namingWithin(project.repo, budget, await deps.naming(project.repo)),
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

  /** At most one pass runs and one waits per project; a waiting one learns of further issues. */
  function enrich(store: ReleaseTimelineStore, project: Project, numbers: readonly number[]): void {
    const key = `${project.id} ${project.repo}`;
    const queued = waiting.get(key);
    if (queued) {
      for (const number of numbers) queued.add(number);
      return;
    }
    const members = new Set(numbers);
    waiting.set(key, members);
    void enrichment.add(project.id, () => {
      waiting.delete(key);
      return check(store, project, members);
    });
  }

  return {
    observed(project, observation) {
      const store = deps.store();
      if (!store) return;
      void observations.add(project.id, async () => {
        try {
          await store.observe(scopeOf(project), observation, true);
        } finally {
          enrich(store, project, observation.members.map((member) => member.number));
        }
      });
    },
    keep(project, observation) {
      const store = deps.store();
      return store ? observations.add(project.id, () => store.observe(scopeOf(project), observation, false))
        : Promise.resolve(null);
    },
    boardChanged(projectId, refresh) {
      const store = deps.store();
      if (prompted.has(projectId) || !store) return;
      prompted.add(projectId);
      void prompts.add(projectId, async () => {
        prompted.delete(projectId);
        const project = (await deps.projects()).find((candidate) => candidate.id === projectId && candidate.active);
        if (project && await store.hasPending(scopeOf(project))) await refresh(project);
      });
    },
    async idle() {
      let seen: Promise<void>[] = [];
      for (;;) {
        const current = [observations, enrichment, prompts].flatMap((lane) => [...lane.tails.values()]);
        if (current.every((tail) => seen.includes(tail))) return;
        seen = current;
        await Promise.all(current);
      }
    },
  };
}
