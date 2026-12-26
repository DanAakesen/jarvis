import { listReadout, readoutText, spokenInstantDay, type ReadoutLanguage } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';
import { taskStateWords } from './task-readout.js';

type Words = Readonly<Record<string, Readonly<Record<ReadoutLanguage, string>>>>;

const entryTypes: Words = {
  file: { en: 'file', da: 'fil' },
  directory: { en: 'folder', da: 'mappe' },
  symlink: { en: 'link', da: 'link' },
  submodule: { en: 'submodule', da: 'undermodul' },
};
const issueStates: Words = {
  open: { en: 'open', da: 'åben' },
  closed: { en: 'closed', da: 'lukket' },
};
const fileStatuses: Words = {
  added: { en: 'added', da: 'tilføjet' },
  modified: { en: 'changed', da: 'ændret' },
  removed: { en: 'deleted', da: 'slettet' },
  renamed: { en: 'renamed', da: 'omdøbt' },
  copied: { en: 'copied', da: 'kopieret' },
  changed: { en: 'changed', da: 'ændret' },
};
const checkOutcomes: Words = {
  success: { en: 'passed', da: 'bestået' },
  failure: { en: 'failed', da: 'fejlede' },
  neutral: { en: 'neutral', da: 'neutral' },
  cancelled: { en: 'cancelled', da: 'annulleret' },
  skipped: { en: 'skipped', da: 'sprunget over' },
  timed_out: { en: 'timed out', da: 'fik timeout' },
  action_required: { en: 'needs action', da: 'kræver handling' },
  startup_failure: { en: 'failed to start', da: 'kunne ikke starte' },
  stale: { en: 'stale', da: 'forældet' },
};
const checkProgress: Words = {
  queued: { en: 'queued', da: 'i kø' },
  in_progress: { en: 'running', da: 'kører' },
  waiting: { en: 'waiting', da: 'venter' },
  pending: { en: 'waiting', da: 'venter' },
};
const passing = new Set(['success', 'neutral', 'skipped']);

const word = (words: Words, key: unknown, language: ReadoutLanguage) =>
  typeof key === 'string' ? Object.hasOwn(words, key) ? words[key]![language] : undefined : undefined;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Names and types of the entries in a repository folder. The size and link stay out. */
export const repoListReadout = listReadout({
  items: 'entries',
  noun: { en: { one: 'entry in that folder', many: 'entries in that folder' }, da: { one: 'post i den mappe', many: 'poster i den mappe' } },
  describe: (item, language) => [item.name, word(entryTypes, item.type, language)],
  // The tool lists at most 200 entries and does not say when it stopped there.
  bound: 200,
});

/** The files a search matched, never the matching line. An empty search never proves the code is absent. */
export const repoSearchReadout = listReadout({
  items: 'results',
  noun: { en: { one: 'file with a match', many: 'files with a match' }, da: { one: 'fil med et match', many: 'filer med et match' } },
  describe: item => [item.path],
  more: [],
  incomplete: result => result.incompleteResults === true || (Array.isArray(result.results) && result.results.length === 0),
});

export const repoIssuesReadout = listReadout({
  items: 'results',
  noun: { en: { one: 'issue or pull request', many: 'issues and pull requests' }, da: { one: 'issue eller pull request', many: 'issues og pull requests' } },
  describe: (item, language) => [typeof item.number === 'number' ? `#${item.number}` : undefined, item.title, word(issueStates, item.state, language)],
  // The tool asks for 30 and does not say when more exist.
  bound: 30,
});

/** The changed files and what happened to each, never a patch. A clipped patch or a cut file list is told as incomplete. */
export const prDiffReadout = listReadout({
  items: 'files',
  noun: { en: { one: 'changed file', many: 'changed files' }, da: { one: 'ændret fil', many: 'ændrede filer' } },
  describe: (item, language) => [item.path, word(fileStatuses, item.status, language)],
  more: [],
  incomplete: result => result.truncated === true,
});

/** Where each review thread is and whether it is resolved, never a comment. */
export const prReviewsReadout = listReadout({
  items: 'threads',
  noun: { en: { one: 'review thread', many: 'review threads' }, da: { one: 'review-tråd', many: 'review-tråde' } },
  describe: (item, language) => [
    typeof item.path === 'string' ? item.path : language === 'da' ? 'uden fil' : 'no file',
    item.resolved === true ? (language === 'da' ? 'løst' : 'resolved') : language === 'da' ? 'åben' : 'open',
  ],
});

const checksList = listReadout({
  items: 'checks',
  noun: { en: { one: 'check', many: 'checks' }, da: { one: 'check', many: 'checks' } },
  describe: (item, language) => [
    item.name,
    word(checkOutcomes, item.conclusion, language) ?? word(checkProgress, item.status, language),
  ],
});

/** A check that did not pass is named first, so a failure is never the one that falls outside the first few. */
export const checksListReadout: NonNullable<JarvisTool['readout']> = (result, input, language) => {
  if (!isRecord(result) || !Array.isArray(result.checks)) return undefined;
  const rank = (check: unknown) => isRecord(check) && typeof check.conclusion === 'string' && passing.has(check.conclusion) ? 1 : 0;
  const checks = result.checks.map((check, index) => ({ check, index }))
    .sort((left, right) => rank(left.check) - rank(right.check) || left.index - right.index)
    .map(({ check }) => check);
  return checksList({ ...result, checks }, input, language);
};

const taskChecks: Words = {
  pending: { en: 'Its checks are still running.', da: 'Dens checks kører stadig.' },
  passed: { en: 'Its checks passed.', da: 'Dens checks er bestået.' },
  failed: { en: 'Its checks failed.', da: 'Dens checks fejlede.' },
};

/** One task by title, state and check outcome. The activity and event summaries are worker free text and are never read out. */
export const factoryTaskReadout: NonNullable<JarvisTool['readout']> = (result, _input, language = 'en') => {
  if (!isRecord(result)) return undefined;
  const title = readoutText(result.title);
  const state = word(taskStateWords, result.state, language);
  if (!title || !state) return undefined;
  const lead = language === 'da' ? `Factory-opgaven “${title}”: ${state}.` : `Factory task “${title}”: ${state}.`;
  const checks = word(taskChecks, result.checks, language);
  return checks ? `${lead} ${checks}` : lead;
};

const runOutcomes: Words = {
  success: { en: 'succeeded', da: 'lykkedes' },
  skipped: { en: 'was skipped', da: 'blev sprunget over' },
  failure: { en: 'failed', da: 'fejlede' },
  timed_out: { en: 'failed', da: 'fejlede' },
  startup_failure: { en: 'failed', da: 'fejlede' },
  cancelled: { en: 'was cancelled', da: 'blev annulleret' },
};

export const deploymentReadout: NonNullable<JarvisTool['readout']> = (result, _input, language = 'en') => {
  if (!isRecord(result) || !isRecord(result.project)) return undefined;
  const name = readoutText(result.project.name);
  const run = result.deployment;
  if (!name) return undefined;
  const da = language === 'da';
  if (run === null) return da ? `Jeg fandt ingen deploy-kørsel for ${name}.` : `I found no deploy run for ${name}.`;
  if (!isRecord(run) || typeof run.status !== 'string') return undefined;
  const workflow = da ? `Den seneste Deploy-kørsel for ${name}` : `The latest Deploy workflow for ${name}`;
  if (run.status !== 'completed') return da ? `${workflow} er ikke færdig endnu.` : `${workflow} has not finished yet.`;
  const day = spokenInstantDay(run.updatedAt, language);
  const outcome = word(runOutcomes, run.conclusion, language);
  if (!outcome) return da ? `${workflow} er afsluttet med ukendt resultat.` : `${workflow} finished with an unknown result.`;
  const when = day ? (da ? ` ${day}` : ` on ${day}`) : '';
  const scope = run.conclusion !== 'success' ? '' : da
    ? ' Det bekræfter ikke, at backend er opdateret.' : ' This does not confirm that the backend was deployed.';
  return `${workflow} ${outcome}${when}.${scope}`;
};

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function checksSentence(checks: unknown, da: boolean): string | undefined {
  if (!isRecord(checks) || !count(checks.total) || !count(checks.failing) || !count(checks.pending)) return undefined;
  const { total, failing, pending } = checks;
  if (checks.truncated === true) return da
    ? `Jeg så ${total} checks, ${failing} med fejl og ${pending} uafsluttede. Listen over checks eller workflows var ufuldstændig, så den samlede status er ukendt.`
    : `I saw ${total} checks, ${failing} failing and ${pending} pending. The checks or workflow list was incomplete, so the overall status is unknown.`;
  return failing > 0 ? (da ? `${failing} af ${total} checks fejler.` : `${failing} of ${total} checks are failing.`)
    : pending > 0 ? (da ? `${pending} af ${total} checks kører stadig.` : `${pending} of ${total} checks are still running.`)
      : total === 0 ? (da ? 'Ingen checks er kørt.' : 'No checks have run.')
        : da ? `Alle ${total} checks er færdige, og ingen fejlede.` : `All ${total} checks are done and none failed.`;
}

/** Where one pull request stands, by title. Its description and the names of its checks stay out. */
export const pullRequestReadout: NonNullable<JarvisTool['readout']> = (result, _input, language = 'en') => {
  if (!isRecord(result) || (result.state !== 'open' && result.state !== 'closed')) return undefined;
  const da = language === 'da';
  const title = readoutText(result.title);
  const checks = checksSentence(result.checks, da);
  if (!title || !checks) return undefined;
  const open = result.state === 'open';
  const state = result.merged === true ? (da ? 'er flettet' : 'is merged')
    : !open ? (da ? 'er lukket uden at være flettet' : 'was closed without being merged')
      : result.draft === true ? (da ? 'er åben som kladde' : 'is open as a draft') : da ? 'er åben' : 'is open';
  const conflicts = open && result.mergeable === false ? ` ${da ? 'Den har flettekonflikter.' : 'It has merge conflicts.'}` : '';
  return `${da ? 'Pull request' : 'The pull request'} “${title}” ${state}. ${checks}${conflicts}`;
};
