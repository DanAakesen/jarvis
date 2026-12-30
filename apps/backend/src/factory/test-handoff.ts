/** How a test is described, versioned and answered between Factory Overview and the issue it belongs to. */
import { createHash } from 'node:crypto';
import {
  factoryTestDeviceKeys, factoryTestDeviceOf, type FactoryOverviewRollout, type FactoryTestDeviceCounts,
  type FactoryTestReason, type FactoryTestVerdict,
} from '@jarvis/contracts';
import type { IssueTimelineEntry } from '../github/issues.js';
import { awaitingTestLabel, testApprovedLabel, testFailedLabel } from './board.js';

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

const shortHash = (value: unknown, length: number): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, length);
const noteTagLength = 12;
const buildTagLength = 24;

/** What the owner asked to be tried, as the first part of a revision: a revision with another one is for another request. */
export function noteTag(note: TestNote): string {
  return shortHash([note.try ?? null, note.expect ?? null, note.build ?? null], noteTagLength);
}

/** The part of a revision that names the build: the note and the delivering merge. */
export const testBuildOf = (revision: string): string => revision.slice(0, buildTagLength);

/**
 * The version of one test: which request for it this is, what Dan was told to try, what was delivered for it, which round it is and
 * the pull request that carries it. A verdict applies to exactly this; other activity on the issue does not change it. Without
 * `request` it is the revision as releases before that was part of it built it.
 */
export function testRevision(test: {
  repository: string; issue: number; round: number; merge: string | null; pr: number | null; note: TestNote; request?: string;
}): string {
  const merge = test.merge?.toLowerCase() ?? null;
  return noteTag(test.note) + shortHash(merge, buildTagLength - noteTagLength) + shortHash([
    test.repository.toLowerCase(), test.issue, test.round, merge, test.pr, noteTag(test.note), ...(test.request ? [test.request] : []),
  ], 32);
}

/** The number of this repository's pull request a timeline points to, or null when it is another one. */
export function pullNumberOf(url: string, repository: string): number | null {
  const prefix = `https://github.com/${repository}/pull/`;
  const number = url.toLowerCase().startsWith(prefix.toLowerCase()) ? Number(url.slice(prefix.length)) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * The times the issue was put up for testing and, `withVerdicts`, the verdicts posted since, except the comment carrying `own`.
 * In timeline order, each named by GitHub's event, as two can share a second.
 */
export function testEvents(timeline: readonly IssueTimelineEntry[], withVerdicts: boolean, own?: string) {
  return timeline.flatMap((entry, index) => {
    if (entry.type === 'pull') return [];
    const found = entry.type === 'labeled' ? entry.label.toLowerCase() === awaitingTestLabel
      : withVerdicts && entry.type === 'commented' && entry.author.endsWith('[bot]') && entry.body.includes(verdictMarkerPrefix) &&
        (own === undefined || !entry.body.includes(own));
    return found ? [{ index, at: entry.at, name: entry.id ?? `${index}:${entry.at}` }] : [];
  });
}

const deviceLabel = /^area:\s*(iphone|ios|windows|watch|watchos|backend|other)$/iu;

/**
 * Every device a test has to be tried on: each `area:` label that names one, in a fixed order. A test with none counts on the
 * device its single area implies, so no test is left out of the filters.
 */
export function testDeviceKeysOf(labels: readonly string[], area: string | undefined): (keyof FactoryTestDeviceCounts)[] {
  const named = new Set(labels.flatMap((label) => {
    const name = deviceLabel.exec(label.trim())?.[1];
    return name ? [factoryTestDeviceOf(name.toLowerCase())] : [];
  }));
  return named.size > 0 ? factoryTestDeviceKeys.filter((key) => named.has(key)) : [factoryTestDeviceOf(area)];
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

export const verdictMarkerPrefix = '<!-- jarvis-test-verdict:';
export const verdictMarker = (requestId: string): string => `${verdictMarkerPrefix}${requestId.toLowerCase()} -->`;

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
