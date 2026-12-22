import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import type { WorkPullRequest } from './board.js';

export const settledActionsTtlMs = 10 * 60_000;
const runningActionsTtlMs = 60_000;

type Run = GitHubActionsDeploymentRun | null;
type RecordedRun = { readonly run: Run; readonly recordedAt: number; readonly expiresAt: number };

const undelivered = (run: Run): run is GitHubActionsDeploymentRun =>
  run !== null && (run.status !== 'completed' || run.conclusion === 'failure');

/**
 * What GitHub last confirmed about delivery, shared by the Factory overview and Chat/Voice work status so both give the same answer
 * when GitHub cannot be read: a merged pull request stays merged, and a running or failed Deploy run stands until GitHub answers again.
 * Held in memory, so a restart forgets it.
 */
export class DeliveryEvidence {
  private readonly pulls = new Map<string, Map<number, WorkPullRequest>>();
  private readonly runs = new Map<string, Map<string, RecordedRun>>();

  recordPull(repository: string, pull: WorkPullRequest): void {
    if (pull.state !== 'merged') return;
    const known = this.pulls.get(repository) ?? new Map<number, WorkPullRequest>();
    this.pulls.set(repository, known.set(pull.number, pull));
  }

  mergedPull(repository: string, number: number): WorkPullRequest | undefined {
    return this.pulls.get(repository)?.get(number);
  }

  mergedPulls(repository: string): WorkPullRequest[] {
    return [...this.pulls.get(repository)?.values() ?? []];
  }

  recordRun(repository: string, sha: string, run: Run, now: number): void {
    const known = this.runs.get(repository) ?? new Map<string, RecordedRun>();
    const ttl = run && run.status !== 'completed' ? runningActionsTtlMs : settledActionsTtlMs;
    this.runs.set(repository, known.set(sha.toLowerCase(), { run, recordedAt: now, expiresAt: now + ttl }));
  }

  /** The running or failed run last seen for a commit, however old. */
  unfinishedRun(repository: string, sha: string): GitHubActionsDeploymentRun | undefined {
    const run = this.runs.get(repository)?.get(sha.toLowerCase())?.run ?? null;
    return undelivered(run) ? run : undefined;
  }

  /** Answers still fresh at `now`; `lastKnown` adds older running and failed runs, `since` adds every answer recorded from then on. */
  actions(repository: string, now: number, lastKnown = false, since = Infinity): Map<string, Run> {
    const actions = new Map<string, Run>();
    // Expired answers are kept: a newer one must still replace what an older snapshot holds.
    for (const [sha, cached] of this.runs.get(repository) ?? []) {
      if (cached.expiresAt > now || cached.recordedAt >= since || (lastKnown && undelivered(cached.run))) actions.set(sha, cached.run);
    }
    return actions;
  }
}
