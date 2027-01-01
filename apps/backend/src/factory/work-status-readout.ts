import { readoutText, type ReadoutLanguage } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';
import { taskStateWords } from './task-readout.js';

type Words = Readonly<Record<string, Readonly<Record<ReadoutLanguage, string>>>>;

const shownPullRequests = 3;
const verdicts: Words = {
  delivered: { en: 'delivered', da: 'leveret' },
  completed: { en: 'done', da: 'færdig' },
  in_progress: { en: 'in progress', da: 'i gang' },
  waiting: { en: 'waiting', da: 'venter' },
  unconfirmed: { en: 'not confirmed', da: 'ikke bekræftet' },
  needs_attention: { en: 'needs your decision', da: 'kræver din beslutning' },
  ready_for_test: { en: 'ready for your test', da: 'klar til din test' },
  not_started: { en: 'no sign that work has started', da: 'ingen tegn på, at arbejdet er startet' },
};
const issueStates: Words = {
  open: { en: 'open', da: 'åben' },
  closed: { en: 'closed', da: 'lukket' },
};
const pullStates: Words = {
  open: { en: 'open', da: 'åben' },
  draft: { en: 'a draft', da: 'et udkast' },
  merged: { en: 'merged', da: 'merget' },
  closed: { en: 'closed without merging', da: 'lukket uden at være merget' },
};
const pullChecks: Words = {
  pending: { en: 'checks pending', da: 'checks venter' },
  passed: { en: 'checks passed', da: 'checks bestået' },
  failed: { en: 'checks failed', da: 'checks fejlede' },
};
const checkDetails: Words = {
  cancelled: { en: 'cancelled', da: 'annulleret' },
  stale: { en: 'stale', da: 'forældet' },
  skipped: { en: 'skipped', da: 'sprunget over' },
  neutral: { en: 'neutral', da: 'med neutralt resultat' },
};
const deploymentStates: Words = {
  verified: { en: 'verified', da: 'bekræftet' },
  not_required: { en: 'not needed', da: 'ikke nødvendig' },
  failed: { en: 'failed', da: 'fejlede' },
  pending: { en: 'pending', da: 'afventer' },
  unknown: { en: 'not confirmed', da: 'ikke bekræftet' },
};
const otherState: Readonly<Record<ReadoutLanguage, string>> = { en: 'in another state', da: 'i en anden tilstand' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const known = (words: Words, key: unknown): key is string => typeof key === 'string' && Object.hasOwn(words, key);
const number = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Why the work waits, rebuilt from the tool's own warnings: only their issue and pull request numbers are read, never their text. */
function waitReasons(warnings: unknown, language: ReadoutLanguage): string[] {
  if (!Array.isArray(warnings)) return [];
  const words = wording[language];
  return warnings.flatMap((warning) => {
    if (typeof warning !== 'string') return [];
    const links = /^Blocked by (#\d+(?:, #\d+)*)\.$/u.exec(warning)?.[1];
    if (links) return [words.blockedBy(links)];
    if (warning === 'Blocked: the issue carries the blocked label.') return [words.blockedLabel];
    if (warning === 'Deferred: the issue carries the deferred label.') return [words.deferredLabel];
    if (warning === "Dan's test of this change failed.") return [words.testFailed];
    if (warning === 'Dan approved this test.') return [words.testApproved];
    if (warning === 'Delivery of the app is not confirmed.') return [words.appUnconfirmed];
    if (warning === 'The app release is not independently confirmed.') return [words.appUnproven];
    if (warning === 'The release is not independently confirmed.') return [words.unproven];
    if (warning === 'The issue was closed without being completed.') return [words.dropped];
    const unmerged = /^PR #(\d+) is not merged into .+; it is not delivered\.$/u.exec(warning)?.[1];
    if (unmerged) return [words.unmerged(Number(unmerged))];
    if (warning === 'Claimed, but no agent is executing it.') return [words.claimedIdle];
    const elsewhere = /^PR #(\d+) merged into .+; it is not delivered\.$/u.exec(warning)?.[1];
    return elsewhere ? [words.otherBranch(Number(elsewhere))] : [];
  });
}

/** "2 running, 1 done": how many of the values are in each known state, in the order the words are declared. */
function tally(values: readonly unknown[], words: Words, language: ReadoutLanguage): string {
  const counts = new Map<string, number>();
  for (const value of values) {
    const key = known(words, value) ? value : '';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const named = Object.keys(words).filter(key => counts.has(key)).map(key => `${counts.get(key)} ${words[key]![language]}`);
  const rest = counts.get('');
  return [...named, ...(rest ? [`${rest} ${otherState[language]}`] : [])].join(', ');
}

/** A task still marked running with no agent executing it is counted as that, never as running. */
function taskTally(tasks: readonly unknown[], warnings: unknown, language: ReadoutLanguage): string {
  const idle = new Set((Array.isArray(warnings) ? warnings : []).flatMap((warning) =>
    typeof warning === 'string' ? /^No agent is executing Factory task (\d+)\.$/u.exec(warning)?.[1] ?? [] : []));
  return tally(tasks.map((task) => !isRecord(task) ? undefined
    : task.state === 'Running' && typeof task.id === 'string' && idle.has(task.id) ? 'Idle' : task.state),
  { ...taskStateWords, Idle: { en: 'not executing', da: 'kører ikke' } }, language);
}

/** Keep the board verdict (including branch rules and commit status), qualifying it with exact job outcomes. */
function checkStatus(pull: Record<string, unknown>, lang: ReadoutLanguage) {
  if (pull.state !== 'open' || !known(pullChecks, pull.checks)) return undefined;
  const status = pullChecks[pull.checks]![lang];
  if (!Array.isArray(pull.checkRuns)) return status;
  const details = pull.checkRuns.flatMap(run => isRecord(run) && known(checkDetails, run.conclusion) ? [run.conclusion] : []);
  return details.length ? `${status} (${tally(details, checkDetails, lang)})` : status;
}

/** Open work that is failing comes first, so it is never the pull request that falls outside the first few. */
function pullRank(pull: Record<string, unknown>): number {
  if (pull.state === 'merged') return 3;
  if (pull.state === 'closed') return 2;
  return pull.checks === 'failed' ? 0 : 1;
}

const wording = {
  en: {
    status: (project: string, verdict: string) => `Status for ${project || 'that project'}: ${verdict}.`,
    partialRead: (project: string) => `Here is what I could read for ${project || 'that project'}.`,
    nothing: (project: string) => `I couldn't read the status of that work${project ? ` in ${project}` : ''}, so I can't say where it stands.`,
    issue: (issue: number, state: string | undefined) => state ? `Issue #${issue} is ${state}.` : `Issue #${issue}.`,
    deliveredIssueOpen: (issue: number) => `Issue #${issue} is still open.`,
    tasks: (count: number, tallied: string) => `${count} Factory ${count === 1 ? 'task' : 'tasks'}: ${tallied}.`,
    noTask: 'I found no Factory task for it.',
    pull: (pull: number, state: string, checks: string | undefined) => `Pull request #${pull}: ${state}${checks ? `, ${checks}` : ''}.`,
    morePulls: (rest: number) => `${rest} more pull ${rest === 1 ? 'request is' : 'requests are'} not listed.`,
    deployments: (count: number, tallied: string) => `${count === 1 ? 'Deployment of the merged change' : 'Deployments of the merged changes'}: ${tallied}.`,
    blockedBy: (issues: string) => `It is blocked by ${issues}.`,
    blockedLabel: 'It is labelled blocked.',
    deferredLabel: 'It is deferred.',
    testFailed: 'Your test of it failed.',
    testApproved: 'You approved the test.',
    appUnconfirmed: 'Delivery of the app is not confirmed.',
    appUnproven: 'The app release is not independently confirmed.',
    unproven: 'The release is not independently confirmed.',
    dropped: 'It was closed without being completed.',
    unmerged: (pull: number) => `Pull request #${pull} is not merged, so it is not delivered.`,
    claimedIdle: 'It is claimed, but no agent is working on it.',
    otherBranch: (pull: number) => `Pull request #${pull} merged into another branch, so it is not delivered.`,
    incomplete: 'Some of it could not be read, so this may be incomplete.',
  },
  da: {
    status: (project: string, verdict: string) => `Status for ${project || 'det projekt'}: ${verdict}.`,
    partialRead: (project: string) => `Det her kunne jeg læse for ${project || 'det projekt'}.`,
    nothing: (project: string) => `Jeg kunne ikke læse status for det arbejde${project ? ` i ${project}` : ''}, så jeg kan ikke sige, hvor langt det er.`,
    issue: (issue: number, state: string | undefined) => state ? `Issue #${issue} er ${state}.` : `Issue #${issue}.`,
    deliveredIssueOpen: (issue: number) => `Issue #${issue} er stadig åben.`,
    tasks: (count: number, tallied: string) => `${count} Factory-${count === 1 ? 'opgave' : 'opgaver'}: ${tallied}.`,
    noTask: 'Jeg fandt ingen Factory-opgave til det.',
    pull: (pull: number, state: string, checks: string | undefined) => `Pull request #${pull}: ${state}${checks ? `, ${checks}` : ''}.`,
    morePulls: (rest: number) => `${rest} ${rest === 1 ? 'pull request' : 'pull requests'} mere er ikke nævnt.`,
    deployments: (count: number, tallied: string) => `Udrulning af ${count === 1 ? 'den mergede ændring' : 'de mergede ændringer'}: ${tallied}.`,
    blockedBy: (issues: string) => `Arbejdet er blokeret af ${issues}.`,
    blockedLabel: 'Sagen har mærkatet blocked.',
    deferredLabel: 'Sagen er udskudt.',
    testFailed: 'Din test af den fejlede.',
    testApproved: 'Du har godkendt testen.',
    appUnconfirmed: 'Levering af appen er ikke bekræftet.',
    appUnproven: 'Udgivelsen af appen er ikke bekræftet særskilt.',
    unproven: 'Udgivelsen er ikke bekræftet særskilt.',
    dropped: 'Sagen blev lukket uden at være fuldført.',
    unmerged: (pull: number) => `Pull request #${pull} er ikke merget, så den er ikke leveret.`,
    claimedIdle: 'Sagen er taget, men ingen agent arbejder på den.',
    otherBranch: (pull: number) => `Pull request #${pull} er merget til en anden branch, så den er ikke leveret.`,
    incomplete: 'Noget kunne ikke læses, så det kan være ufuldstændigt.',
  },
};

/**
 * What Dan is told from a finished `get_work_status` read when the model wrote no answer: the verdict and the typed evidence under it (the
 * issue's number and state, how many Factory tasks are in each state, each pull request's state and checks, the merged change's
 * deployment: verified live, not needed, pending, failed or not confirmed) and why it waits (blocked-by numbers, the blocked label, a merge
 * into another branch), never a title, a label, an activity text, a warning's text, a link or a commit id, which are untrusted or raw. The tool's verdict is
 * never stronger than what was read: when `partial` is set, or `delivered` is not backed by a merged pull request and a verified (or not
 * needed) deployment, the status is told as incomplete, with no verdict, and a status that read nothing never says "none" or "not started". A failure is
 * told by the typed evidence ("checks failed", "Deployment of the merged change: 1 failed") and never as a request: only `needs_attention`, which the
 * tool gives for an explicit `needs-decision` label on an open issue (even when its change is delivered), says it needs Dan's decision, and only
 * `ready_for_test` asks for his test (the `awaiting-test` label, with no task tally), and is not given while the delivery is known to be
 * deploying or failed or the issue is deferred or blocked. A verified delivery with its issue still open and neither
 * label is told as delivered.
 */
export const workStatusReadout: NonNullable<JarvisTool['readout']> = (result, _input, language) => {
  const lang: ReadoutLanguage = language === 'da' ? 'da' : 'en';
  if (!isRecord(result) || !known(verdicts, result.verdict) || typeof result.partial !== 'boolean') return undefined;
  const { tasks = [], pullRequests = [], deployments = [], issue = null, project = null } = result;
  if (!Array.isArray(tasks) || !Array.isArray(pullRequests) || !Array.isArray(deployments)) return undefined;
  if ((issue !== null && !(isRecord(issue) && number(issue.number))) || (project !== null && !isRecord(project))) return undefined;
  const pulls = pullRequests.filter(isRecord);
  if (pulls.length !== pullRequests.length || !pulls.every(pull => number(pull.number) && known(pullStates, pull.state))) return undefined;

  const words = wording[lang];
  const name = readoutText(isRecord(project) ? project.name : undefined);
  const issueState = isRecord(issue) && known(issueStates, issue.state) ? issue.state : undefined;
  const deliveryBacked = pulls.some(pull => pull.state === 'merged')
    && deployments.some(deployment => isRecord(deployment) && (deployment.status === 'verified' || deployment.status === 'not_required'));
  const incomplete = result.partial || (result.verdict === 'delivered' && !deliveryBacked);
  if (incomplete && !issue && tasks.length === 0 && pulls.length === 0 && deployments.length === 0) return words.nothing(name);
  if (!incomplete && !issue && tasks.length === 0 && pulls.length === 0) return undefined;

  const shown = [...pulls].sort((left, right) => pullRank(left) - pullRank(right)).slice(0, shownPullRequests);
  const issueNumber = isRecord(issue) ? issue.number as number : undefined;
  const sentences = [
    incomplete ? words.partialRead(name) : words.status(name, verdicts[result.verdict]![lang]),
    issueNumber === undefined ? undefined : result.verdict === 'delivered' && !incomplete && issueState === 'open'
      ? words.deliveredIssueOpen(issueNumber)
      : words.issue(issueNumber, issueState ? issueStates[issueState]![lang] : undefined),
    ...waitReasons(result.warnings, lang),
    // Work that waits for Dan's test has no agent to report; a task record left `Running` must not read as one.
    result.verdict === 'ready_for_test' ? undefined : tasks.length > 0
      ? words.tasks(tasks.length, taskTally(tasks, result.warnings, lang))
      : incomplete ? undefined : words.noTask,
    ...shown.map(pull => words.pull(
      pull.number as number,
      pull.state === 'open' && pull.draft === true ? pullStates.draft![lang] : pullStates[pull.state as string]![lang],
      checkStatus(pull, lang),
    )),
    pulls.length > shown.length ? words.morePulls(pulls.length - shown.length) : undefined,
    deployments.length > 0
      ? words.deployments(deployments.length, tally(deployments.map(deployment => isRecord(deployment) ? deployment.status : undefined), deploymentStates, lang))
      : undefined,
    incomplete ? words.incomplete : undefined,
  ];
  return sentences.filter((sentence): sentence is string => sentence !== undefined).join(' ');
};
