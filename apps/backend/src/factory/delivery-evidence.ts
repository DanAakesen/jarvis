import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import type { WorkPullRequest } from './board.js';

export const settledActionsTtlMs = 10 * 60_000;
const runningActionsTtlMs = 60_000;

type Run = GitHubActionsDeploymentRun | null;

const undelivered = (run: Run): run is GitHubActionsDeploymentRun =>
  run !== null && (run.status !== 'completed' || run.conclusion === 'failure');

/**
 * What GitHub last confirmed about delivery, shared by the Factory overview and Chat/Voice work status so both give the same answer
 * when GitHub cannot be read: a merged pull request stays merged, and a running or failed Deploy run stands until GitHub answers again.
 * Held in memory, so a restart forgets it.
 */
export class DeliveryEvidence {
  private readonly pulls = new Map<string, Map<number, WorkPullRequest>>();
  private readonly runs = new Map<string, Map<string, { readonly run: Run; readonly expiresAt: number }>>();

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
    const known = this.runs.get(repository) ?? new Map<string, { readonly run: Run; readonly expiresAt: number }>();
    const ttl = run && run.status !== 'completed' ? runningActionsTtlMs : settledActionsTtlMs;
    this.runs.set(repository, known.set(sha.toLowerCase(), { run, expiresAt: now + ttl }));
  }

  /** The running or failed run last seen for a commit, however old. */
  unfinishedRun(repository: string, sha: string): GitHubActionsDeploymentRun | undefined {
    const run = this.runs.get(repository)?.get(sha.toLowerCase())?.run ?? null;
    return undelivered(run) ? run : undefined;
  }

  /** Answers still fresh at `now`; `lastKnown` adds running and failed runs that are older. */
  actions(repository: string, now: number, lastKnown = false): Map<string, Run> {
    const actions = new Map<string, Run>();
    const known = this.runs.get(repository);
    for (const [sha, cached] of known ?? []) {
      if (cached.expiresAt > now || (lastKnown && undelivered(cached.run))) actions.set(sha, cached.run);
      else if (!undelivered(cached.run)) known!.delete(sha);
    }
    return actions;
  }
}
