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
}

export interface StoredTestVerdict extends TestVerdictRecord {
  /** `rejected` was given up on and no longer blocks the revision. */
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
  /** Takes a pending verdict for writing; false while another worker holds it. */
  lease(requestId: string, seconds: number): Promise<boolean>;
  release(requestId: string): Promise<void>;
  complete(requestId: string): Promise<void>;
  /** Removes a verdict that changed nothing outside Jarvis. */
  discard(requestId: string): Promise<void>;
  reject(requestId: string): Promise<void>;
  /** Pending verdicts no worker holds, older than half a minute, oldest first. */
  pending(limit: number): Promise<StoredTestVerdict[]>;
  /** The latest saved verdict of each issue, without what Dan wrote. */
  current(projectId: string): Promise<ReadonlyMap<number, CurrentVerdict>>;
  /** A later test request replaced the issue's verdict. */
  supersede(projectId: string, issue: number): Promise<void>;
  /** Reasons and note of the issues whose latest verdict is a failed one that still stands. */
  feedback(projectId: string, issues: readonly number[]): Promise<ReadonlyMap<number, TestFeedback>>;
}
