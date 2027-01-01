/** How many of an issue's newest linked pull requests Factory and Chat/Voice read. */
export const linkedPullLimit = 20;

/** What choosing an approved issue's work needs of a pull request that names it. */
export interface NamingPull {
  readonly number: number;
  readonly state: 'open' | 'closed' | 'merged';
  readonly openedAt?: string | undefined;
  readonly mergedAt?: string | undefined;
  readonly baseBranch?: string | undefined;
}

export interface ApprovedSelection<T> {
  /** The latest merge into the default branch. */
  readonly delivery: T | null;
  /** Code that is not there: an open pull request, else a later merge into another branch. */
  readonly outside: T | null;
  /** A pull request could not be told from documentation, so nothing is selected. */
  readonly unknown: boolean;
}

/**
 * The one rule, for Factory and Chat/Voice, for which work an approval is judged by, before anything is said about its release.
 * A closing pull request counts as it is; one that only refers to the issue counts when it changes code. Once the issue is
 * closed, everything opened by then counts however late it merges, and what was opened later is a follow-up. While it is
 * open, an open pull request that only refers to it counts when it is newer than the delivery.
 */
export async function approvedWork<T extends NamingPull>({ pulls, closedAt, defaultBranch, closes, changesCode }: {
  readonly pulls: readonly T[];
  /** When the issue was closed; null while it is open. */
  readonly closedAt: number | null;
  readonly defaultBranch: string;
  readonly closes: (pull: T) => boolean;
  /** Null when it cannot be told. */
  readonly changesCode: (pull: T) => Promise<boolean | null>;
}): Promise<ApprovedSelection<T>> {
  const time = (value: string | undefined) => Date.parse(value ?? '') || 0;
  const relevant = closedAt === null ? pulls : pulls.filter((pull) => !(Date.parse(pull.openedAt ?? '') > closedAt));
  const merged = relevant.filter((pull) => pull.state === 'merged')
    .sort((left, right) => time(right.mergedAt) - time(left.mergedAt) || right.number - left.number);
  const onDefault = (pull: T) => (pull.baseBranch ?? defaultBranch) === defaultBranch;
  let unknown = false;
  const first = async (newestFirst: readonly T[]) => {
    for (const pull of newestFirst) {
      const code = closes(pull) || await changesCode(pull);
      if (code === null) {
        unknown = true;
        return null;
      }
      if (code) return pull;
    }
    return null;
  };
  const delivery = await first(merged.filter(onDefault));
  const outside = unknown ? null : await first([
    ...relevant.filter((pull) => pull.state === 'open' &&
      (closedAt !== null || closes(pull) || pull.number > (delivery?.number ?? 0)))
      .sort((left, right) => right.number - left.number),
    ...merged.filter((pull) => !onDefault(pull) && (!delivery || time(pull.mergedAt) > time(delivery.mergedAt))),
  ]);
  return unknown ? { delivery: null, outside: null, unknown } : { delivery, outside, unknown };
}
