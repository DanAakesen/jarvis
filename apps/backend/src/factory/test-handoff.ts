/** How a test is described, versioned and answered between Factory Overview and the issue it belongs to. */
import { createHash } from 'node:crypto';
import type { FactoryOverviewRollout, FactoryTestDeviceCounts, FactoryTestReason, FactoryTestVerdict } from '@jarvis/contracts';
import { testApprovedLabel, testFailedLabel } from './board.js';

export const testVerdictLabels: Record<FactoryTestVerdict, { name: string; color: string; description: string }> = {
  failed: { name: testFailedLabel, color: 'd73a4a', description: "Dan's test failed" },
  approved: { name: testApprovedLabel, color: '0e8a16', description: 'Dan approved the tested change' },
};
export const failedTestHeadline = 'Failed your test';

const reasonNames: Record<FactoryTestReason, string> = {
  not_there: 'Not there', doesnt_work: "Doesn't work", looks_wrong: 'Looks wrong', crashes: 'Crashes', too_slow: 'Too slow',
};

export interface TestNote {
  readonly try?: string;
  readonly expect?: string;
  readonly build?: string;
}

const noteLine = /^\s*(?:[-*]\s+)?(?:\*\*|__)?(try|expect|build)(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*?)\s*$/iu;

function noteFields(body: string): TestNote {
  const fields: { try?: string; expect?: string; build?: string } = {};
  for (const line of body.split(/\r?\n/u)) {
    const match = noteLine.exec(line);
    if (!match?.[2]) continue;
    const name = match[1]!.toLowerCase() as keyof TestNote;
    fields[name] ??= match[2].slice(0, name === 'build' ? 60 : 500);
  }
  return fields;
}

/**
 * The owner's latest `Try:` / `Expect:` comment. A later `Build:` line of his replaces that note's build, so a new preview does not
 * need the whole note again. Comments from anyone else, Jarvis's own included, are never read as a test note.
 */
export function parseTestNote(comments: readonly { author: string; body: string }[], owner: string): TestNote {
  let laterBuild: string | undefined;
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index]!;
    if (comment.author.toLowerCase() !== owner.toLowerCase()) continue;
    const fields = noteFields(comment.body);
    if (fields.try || fields.expect) return { ...fields, ...(laterBuild ? { build: laterBuild } : {}) };
    laterBuild ??= fields.build;
  }
  return laterBuild ? { build: laterBuild } : {};
}

/**
 * The version of one test: which round it is, what was delivered or proposed for it and what Dan was told to try. A verdict
 * applies to exactly this; other activity on the issue does not change it.
 */
export function testRevision(test: {
  repository: string; issue: number; round: number; merge: string | null; pr: number | null; note: TestNote;
}): string {
  return createHash('sha256').update(JSON.stringify([
    1, test.repository.toLowerCase(), test.issue, test.round, test.merge?.toLowerCase() ?? null, test.pr,
    test.note.try ?? null, test.note.expect ?? null, test.note.build ?? null,
  ])).digest('base64url').slice(0, 32);
}

export function deviceOf(area: string | undefined): keyof FactoryTestDeviceCounts {
  if (area === 'iphone' || area === 'ios') return 'iphone';
  if (area === 'watch' || area === 'watchos') return 'watch';
  return area === 'windows' || area === 'backend' ? area : 'other';
}

/** What an approved, still open issue is waiting for. Nothing reads as done before it is closed. */
export function approvedHeadline(mergePending: boolean, rollout: FactoryOverviewRollout | null): string {
  if (mergePending) return 'Approved, waiting to merge';
  switch (rollout?.status) {
    case 'verified': return 'Approved — live, issue still open';
    // Nothing to deploy is not proof that a new app build reached a device.
    case 'not_required': return 'Approved — merged, issue still open';
    case 'pending': return 'Approved — deploying to production';
    case 'failed': return 'Approved — the deployment failed';
    default: return 'Approved — delivery not confirmed';
  }
}

export const verdictMarker = (requestId: string): string => `<!-- jarvis-test-verdict:${requestId.toLowerCase()} -->`;

/** The public record of a verdict. The private note itself never leaves Jarvis. */
export function verdictComment(verdict: {
  verdict: FactoryTestVerdict; reasons: readonly FactoryTestReason[]; build: string | null; hasNote: boolean;
}): string {
  return [
    verdict.verdict === 'failed'
      ? "**Dan's test failed.**"
      : '**Dan approved this test.** The issue stays open until delivery is confirmed.',
    [
      ...(verdict.reasons.length ? [`Reasons: ${verdict.reasons.map((reason) => reasonNames[reason]).join(', ')}`] : []),
      ...(verdict.build ? [`Build: ${verdict.build}`] : []),
    ].join('\n'),
    verdict.hasNote ? 'A private note is saved in Jarvis.' : '',
  ].filter(Boolean).join('\n\n');
}

/** Documentation alone never counts as where an issue's work is. */
export function documentationOnly(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every((path) => path.startsWith('docs/') || /\.md$/iu.test(path));
}
