import { randomUUID } from 'node:crypto';
import type { FeedbackGuard, ProactiveItemsStore } from '../store.js';
import type { ChannelOutcome, OutreachDecision, OutreachRating, OutreachRecord } from './types.js';

/** The vote a client last saw. `rate` writes only while the stored rating and note still equal it. */
export interface OutreachVoteState {
  rating: OutreachRating | null;
  note: string | null;
}

export class OutreachRatingConflictError extends Error {
  constructor() { super('outreach_rating_changed'); }
}

export interface OutreachStore {
  create(input: { decision: OutreachDecision; batchId: string; itemId: string | null }, now: Date): Promise<OutreachRecord>;
  recordDelivery(id: string, delivery: readonly ChannelOutcome[], pushedAt: Date | null): Promise<void>;
  get(id: string): Promise<OutreachRecord | undefined>;
  recent(limit: number, since: Date): Promise<OutreachRecord[]>;
  /**
   * The outreach row orders the vote. The linked finding's `feedback` (and, for a PI message, the vote on its chat
   * message) is written in the same atomic step, so a failure saves nothing and two clients voting at once end on the
   * same value in every store. The finding follows only the newest outreach linked to it: a vote on an older row stays
   * on that row. With `expected`, a vote that changed since the client read it throws
   * `OutreachRatingConflictError` instead of being overwritten.
   */
  rate(id: string, rating: OutreachRating, note: string | null, expected?: OutreachVoteState): Promise<OutreachRecord | undefined>;
  /**
   * The Proactive page rates a finding; the linked outreach and the finding are written together. The same rating keeps
   * the note and `ratedAt`; a different one drops the note, which belonged to the opposite rating. False, with nothing
   * written, when no outreach is linked: the caller then rates the finding alone. With `expected`, the vote on the
   * latest linked outreach (the one `getByItem` returns) is checked as `rate` does, and a change throws
   * `OutreachRatingConflictError`.
   */
  rateByItem(itemId: string, rating: OutreachRating, expected?: OutreachVoteState): Promise<boolean>;
  /**
   * Rates a finding the caller confirmed has no outreach, under the same lock that `rateByItem` takes on the newest linked
   * row (a range lock, so it also holds while nothing is linked). A link that exists, or that was created before the lock,
   * throws `OutreachRatingConflictError` and nothing is written; otherwise the finding's `feedback` is written in that
   * transaction, so no outreach can appear between the check and the write. With `guard`, the finding is written only while
   * it still equals what the caller read. True when the finding is visible, matches and now carries the vote, false when it
   * is hidden, gone or changed.
   */
  rateUnlinked(itemId: string, rating: OutreachRating, guard?: FeedbackGuard): Promise<boolean>;
  getByItem(itemId: string): Promise<OutreachRecord | undefined>;
  pushesSince(since: Date): Promise<number>;
}

/** Without a database the linked finding is written through `findings`, undone if that write fails. */
export function createMemoryOutreachStore(
  nowClock: () => Date = () => new Date(),
  findings?: Pick<ProactiveItemsStore, 'applyFeedback'>,
): OutreachStore {
  const rows = new Map<string, OutreachRecord & { pushedAtDate: Date | null; createdAtDate: Date }>();
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };
  const vote = (row: OutreachRecord, rating: OutreachRating, note: string | null | undefined) => {
    // The time belongs to the vote: a note added, edited or cleared on the same rating keeps it.
    row.ratedAt = row.rating === rating ? row.ratedAt ?? nowClock().toISOString() : nowClock().toISOString();
    if (note !== undefined) row.ratingNote = note;
    else if (row.rating !== rating) row.ratingNote = null;
    row.rating = rating;
  };
  const writeBoth = async (targets: (OutreachRecord & { pushedAtDate: Date | null })[], rating: OutreachRating,
    note: string | null | undefined, mirrorToFinding: (row: OutreachRecord) => boolean = () => true) => {
    const before = targets.map(({ rating: was, ratingNote, ratedAt }) => ({ was, ratingNote, ratedAt }));
    for (const row of targets) vote(row, rating, note);
    try {
      for (const row of targets) {
        if (row.itemId && mirrorToFinding(row)) await findings?.applyFeedback(row.itemId, rating === 'up' ? 'useful' : 'wrong');
      }
    } catch (error) {
      targets.forEach((row, index) => {
        row.rating = before[index]!.was;
        row.ratingNote = before[index]!.ratingNote;
        row.ratedAt = before[index]!.ratedAt ?? null;
      });
      throw error;
    }
  };
  // The newest outreach for a finding, as the SQL store's `ORDER BY created_at DESC` returns it; a tie goes to the later row.
  const latestOf = <T extends { createdAtDate: Date }>(linked: T[]): T =>
    linked.reduce((best, row) => (row.createdAtDate >= best.createdAtDate ? row : best));
  const view = (row: OutreachRecord): OutreachRecord => structuredClone({
    id: row.id, eventIds: row.eventIds, tier: row.tier, title: row.title, body: row.body, why: row.why,
    category: row.category, batchId: row.batchId, itemId: row.itemId, delivery: row.delivery,
    pushedAt: row.pushedAt, rating: row.rating, ratingNote: row.ratingNote, ratedAt: row.ratedAt ?? null, createdAt: row.createdAt,
  });
  return {
    async create({ decision, batchId, itemId }, now) {
      const id = randomUUID();
      const row = {
        ...decision, id, batchId, itemId, delivery: [], pushedAt: null, rating: null, ratingNote: null, ratedAt: null,
        createdAt: now.toISOString(), pushedAtDate: null, createdAtDate: now,
      };
      rows.set(id, row);
      return view(row);
    },
    async recordDelivery(id, delivery, pushedAt) {
      const row = rows.get(id);
      if (!row) return;
      row.delivery = [...delivery];
      row.pushedAt = pushedAt?.toISOString() ?? null;
      row.pushedAtDate = pushedAt;
    },
    async get(id) { const row = rows.get(id); return row ? view(row) : undefined; },
    async recent(limit, since) {
      return [...rows.values()].filter((row) => row.createdAtDate >= since)
        .sort((left, right) => right.createdAtDate.getTime() - left.createdAtDate.getTime())
        .slice(0, limit).map(view);
    },
    rate: (id, rating, note, expected) => serialized(async () => {
      const row = rows.get(id);
      if (!row) return undefined;
      if (expected && (row.rating !== expected.rating || row.ratingNote !== expected.note)) throw new OutreachRatingConflictError();
      await writeBoth([row], rating, note, (target) => target.itemId === null ||
        latestOf([...rows.values()].filter((candidate) => candidate.itemId === target.itemId)).id === target.id);
      return view(row);
    }),
    rateByItem: (itemId, rating, expected) => serialized(async () => {
      const linked = [...rows.values()].filter((candidate) => candidate.itemId === itemId);
      if (linked.length === 0) return false;
      const latest = latestOf(linked);
      if (expected && (latest.rating !== expected.rating || latest.ratingNote !== expected.note)) throw new OutreachRatingConflictError();
      await writeBoth(linked, rating, undefined);
      return true;
    }),
    rateUnlinked: (itemId, rating, guard) => serialized(async () => {
      if ([...rows.values()].some((candidate) => candidate.itemId === itemId)) throw new OutreachRatingConflictError();
      return Boolean(await findings?.applyFeedback(itemId, rating === 'up' ? 'useful' : 'wrong', undefined, guard));
    }),
    async getByItem(itemId) {
      const linked = [...rows.values()].filter((candidate) => candidate.itemId === itemId);
      return linked.length ? view(latestOf(linked)) : undefined;
    },
    async pushesSince(since) {
      return [...rows.values()].filter((row) => row.pushedAtDate !== null && row.pushedAtDate >= since).length;
    },
  };
}
