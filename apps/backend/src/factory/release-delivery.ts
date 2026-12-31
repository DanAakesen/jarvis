import type { GitGraph, ReleaseRecord, ReleaseViewRecords, WorkflowRunRecord } from './release-view.js';
import { rolloutStuckMs } from './rollout.js';

export type ReleaseState =
  | 'current' | 'released' | 'superseded' | 'deploying' | 'failed' | 'cancelled' | 'unconfirmed' | 'merged';

export interface ReleaseSummary extends ReleaseRecord {
  /** The recorded tag, the commit subject or the TestFlight build. Null when only the date identifies it. */
  readonly title: string | null;
  readonly state: ReleaseState;
  readonly detail: string;
  readonly deliveredAt: string | null;
}

// "Deploy" and "Runner deploy" are this repository's production deployments. Any other deploy-named workflow,
// such as a preview or staging one, is reported but proves nothing about production.
export const productionWorkflows = new Set(['deploy', '.github/workflows/deploy.yml', 'runner deploy', '.github/workflows/runner-deploy.yml']);
const otherDeployWorkflow = /^deploy\b|^\.github\/workflows\/deploy/iu;
export const testFlightUpload = /^Upload TestFlight build (\d{1,9})$/iu;
// Its receipt-only check records the current main commit, not the build's source, so only an upload run proves anything.
const testFlightEnvironment = 'ios-testflight';
/** The backend deploy and production records; a runner deploy never makes a release the current one. */
const primaryTargets = new Set(['run:deploy', 'run:.github/workflows/deploy.yml', 'environment:production']);
const maxTitleLength = 200;

type Outcome = 'success' | 'failure' | 'running' | 'stale' | 'cancelled' | 'unproven';

const outcomeText: Readonly<Record<Outcome, string>> = {
  success: 'succeeded', failure: 'failed', running: 'has not finished', stale: 'never reported a result',
  cancelled: 'was cancelled', unproven: 'finished without a result',
};

interface Source {
  readonly key: string;
  readonly label: string;
  /** Whether its success shows that the change reached production. */
  readonly delivers: boolean;
}

interface Attempt extends Source {
  readonly status: 'success' | 'failure' | 'running' | 'cancelled' | 'unproven';
  readonly startedAt: number;
  readonly endedAt: string | null;
}

interface Target extends Source {
  readonly outcome: Outcome;
  readonly endedAt: string | null;
}

function runSource(run: WorkflowRunRecord): Source | undefined {
  const name = run.workflow.toLowerCase();
  const production = productionWorkflows.has(name);
  if (production || otherDeployWorkflow.test(name)) {
    return { key: `run:${name}`, label: run.workflow, delivers: production };
  }
  const build = testFlightUpload.exec(run.workflow)?.[1];
  if (build) return { key: 'testflight', label: `TestFlight upload run for build ${build}`, delivers: false };
  // The producer's release workflow numbers a release; only a deployment shows that it reached production.
  if (run.workflow === 'Release' && run.trigger === 'push') {
    return { key: 'release', label: 'Release workflow', delivers: false };
  }
  return undefined;
}

/** The newest proven result of one target; a later cancelled or forgotten attempt does not undo it. */
function resolveTarget(attempts: Attempt[], now: number): Target {
  const newest = attempts.sort((left, right) => right.startedAt - left.startedAt);
  const settledAt = newest.findIndex(({ status }) => status === 'success' || status === 'failure');
  const unsettled = settledAt < 0 ? newest : newest.slice(0, settledAt);
  const settled = settledAt < 0 ? undefined : newest[settledAt];
  const running = unsettled.find((item) => item.status === 'running' && now - item.startedAt <= rolloutStuckMs);
  const { key, label, delivers, endedAt, status } = running ?? settled ?? newest[0]!;
  const outcome: Outcome = running || settled ? status
    : unsettled.some((item) => item.status === 'running') ? 'stale'
      : unsettled.some((item) => item.status === 'unproven') ? 'unproven' : 'cancelled';
  return { key, label, delivers, outcome, endedAt };
}

function targetsOf(release: ReleaseRecord, records: ReleaseViewRecords, now: number): Target[] {
  const attempts = new Map<string, Attempt[]>();
  const add = (attempt: Attempt) => attempts.set(attempt.key, [...attempts.get(attempt.key) ?? [], attempt]);
  for (const run of records.workflowRuns) {
    const source = run.releaseId === release.id ? runSource(run) : undefined;
    if (!source) continue;
    add({
      ...source,
      status: run.status !== 'completed' ? 'running' : run.conclusion ?? 'unproven',
      startedAt: Date.parse(run.startedAt ?? run.completedAt ?? release.createdAt),
      endedAt: run.completedAt,
    });
  }
  for (const item of records.deployments) {
    const environment = item.environment.toLowerCase();
    if (item.releaseId !== release.id || environment === testFlightEnvironment) continue;
    add({
      key: `environment:${environment}`,
      label: `Deployment to ${item.environment}`,
      delivers: environment === 'production',
      status: item.status === 'success' || item.status === 'failure' ? item.status : 'running',
      startedAt: Date.parse(item.at),
      endedAt: item.at,
    });
  }
  return [...attempts.values()].map((list) => resolveTarget(list, now));
}

function uploadedBuild(release: ReleaseRecord, runs: readonly WorkflowRunRecord[]): string | undefined {
  return runs
    .filter((run) => run.releaseId === release.id && run.conclusion === 'success')
    .map((run) => testFlightUpload.exec(run.workflow)?.[1])
    .filter((build) => build !== undefined)
    .sort((left, right) => Number(right) - Number(left))[0];
}

function titleOf(release: ReleaseRecord, subject: string | undefined, build: string | undefined): string | null {
  const version = release.version.trim();
  const title = version && version.toLowerCase() !== release.sha.toLowerCase()
    ? (/^\d+$/u.test(version) ? `Release ${version}` : version)
    : subject || (build ? `TestFlight build ${build}` : null);
  return title && title.length > maxTitleLength ? `${title.slice(0, maxTitleLength - 1).trimEnd()}…` : title;
}

const told = (targets: readonly Target[]) => targets.map((target) => `${target.label} ${outcomeText[target.outcome]}`);

/**
 * Says what each recorded release actually did, from its runs and deployment records only. The stored status is not
 * used: every push is recorded as building and most commits never deploy, so it cannot tell shipped from forgotten.
 */
export function describeReleases(records: ReleaseViewRecords, graph: GitGraph | null, now: number): ReleaseSummary[] {
  const subjects = new Map((graph?.commits ?? []).map((commit) =>
    [commit.sha.toLowerCase(), commit.message.split('\n')[0]!.trim()]));
  const newestFirst = [...records.releases]
    .sort((left, right) =>
      Date.parse(right.createdAt) - Date.parse(left.createdAt) || Number(right.id) - Number(left.id))
    .map((release) => ({ release, targets: targetsOf(release, records, now) }));
  const succeededLater = new Set<string>();
  let currentTaken = false;
  const summaries = new Map<string, ReleaseSummary>();

  // Main is linear, so a later deployment of the same target includes every earlier commit. An upload or a release
  // workflow ships nothing, so a later one covers no earlier failure.
  for (const { release, targets } of newestFirst) {
    const uploaded = uploadedBuild(release, records.workflowRuns);
    const delivered = targets.filter(({ delivers, outcome }) => delivers && outcome === 'success');
    const primary = delivered.find(({ key }) => primaryTargets.has(key));
    const success = primary ?? delivered[0];
    const unfinished = targets.filter(({ outcome }) => outcome !== 'success');
    const open = unfinished.filter(({ key, delivers, outcome }) =>
      !succeededLater.has(key) || (delivers && outcome === 'running'));
    const succeeded = success ? told([success]) : [];
    let state: ReleaseState;
    let reasons: string[];
    let deliveredAt: string | null = null;

    if (open.some(({ outcome }) => outcome === 'failure')) {
      state = 'failed';
      reasons = [...succeeded, ...told(open)];
    } else if (open.some(({ delivers, outcome }) => delivers && outcome === 'running')) {
      state = 'deploying';
      reasons = [...succeeded, ...told(open)];
    } else if (success && open.length > 0) {
      state = 'unconfirmed';
      reasons = [...succeeded, ...told(open)];
    } else if (success) {
      state = primary && !currentTaken ? 'current' : 'released';
      reasons = succeeded;
      deliveredAt = success.endedAt;
    } else if (unfinished.length > 0) {
      if (open.length === 0) {
        state = 'superseded';
        reasons = [...told(unfinished), 'a later successful deployment includes this change'];
      } else {
        const onlyCancelled = targets.every(({ outcome }) => outcome === 'cancelled');
        state = onlyCancelled ? 'cancelled' : 'unconfirmed';
        reasons = told(unfinished);
      }
    } else if (uploaded) {
      state = 'unconfirmed';
      reasons = [`Uploaded to TestFlight as build ${uploaded}`, 'Apple availability is not confirmed'];
    } else if (targets.some(({ key }) => key !== 'release')) {
      state = 'unconfirmed';
      reasons = [...told(targets), 'no production deployment is recorded'];
    } else if (targets.length > 0) {
      state = 'merged';
      reasons = [...told(targets), 'no deployment is recorded'];
    } else {
      state = 'merged';
      reasons = ['No deployment is recorded for this change'];
    }
    if (uploaded && !reasons[0]!.startsWith('Uploaded')) reasons.push(`uploaded to TestFlight as build ${uploaded}`);

    currentTaken ||= primary !== undefined;
    for (const { key, delivers, outcome } of targets) if (delivers && outcome === 'success') succeededLater.add(key);
    const proven = state === 'current' || state === 'released' || state === 'superseded';
    summaries.set(release.id, {
      ...release,
      // Clients built before `state` show the stored status, which must not say released without proof either.
      ...(release.status === 'released' && !proven
        ? { status: state === 'failed' || state === 'deploying' ? state : 'building', releasedAt: null }
        : {}),
      title: titleOf(release, subjects.get(release.sha.toLowerCase()), uploaded),
      state,
      detail: reasons.join('; '),
      deliveredAt,
    });
  }
  return records.releases.map((release) => summaries.get(release.id)!);
}
