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

const deployWorkflow = /\bdeploy\b|(?:^|\/)deploy[^/]*\.ya?ml$/iu;
const testFlightUpload = /^Upload TestFlight build (\d{1,9})$/iu;
// Its receipt-only check records the current main commit, not the build's source, so only an upload run proves anything.
const testFlightEnvironment = 'ios-testflight';
const maxTitleLength = 200;

type Outcome = 'success' | 'failure' | 'running' | 'stale' | 'cancelled';

interface Attempt {
  readonly label: string;
  readonly status: 'success' | 'failure' | 'running' | 'cancelled';
  readonly startedAt: number;
  readonly endedAt: string | null;
}

interface Target {
  readonly label: string;
  readonly outcome: Outcome;
  readonly endedAt: string | null;
}

function runAttempt(run: WorkflowRunRecord, release: ReleaseRecord): Attempt {
  return {
    label: run.workflow,
    status: run.status !== 'completed' ? 'running' : run.conclusion ?? 'cancelled',
    startedAt: Date.parse(run.startedAt ?? run.completedAt ?? release.createdAt),
    endedAt: run.completedAt,
  };
}

/** The newest proven result of one deployment target; a later cancelled or forgotten attempt does not undo it. */
function resolveTarget(attempts: Attempt[], now: number): Target {
  const newest = attempts.sort((left, right) => right.startedAt - left.startedAt);
  const settledAt = newest.findIndex(({ status }) => status === 'success' || status === 'failure');
  const unsettled = settledAt < 0 ? newest : newest.slice(0, settledAt);
  const settled = settledAt < 0 ? undefined : newest[settledAt];
  const label = newest[0]!.label;
  if (unsettled.some((item) => item.status === 'running' && now - item.startedAt <= rolloutStuckMs)) {
    return { label, outcome: 'running', endedAt: null };
  }
  if (settled) return { label, outcome: settled.status, endedAt: settled.endedAt };
  return { label, outcome: unsettled.some(({ status }) => status === 'running') ? 'stale' : 'cancelled', endedAt: null };
}

function targetsOf(release: ReleaseRecord, records: ReleaseViewRecords, now: number): Map<string, Target> {
  const attempts = new Map<string, Attempt[]>();
  const add = (key: string, attempt: Attempt) => attempts.set(key, [...attempts.get(key) ?? [], attempt]);
  for (const run of records.workflowRuns) {
    if (run.releaseId === release.id && deployWorkflow.test(run.workflow)) {
      add(`run:${run.workflow.toLowerCase()}`, runAttempt(run, release));
    }
  }
  for (const item of records.deployments) {
    const environment = item.environment.toLowerCase();
    if (item.releaseId !== release.id || environment === testFlightEnvironment) continue;
    add(`environment:${environment}`, {
      label: `Deployment to ${item.environment}`,
      status: item.status === 'success' || item.status === 'failure' ? item.status : 'running',
      startedAt: Date.parse(item.at),
      endedAt: item.at,
    });
  }
  return new Map([...attempts].map(([key, list]) => [key, resolveTarget(list, now)]));
}

function uploadedBuild(release: ReleaseRecord, runs: readonly WorkflowRunRecord[]) {
  for (const run of runs) {
    const build = testFlightUpload.exec(run.workflow)?.[1];
    if (build && run.releaseId === release.id && run.conclusion === 'success') {
      return { build, at: run.completedAt };
    }
  }
  return undefined;
}

function titleOf(release: ReleaseRecord, subject: string | undefined, build: string | undefined): string | null {
  const version = release.version.trim();
  const title = version && version.toLowerCase() !== release.sha.toLowerCase()
    ? (/^\d+$/u.test(version) ? `Release ${version}` : version)
    : subject || (build ? `TestFlight build ${build}` : null);
  return title && title.length > maxTitleLength ? `${title.slice(0, maxTitleLength - 1).trimEnd()}…` : title;
}

/**
 * Says what each recorded release actually did, from its deployment runs and records only. The stored status is not
 * used: every push is recorded as building and most commits never deploy, so it cannot tell shipped from forgotten.
 */
export function describeReleases(records: ReleaseViewRecords, graph: GitGraph | null, now: number): ReleaseSummary[] {
  const subjects = new Map((graph?.commits ?? []).map((commit) =>
    [commit.sha.toLowerCase(), commit.message.split('\n')[0]!.trim()]));
  const newestFirst = [...records.releases].sort((left, right) =>
    Date.parse(right.createdAt) - Date.parse(left.createdAt) || Number(right.id) - Number(left.id));
  const succeededLater = new Set<string>();
  let currentTaken = false;
  const summaries = new Map<string, ReleaseSummary>();

  // Main is linear, so a later successful deployment of the same target includes every earlier commit.
  for (const release of newestFirst) {
    const targets = targetsOf(release, records, now);
    const upload = uploadedBuild(release, records.workflowRuns);
    const all = [...targets];
    const find = (outcome: Outcome) => all.find(([, target]) => target.outcome === outcome)?.[1];
    const openFailure = all.find(([key, target]) => target.outcome === 'failure' && !succeededLater.has(key))?.[1];
    const running = find('running');
    const success = find('success');
    let state: ReleaseState;
    let detail: string;
    let deliveredAt: string | null = null;

    if (openFailure) {
      state = 'failed';
      detail = `${openFailure.label} failed`;
    } else if (running) {
      state = 'deploying';
      detail = `${running.label} has not finished`;
    } else if (success) {
      state = currentTaken ? 'released' : 'current';
      currentTaken = true;
      detail = `${success.label} succeeded`;
      deliveredAt = success.endedAt;
    } else if (all.length > 0) {
      const stale = find('stale');
      const failed = find('failure');
      const cancelled = find('cancelled');
      const own = failed ? `${failed.label} failed` : stale ? `${stale.label} never reported a result`
        : `${cancelled!.label} was cancelled`;
      if (all.every(([key]) => succeededLater.has(key))) {
        state = 'superseded';
        detail = `${own}; a later successful deployment includes this change`;
      } else {
        state = stale ? 'unconfirmed' : 'cancelled';
        detail = own;
      }
    } else if (upload) {
      state = 'released';
      detail = `Uploaded to TestFlight as build ${upload.build}`;
      deliveredAt = upload.at;
    } else {
      state = 'merged';
      detail = 'No deployment is recorded for this change';
    }

    for (const [key, target] of targets) if (target.outcome === 'success') succeededLater.add(key);
    summaries.set(release.id, {
      ...release,
      title: titleOf(release, subjects.get(release.sha.toLowerCase()), upload?.build),
      state,
      detail,
      deliveredAt,
    });
  }
  return records.releases.map((release) => summaries.get(release.id)!);
}
