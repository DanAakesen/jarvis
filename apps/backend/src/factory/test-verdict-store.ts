import type { FactoryTestReason, FactoryTestVerdict } from '@jarvis/contracts';
import type { CurrentVerdict } from './overview.js';

export interface TestVerdictRecord {
  readonly requestId: string;
  readonly projectId: string;
  readonly issue: number;
  readonly revision: string;
  readonly verdict: FactoryTestVerdict;
  readonly reasons: readonly FactoryTestReason[];
  /** Private: it is never logged, sent to GitHub or kept in a shared snapshot. */
  readonly note: string | null;
  readonly build: string | null;
  readonly fingerprint: string;
  /**
   * Names the newest test request or verdict on the issue when the answer was accepted, `''` when there was none; a later one
   * replaces the test. Null on a row saved before this was kept.
   */
  readonly asked: string | null;
}

export interface StoredTestVerdict extends TestVerdictRecord {
  /** `rejected` was refused or given up on: its request is never written, and the revision is free for another. */
  readonly status: 'pending' | 'done' | 'rejected';
  readonly attempts: number;
  readonly createdAt: number;
}

export interface TestFeedback {
  readonly reasons: FactoryTestReason[];
  readonly note?: string;
}

/** A verdict is saved as pending before GitHub is written, so an interrupted one can be finished. */
export interface TestVerdictStore {
  get(requestId: string): Promise<StoredTestVerdict | null>;
  /** `conflict` when another verdict holds the same revision of the issue. */
  claim(record: TestVerdictRecord): Promise<'claimed' | 'duplicate' | 'conflict'>;
  /**
   * Records that this request was refused, without the note, unless the request already stands for something. Returns what it
   * stands for.
   */
  refuse(record: TestVerdictRecord): Promise<StoredTestVerdict>;
  /**
   * Takes a pending verdict for writing under a new owner token. `busy` while another attempt owns it or another verdict of the
   * issue; `superseded` when a newer verdict of the issue was saved.
   */
  lease(requestId: string, seconds: number): Promise<{ readonly owner: string } | 'busy' | 'superseded'>;
  /** Extends an ownership that has not run out, unless a newer verdict of the issue was saved. */
  renew(requestId: string, owner: string, seconds: number): Promise<boolean>;
  /** Gives the ownership back and counts the attempt. */
  release(requestId: string, owner: string): Promise<void>;
  /** `complete` and `reject` need an ownership that has not run out, `complete` also no newer verdict of the issue. */
  complete(requestId: string, owner: string): Promise<boolean>;
  reject(requestId: string, owner: string): Promise<boolean>;
  /** Removes an owned verdict that changed nothing outside Jarvis. A rejected one is kept. */
  discard(requestId: string, owner: string): Promise<boolean>;
  /** Gives up a pending verdict no attempt owns. */
  abandon(requestId: string): Promise<boolean>;
  /** Pending verdicts no worker holds, older than half a minute, oldest first. */
  pending(limit: number): Promise<StoredTestVerdict[]>;
  /** The latest saved verdict of each issue, without what Dan wrote. */
  current(projectId: string): Promise<ReadonlyMap<number, CurrentVerdict>>;
  /** A later test request replaced the issue's verdict. */
  supersede(projectId: string, issue: number): Promise<void>;
  /** Reasons and note of the issues whose latest verdict is a failed one that still stands. */
  feedback(projectId: string, issues: readonly number[]): Promise<ReadonlyMap<number, TestFeedback>>;
}
