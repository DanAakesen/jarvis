import type { DeliveryReceipt } from './delivery-receipt.js';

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
  /** Further server changes a release receipt names, each of which must be live too. */
  readonly server: readonly T[];
  /** A pull request could not be read or told from documentation, so nothing is selected. */
  readonly unknown: boolean;
}

/**
 * The one rule, for Factory and Chat/Voice, for which work an approval is judged by, before anything is said about its release.
 * A closing pull request counts as it is; one that only refers to the issue counts when it changes code. Once the issue is
 * closed, everything opened by then counts however late it merges, and what was opened later is a follow-up. While it is
 * open, an open pull request that only refers to it counts when it is newer than the delivery.
 *
 * The owner's release receipt (`delivery-receipt.ts`) counts once everything it names as delivered has merged into the default
 * branch and changes code: those merges count however they name the issue, and the pull requests it sets aside no longer hold
 * it. A pull request that closes the issue is never set aside.
 */
export async function approvedWork<T extends NamingPull>({
  pulls, closedAt, defaultBranch, closes, changesCode, receipt, named = [],
}: {
  readonly pulls: readonly T[];
  /** When the issue was closed; null while it is open. */
  readonly closedAt: number | null;
  readonly defaultBranch: string;
  readonly closes: (pull: T) => boolean;
  /** Null when it cannot be told. */
  readonly changesCode: (pull: T) => Promise<boolean | null>;
  readonly receipt?: DeliveryReceipt | null | undefined;
  /** The pull requests the receipt names as delivered, however they name the issue. */
  readonly named?: readonly T[];
}): Promise<ApprovedSelection<T>> {
  const time = (value: string | undefined) => Date.parse(value ?? '') || 0;
  const onDefault = (pull: T) => (pull.baseBranch ?? defaultBranch) === defaultBranch;
  let unknown = false;
  const isCode = async (pull: T) => {
    const code = closes(pull) || await changesCode(pull);
    if (code === null) unknown = true;
    return code;
  };
  let held = receipt ?? null;
  const released: T[] = [];
  for (const number of receipt?.delivered ?? []) {
    const pull = pulls.find((item) => item.number === number) ?? named.find((item) => item.number === number);
    if (!pull) unknown = true;
    else if (pull.state !== 'merged' || !onDefault(pull) || await isCode(pull) === false) held = null;
    else released.push(pull);
  }
  const relevant = [
    ...(held ? released : []),
    ...pulls.filter((pull) => !(held && (held.delivered.has(pull.number) || (held.setAside.has(pull.number) && !closes(pull)))) &&
      (closedAt === null || !(Date.parse(pull.openedAt ?? '') > closedAt))),
  ];
  const merged = relevant.filter((pull) => pull.state === 'merged')
    .sort((left, right) => time(right.mergedAt) - time(left.mergedAt) || right.number - left.number);
  const first = async (newestFirst: readonly T[]) => {
    for (const pull of newestFirst) {
      const code = await isCode(pull);
      if (code === null) return null;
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
  if (unknown) return { delivery: null, outside: null, server: [], unknown };
  const server = held ? merged.filter((pull) => pull !== delivery && held.server.has(pull.number)) : [];
  return { delivery, outside, server, unknown };
}
