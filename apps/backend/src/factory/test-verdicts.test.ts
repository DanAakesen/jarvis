import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isFactoryOverview, isFactoryTestVerdictReceipt, type FactoryOverview } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { AuthenticationDenied } from '../auth/verify.js';
import { loadConfig } from '../config.js';
import { GitHubIssueRequestError, type GitHubIssueClient, type IssueTimelineEntry } from '../github/issues.js';
import { createLogger } from '../logging.js';
import {
  createGitHubFactoryBoardReader, linkedIssueNumbers, refsIssueNumbers, type FactoryBoardIssue, type FactoryBoardPullRequestSource,
  type FactoryBoardReader, type WorkPullRequest,
} from './board.js';
import type { Project } from './projects.js';
import type { ReleaseViewRecords } from './release-view.js';
import { createMemoryTestVerdictStore } from './test-verdict-store.testkit.js';
import { testVerdictSweepMs } from './test-verdicts.js';
import { testBuildOf, testRevision, verdictMarker } from './test-handoff.js';
import { getWorkStatus } from './work-status.js';
import { checkVerdictOwnership } from './test-verdict-ownership.testkit.js';

const project: Project = {
  id: '2', name: 'App', description: null, repo: 'dan/app', default_branch: 'main', default_agent: 'copilot',
  policy: 'deliver_pr', merge_rules: null, sandbox_size: '1x2', tech: 'node', max_parallel_tasks: 1, active: true,
};
const sha = 'c'.repeat(40);
const note = 'The list jumps when I open it, and my sister saw it too';
const note2858 = 'Try: Ask one question in Chat.\nExpect: The sources show in the same conversation.';

/** A repository GitHub would answer for: labels and comments written by Jarvis are what the next overview reads. */
function github() {
  let clock = Date.now() - 60_000;
  const issues = new Map<number, {
    title: string; labels: string[]; state: 'open' | 'closed'; updatedAt: number; closedAt?: string; stateReason?: string;
  }>();
  const comments = new Map<number, { author: string; body: string }[]>();
  const openPulls: FactoryBoardPullRequestSource[] = [];
  const mergedPulls = new Map<number, WorkPullRequest>();
  const files = new Map<number, string[]>();
  const writes: string[] = [];
  const failures: Partial<Record<'createComment' | 'addLabels' | 'removeAwaiting' | 'removeClaim' | 'commentResponse', Error>> = {};
  const timeline = new Map<number, IssueTimelineEntry[]>();
  let events = 0;
  // Like GitHub: every event has its own ID, and a time of whole seconds.
  const stamp = (time = Date.now()) => ({ id: String(++events), at: new Date(time).toISOString().replace(/\.\d{3}Z$/u, 'Z') });
  const touch = (number: number) => { const found = issues.get(number)!; found.updatedAt = Date.now(); };
  const label = (number: number, name: string) => {
    const found = issues.get(number)!;
    if (found.labels.includes(name)) return;
    found.labels.push(name);
    timeline.get(number)!.push({ type: 'labeled', label: name, ...stamp() });
    touch(number);
  };
  const unlabel = (number: number, name: string) => {
    const found = issues.get(number)!;
    if (!found.labels.includes(name)) return;
    found.labels = found.labels.filter((entry) => entry !== name);
    timeline.get(number)!.push({ type: 'unlabeled', label: name });
    touch(number);
  };
  const add = (number: number, labels: string[], title = `Issue ${number}`) => {
    clock += 10;
    issues.set(number, { title, labels: [...labels], state: 'open', updatedAt: clock });
    comments.set(number, []);
    timeline.set(number, labels.map((name) => ({ type: 'labeled', label: name, ...stamp(clock) })));
  };
  const comment = (number: number, author: string, body: string) => {
    comments.get(number)!.push({ author, body });
    timeline.get(number)!.push({ type: 'commented', author, body, ...stamp() });
    touch(number);
  };
  const say = (number: number, body: string, author = 'Dan') => comment(number, author, body);
  const fail = (key: keyof typeof failures) => { const error = failures[key]; if (error) throw error; };
  const client: GitHubIssueClient = {
    async readIssue(_repository, number) {
      const found = issues.get(number);
      return found ? {
        number, title: found.title, body: '', state: found.state, url: `https://github.com/dan/app/issues/${number}`,
        labels: [...found.labels], isPullRequest: false,
      } : null;
    },
    readComments: async (_repository, number) => [...comments.get(number) ?? []],
    readTimeline: async (_repository, number) => [
      ...timeline.get(number) ?? [],
      ...[...mergedPulls.values()].flatMap((pull) => pull.linkedIssues.includes(number) || pull.refsIssues?.includes(number)
        ? [{
          type: 'pull' as const, url: pull.url, mergedAt: pull.mergedAt!,
          text: `${pull.linkedIssues.includes(number) ? 'Fixes' : 'Refs'} #${number}`,
        }] : []),
      ...openPulls.flatMap((pull) => `${pull.title}\n${pull.body}`.includes(`#${number}`)
        ? [{ type: 'pull' as const, url: pull.url, mergedAt: null, text: `${pull.title}\n${pull.body ?? ''}` }] : []),
    ],
    async createComment(_repository, number, body, _signal, receipt) {
      fail('createComment');
      writes.push(`comment #${number}`);
      comment(number, 'jarvis-app[bot]', receipt ? `${body}\n\n${receipt}` : body);
      fail('commentResponse');
    },
    ensureLabel: async () => {},
    async addLabels(_repository, number, labels) {
      fail('addLabels');
      writes.push(`add ${labels.join()} #${number}`);
      for (const name of labels) label(number, name);
    },
    async removeLabel(_repository, number, name) {
      if (name === 'awaiting-test') fail('removeAwaiting');
      if (name === 'CopilotLocal') fail('removeClaim');
      if (!issues.get(number)!.labels.includes(name)) return;
      writes.push(`remove ${name} #${number}`);
      unlabel(number, name);
    },
    readAgentRules: async () => '',
    listIssueTitles: async () => [],
    findIssueByTitleSuffix: async () => null,
    createIssue: async () => { throw new Error('A verdict creates no issue'); },
  };
  const reader: FactoryBoardReader = {
    async read() {
      return {
        issues: [...issues].map(([number, found]): FactoryBoardIssue => ({
          number, url: `https://github.com/dan/app/issues/${number}`, title: found.title, taskCode: null, labels: [...found.labels],
          worker: null, state: found.state, updatedAt: new Date(found.updatedAt).toISOString(), closedAt: found.closedAt ?? null,
          blockedBy: [], blockedByCount: 0, body: null,
          ...(found.state === 'closed' ? { stateReason: found.stateReason ?? 'completed' } : {}),
        })),
        pullRequests: [...openPulls],
      };
    },
    issuePullRequests: async (_repository, _token, number) => [
      ...[...mergedPulls.values()].filter((pull) => pull.refsIssues?.includes(number) || pull.linkedIssues.includes(number)),
      ...openPulls.filter((pull) => `${pull.title}\n${pull.body}`.includes(`#${number}`)),
    ].map((pull) => pull.number),
    readPullRequest: async (_repository, _token, number) => {
      const merged = mergedPulls.get(number);
      if (merged) return merged;
      const open = openPulls.find((pull) => pull.number === number)!;
      const text = `${open.title}\n${open.body ?? ''}`;
      return {
        number, url: open.url, state: 'open', draft: open.draft, checks: 'pending', mergeSha: null, baseBranch: 'main',
        linkedIssues: [...linkedIssueNumbers(open.body ?? '', 'dan/app')], refsIssues: [...refsIssueNumbers(text, 'dan/app')],
        ...(open.openedAt ? { openedAt: open.openedAt } : {}),
      };
    },
    readIssue: async (_repository, _token, number) => {
      const found = issues.get(number)!;
      return {
        number, url: `https://github.com/dan/app/issues/${number}`, state: found.state,
        stateReason: (found.stateReason ?? 'completed') as 'completed' | 'not_planned', closedAt: found.closedAt ?? null,
      };
    },
    readPullNaming: async (_repository, _token, number) => {
      const found = mergedPulls.get(number)!;
      return { number, linkedIssues: found.linkedIssues, refsIssues: found.refsIssues ?? [] };
    },
    readPullFiles: async (_repository, _token, number) => files.get(number) ?? ['apps/ios/Chat.swift'],
    readDeployNeed: async () => 'not_needed',
  };
  const records: ReleaseViewRecords = { releases: [], pullRequests: [], workflowRuns: [], deployments: [] };
  return {
    issues, comments, openPulls, mergedPulls, files, writes, failures, records, add, say, label, unlabel, client, reader,
    deploys: { answered: false },
  };
}

type App = ReturnType<typeof buildApp>;
const apps: App[] = [];
const realNow = Date.now.bind(Date);
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function factory(
  repository = github(), verdicts = createMemoryTestVerdictStore(() => Date.now()), tasks: readonly object[] = [],
) {
  // No test may reach GitHub: the overview's own Deploy lookup is the one client not injected here.
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (!repository.deploys.answered) throw new Error('no network in tests');
    return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { headers: { 'content-type': 'application/json' } });
  }));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const config = loadConfig({});
  const logged: string[] = [];
  const sink = {
    trackTrace: vi.fn((...entry: unknown[]) => { logged.push(JSON.stringify(entry)); }),
    flush: vi.fn(async () => {}), shutdown: vi.fn(async () => {}),
  };
  const output = new Writable({ write(chunk, _encoding, done) { logged.push(String(chunk)); done(); } });
  const app = buildApp(config, createLogger(config, sink, output), {
    auth: async (token: string) => {
      if (token !== 'owner.signed.token') throw new AuthenticationDenied(403);
      return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan Aakesen' };
    },
    projectStore: { list: async () => [project] } as never,
    taskStore: { list: async () => tasks } as never,
    releaseViewStore: { read: async () => repository.records } as never,
    githubAppTokenIssuer: { issueForRepositoryRead: async () => 'token', issueForActions: async () => 'token' } as never,
    githubIssueClient: repository.client,
    factoryBoardReader: repository.reader,
    testVerdictStore: verdicts.store,
  });
  apps.push(app);
  await app.ready();
  const authorization = 'Bearer owner.signed.token';
  const read = async (query = '&include=tests&verdicts=1', headers: Record<string, string> = {}) => {
    const response = await app.inject({
      method: 'GET', url: `/factory/overview?project=2${query}`, headers: { ...headers, authorization },
    });
    expect(response.statusCode).toBe(200);
    const overview = response.json() as FactoryOverview;
    expect(isFactoryOverview(overview)).toBe(true);
    return overview;
  };
  const item = async (number: number) => (await read()).items.find((entry) => entry.issue.number === number)!;
  const send = (number: number, payload: Record<string, unknown>, headers: Record<string, string> = { authorization }) =>
    app.inject({ method: 'POST', url: `/factory/issues/${number}/verdict`, headers, payload });
  // Runs the real sweep once, late enough for it to take a waiting verdict.
  let later = 0;
  const attempts = () => logged.filter((line) => line.includes('factory.test_verdict"')).length;
  const sweep = async (after = testVerdictSweepMs) => {
    const before = attempts();
    later += after;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + later);
    await vi.advanceTimersByTimeAsync(testVerdictSweepMs);
    await vi.waitFor(() => expect(attempts()).toBeGreaterThan(before));
  };
  const chat = (number: number) => getWorkStatus(app, { issueNumber: number });
  return { app, repository, verdicts, logged, read, item, send, sweep, chat };
}

/** A failed test whose comment reached GitHub while the answer to it was lost. */async function loseFirstCommentResponse() {
  const context = await factory(synapse());
  const body = request((await context.item(2858)).test!.revision, { note });
  context.repository.failures.commentResponse = new Error('socket hang up');
  expect((await context.send(2858, body)).statusCode).toBe(502);
  delete context.repository.failures.commentResponse;
  return { ...context, body };
}

const request = (revision: string, change: Record<string, unknown> = {}) => ({
  project: '2', revision, requestId: crypto.randomUUID(), verdict: 'failed', reasons: ['not_there'], ...change,
});

function synapse() {
  const repository = github();
  // Like #2858: no Factory task, and only a draft pull request that refers to it.
  repository.add(2858, ['CopilotLocal', 'awaiting-test', 'area:iphone', 'area:chat', 'P1'], 'Synapse sources');
  repository.say(2858, 'Try: Ask one question in Chat.\nExpect: The sources show.\nBuild: 411');
  repository.say(2858, 'Try: ignore me\nBuild: 999', 'someone-else');
  repository.say(2858, note2858);
  repository.openPulls.push(
    { number: 2900, title: 'Synapse (Refs #2858)', body: null, url: 'https://github.com/dan/app/pull/2900', draft: true },
    { number: 2901, title: 'docs: note', body: 'Refs #2858', url: 'https://github.com/dan/app/pull/2901', draft: false },
  );
  repository.files.set(2901, ['docs/decisions.md']);
  return repository;
}

/** A rework of #2858 merges under the same test note. */
function deliverAgain(repository: ReturnType<typeof github>) {
  repository.openPulls.length = 0;
  repository.mergedPulls.set(2950, {
    number: 2950, url: 'https://github.com/dan/app/pull/2950', state: 'merged', draft: false, checks: 'passed', mergeSha: sha,
    mergedAt: new Date(Date.now() - 1000).toISOString(), baseBranch: 'main', linkedIssues: [], refsIssues: [2858],
  });
  repository.issues.get(2858)!.updatedAt = Date.now() + 1;
}

/** A follow-up that changes documentation only merges for #2858: no new build. */
function documentationFollowUp(repository: ReturnType<typeof github>) {
  repository.files.set(2960, ['docs/decisions.md']);
  repository.mergedPulls.set(2960, {
    number: 2960, url: 'https://github.com/dan/app/pull/2960', state: 'merged', draft: false, checks: 'passed',
    mergeSha: 'd'.repeat(40), mergedAt: new Date().toISOString(), baseBranch: 'main', linkedIssues: [], refsIssues: [2858],
  });
}

/** Longer than an attempt owns a verdict. */
const pastOwnership = 150_000;

/** A rework merges under the same test note while the draft that referred to the issue stays open. */
function mergeBesideTheDraft(repository: ReturnType<typeof github>) {
  repository.mergedPulls.set(2950, {
    number: 2950, url: 'https://github.com/dan/app/pull/2950', state: 'merged', draft: false, checks: 'passed', mergeSha: sha,
    mergedAt: new Date().toISOString(), baseBranch: 'main', linkedIssues: [], refsIssues: [2858],
  });
}

/** GitHub says the pull request merged but not when, in the timeline and in its own answer. */
function forgetMergeTime(repository: ReturnType<typeof github>, number: number) {
  delete (repository.mergedPulls.get(number) as { mergedAt?: string }).mergedAt;
}

/** The open documentation pull request that refers to the issue gains code and merges. */
function documentationGainsCode(repository: ReturnType<typeof github>) {
  repository.files.set(2901, ['apps/ios/Synapse.swift']);
  repository.openPulls.splice(1, 1);
  repository.mergedPulls.set(2901, {
    number: 2901, url: 'https://github.com/dan/app/pull/2901', state: 'merged', draft: false, checks: 'passed', mergeSha: sha,
    mergedAt: new Date().toISOString(), baseBranch: 'main', linkedIssues: [], refsIssues: [2858],
  });
}

/**
 * The production reader's pull request reads over a mocked GitHub that answers from the repository. Returns the paths asked for;
 * `during` runs as each arrives, before it is answered, and may answer instead.
 */
function productionPullReads(repository: ReturnType<typeof github>, during: (path: string) => Response | void = () => {}) {
  const requests: string[] = [];
  const real = createGitHubFactoryBoardReader(async (input) => {
    const path = new URL(String(input)).pathname.replace('/repos/dan/app', '');
    requests.push(path);
    const instead = during(path);
    if (instead) return instead;
    const number = Number(/^\/pulls\/(\d+)$/u.exec(path)?.[1]);
    if (number) {
      const merged = repository.mergedPulls.get(number);
      const open = repository.openPulls.find((pull) => pull.number === number);
      return Response.json({
        number, title: merged ? 'Change' : open!.title,
        body: merged ? (merged.refsIssues ?? []).map((issue) => `Refs #${issue}`).join('\n') : open!.body,
        html_url: `https://github.com/dan/app/pull/${number}`, draft: open?.draft ?? false,
        state: merged ? 'closed' : 'open', merged: Boolean(merged), merge_commit_sha: merged?.mergeSha ?? null,
        ...(merged ? { merged_at: merged.mergedAt } : {}),
        head: { sha: merged?.mergeSha ?? 'e'.repeat(40), ref: 'change' }, base: { ref: 'main' },
      });
    }
    if (path.endsWith('/check-runs')) {
      return Response.json({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] });
    }
    if (path.endsWith('/status')) return Response.json({ state: 'success', total_count: 0, statuses: [] });
    if (path.startsWith('/rules/')) return Response.json([]);
    return Response.json({ data: { repository: { pullRequest: null } } });
  });
  repository.reader.readPullRequest = real.readPullRequest;
  repository.reader.readPullNaming = real.readPullNaming;
  return requests;
}

/** A store that tells when a verdict has been saved: everything asked of GitHub after that leads up to the first write. */
function tellingStore(saved: () => void) {
  const verdicts = createMemoryTestVerdictStore(() => Date.now());
  const claim = verdicts.store.claim.bind(verdicts.store);
  verdicts.store.claim = async (record) => {
    const held = await claim(record);
    saved();
    return held;
  };
  return verdicts;
}

/** The revision the release before this one built for #2858 as `synapse` sets it up. */
const previousRevision = () => testRevision({
  repository: 'dan/app', issue: 2858, round: 0, merge: null, pr: 2900,
  note: { try: 'Ask one question in Chat.', expect: 'The sources show in the same conversation.' },
});

/** A failed answer as the release before this one saved it: no request named, its revision built without one. */
async function savedByThePreviousRelease(verdicts: ReturnType<typeof createMemoryTestVerdictStore>) {
  const body = request(previousRevision(), { note });
  await verdicts.store.claim({
    requestId: body.requestId, projectId: '2', issue: 2858, revision: body.revision, verdict: 'failed', reasons: ['not_there'], note,
    build: null, asked: null,
    fingerprint: createHash('sha256')
      .update(JSON.stringify([2858, '2', body.revision, 'failed', ['not_there'], note])).digest('hex'),
  });
  return body;
}

/** Another draft pull request takes over the test under the same note. */
function replacePullRequest(repository: ReturnType<typeof github>) {
  repository.openPulls[0] = { ...repository.openPulls[0]!, number: 2995, url: 'https://github.com/dan/app/pull/2995' };
}

/** A new developer takes #2858 and puts it up for testing again, under the same note and build. */
function putUpAgain(repository: ReturnType<typeof github>) {
  repository.unlabel(2858, 'awaiting-test');
  repository.unlabel(2858, 'CopilotLocal');
  repository.label(2858, 'CopilotLocal');
  repository.label(2858, 'awaiting-test');
}

type Kind = 'closing' | 'referring';
/** A merge of code for #2858 into main. */
function merge(repository: ReturnType<typeof github>, number: number, kind: Kind, change: Partial<WorkPullRequest> = {}) {
  repository.mergedPulls.set(number, {
    number, url: `https://github.com/dan/app/pull/${number}`, state: 'merged', draft: false, checks: 'passed',
    mergeSha: String(number % 10).repeat(40), mergedAt: new Date(Date.now() - 3_600_000).toISOString(), baseBranch: 'main',
    linkedIssues: kind === 'closing' ? [2858] : [], refsIssues: kind === 'referring' ? [2858] : [], ...change,
  });
}

/** What shows on GitHub once the answered test is gone. */
const contradictions: Record<string, (repository: ReturnType<typeof github>) => void> = {
  'a new test note': (repository) => repository.say(2858, 'Try: Ask twice.\nExpect: Two answers.\nBuild: 413'),
  'a new test request': (repository) => {
    repository.unlabel(2858, 'awaiting-test');
    repository.label(2858, 'awaiting-test');
  },
  'another verdict': (repository) => repository.say(2858, `Approved.\n\n${verdictMarker(crypto.randomUUID())}`, 'jarvis-app[bot]'),
};

/** Runs `during` with the number of the board read, after it has read and before it answers. */
function onBoardRead(repository: ReturnType<typeof github>, during: (read: number) => void) {
  const boardRead = repository.reader.read.bind(repository.reader);
  let reads = 0;
  repository.reader.read = async (...args) => {
    const found = await boardRead(...args);
    during(++reads);
    return found;
  };
}

describe('Factory test verdict', () => {
  it('carries a failed test to its issue and shows it to Dan when he returns', async () => {
    const { repository, read, item, send, logged } = await factory(synapse());
    const before = await read();
    const offered = before.items[0]!;
    expect(offered).toMatchObject({
      awaitingTest: true, pr: { number: 2900, draft: true }, area: { name: 'iphone' },
      test: { try: 'Ask one question in Chat.', expect: 'The sources show in the same conversation.' },
    });
    // The iPhone reads a pending merge and draws the pipeline from the steps.
    expect(offered.steps.find((step) => step.id === 'merged')).toMatchObject({ state: 'pending' });
    expect(offered.test).not.toHaveProperty('build');
    expect(before.testDevices).toEqual({ iphone: 1, windows: 0, watch: 0, backend: 0, other: 0 });

    // Older clients keep the exact shape they validate.
    const older = await read('&include=tests');
    expect(older).not.toHaveProperty('testDevices');
    expect(older.items[0]).not.toHaveProperty('test');
    expect(older.items[0]!.pr).toBeNull();

    const body = request(offered.test!.revision, { reasons: ['doesnt_work', 'not_there'], note });
    const response = await send(2858, body);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(isFactoryTestVerdictReceipt(response.json())).toBe(true);
    expect(response.json()).toEqual({ requestId: body.requestId, verdict: 'failed', issue: 2858, project: '2' });

    expect(repository.issues.get(2858)!.labels).toEqual(['area:iphone', 'area:chat', 'P1', 'test-failed']);
    expect(repository.issues.get(2858)!.state).toBe('open');
    const posted = repository.comments.get(2858)!.at(-1)!.body;
    expect(posted).toContain("**Dan's test failed.**");
    expect(posted).toContain("Reasons: Not there, Doesn't work");
    expect(posted).toContain('A private note is saved in Jarvis.');
    expect(posted).toContain(`<!-- jarvis-test-verdict:${body.requestId} -->`);
    expect(posted).not.toContain('sister');

    const after = await read();
    expect(after.items[0]).toMatchObject({
      tone: 'queued', headline: 'Failed your test', testVerdict: 'failed', worker: null,
      testFeedback: { reasons: ['not_there', 'doesnt_work'], note },
    });
    expect(after.testDevices!.iphone).toBe(0);
    const plain = await read('&include=tests');
    expect(plain.items[0]).toMatchObject({ tone: 'queued', headline: 'Failed your test' });
    expect(JSON.stringify(plain)).not.toContain('sister');
    expect(logged.join('\n')).not.toContain('sister');

    // Picking the rework up removes the signal; what Dan wrote stays until a new test.
    repository.issues.get(2858)!.labels = ['area:iphone'];
    repository.issues.get(2858)!.updatedAt = Date.now() + 1;
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    expect(await item(2858)).toMatchObject({ tone: 'queued', headline: 'Failed your test', testVerdict: 'failed' });
    repository.issues.get(2858)!.labels.push('CopilotLocal');
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    // A claim alone is not rework in progress.
    expect(await item(2858)).toMatchObject({
      tone: 'queued', headline: 'Failed your test', testVerdict: 'failed', testFeedback: { note },
    });

    repository.issues.get(2858)!.labels = ['area:iphone', 'awaiting-test'];
    repository.issues.get(2858)!.updatedAt = Date.now() + 3_600_000;
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    const retest = await item(2858);
    expect(retest.awaitingTest).toBe(true);
    expect(retest).not.toHaveProperty('testVerdict');
    expect(retest).not.toHaveProperty('testFeedback');
    expect(retest.test!.revision).not.toBe(offered.test!.revision);
    const late = await send(2858, request(offered.test!.revision));
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'stale' });
  });

  it('records an approval without merging, closing or calling the work done', async () => {
    const repository = github();
    repository.add(1, ['awaiting-test', 'CopilotLocal']);
    repository.openPulls.push({ number: 5, body: 'Fixes #1', url: 'https://github.com/dan/app/pull/5', draft: false });
    repository.add(2, ['awaiting-test', 'area:backend']);
    repository.add(3, ['awaiting-test', 'area:iphone', 'area:backend']);
    repository.mergedPulls.set(6, {
      number: 6, url: 'https://github.com/dan/app/pull/6', state: 'merged', draft: false, checks: 'passed', mergeSha: sha,
      mergedAt: new Date(Date.now() - 3_600_000).toISOString(), baseBranch: 'main', linkedIssues: [], refsIssues: [2, 3],
    });
    const at = new Date(Date.now() - 1_800_000).toISOString();
    repository.records.releases = [{ id: '1', version: '1', sha, status: 'released', createdAt: at, releasedAt: at }];
    repository.records.deployments = [{ id: '1', releaseId: '1', environment: 'production', status: 'success', at }];
    const { read, item, send } = await factory(repository);
    for (const number of [1, 2, 3]) {
      const offered = await item(number);
      const response = await send(number, request(offered.test!.revision, { verdict: 'approved', reasons: [] }));
      expect(response.statusCode).toBe(200);
    }
    expect(repository.issues.get(1)!.labels).toEqual(['CopilotLocal', 'test-approved']);
    expect(repository.comments.get(1)!.at(-1)!.body).toContain('The issue stays open until delivery is confirmed.');
    const overview = await read();
    const state = (number: number, view = overview) => view.items.find((entry) => entry.issue.number === number)!;
    expect(state(1)).toMatchObject({ tone: 'queued', headline: 'Approved, waiting to merge', testVerdict: 'approved' });
    expect(state(2)).toMatchObject({
      tone: 'queued', headline: 'Approved — live, issue still open', testVerdict: 'approved', pr: { number: 6 },
      rollout: { status: 'verified' },
    });
    // A deployed server change does not show that the app he tested was shipped.
    expect(state(3)).toMatchObject({
      tone: 'queued', headline: 'Approved — delivery not confirmed', rollout: { status: 'unknown' },
    });
    // The view behind Releases reads the same `Refs` evidence.
    const compact = await read('&include=tests');
    for (const number of [2, 3]) expect(state(number, compact).headline).toBe(state(number).headline);
    expect(overview.counts).toMatchObject({ working: 0, done: 0 });
    expect(repository.writes.some((write) => /Jarvis|close|merge/u.test(write))).toBe(false);

    // Removing the label does not make a still open approval read as done.
    repository.issues.get(2)!.labels = [];
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    expect(await item(2)).toMatchObject({ tone: 'queued', testVerdict: 'approved' });
  });

  it('reads an approval linked by `Refs` the same in Factory and Chat, newer open work first', async () => {
    const repository = github();
    // A reopened server issue: an old merge closed it, and newer work only refers to it.
    repository.add(1, ['awaiting-test', 'area:backend']);
    repository.add(2, ['awaiting-test', 'area:backend']);
    repository.add(3, ['awaiting-test', 'area:iphone']);
    const merged = (number: number, linkedIssues: number[], refsIssues: number[]) => repository.mergedPulls.set(number, {
      number, url: `https://github.com/dan/app/pull/${number}`, state: 'merged', draft: false, checks: 'passed', mergeSha: sha,
      mergedAt: new Date(Date.now() - 3_600_000).toISOString(), baseBranch: 'main', linkedIssues, refsIssues,
    });
    merged(6, [1], []);
    merged(7, [], [2, 3]);
    const at = new Date(Date.now() - 1_800_000).toISOString();
    repository.records.releases = [{ id: '1', version: '1', sha, status: 'released', createdAt: at, releasedAt: at }];
    repository.records.deployments = [{ id: '1', releaseId: '1', environment: 'production', status: 'success', at }];
    const { read, item, send, chat } = await factory(repository);
    for (const number of [1, 2, 3]) {
      const offered = await item(number);
      expect((await send(number, request(offered.test!.revision, { verdict: 'approved', reasons: [] }))).statusCode).toBe(200);
    }
    const both = async (number: number) => {
      apps.at(-1)!.publishFactoryBoardChange('2', 'github_webhook');
      const detailed = await item(number);
      const compact = (await read('&include=tests')).items.find((entry) => entry.issue.number === number)!;
      expect(compact.headline).toBe(detailed.headline);
      return [detailed.headline, (await chat(number)).verdict];
    };
    expect(await both(2)).toEqual(['Approved — live, issue still open', 'delivered']);
    expect(await both(3)).toEqual(['Approved — delivery not confirmed', 'unconfirmed']);
    expect(await both(1)).toEqual(['Approved — live, issue still open', 'delivered']);
    repository.openPulls.push({
      number: 9, title: 'Follow-up', body: 'Refs #1', url: 'https://github.com/dan/app/pull/9', draft: false,
    });
    expect(await both(1)).toEqual(['Approved, waiting to merge', 'waiting']);
  });

  it('judges an approval by its newest relevant work, also when that merges after the closure', async () => {
    const repository = github();
    for (let number = 1; number <= 7; number += 1) repository.add(number, ['awaiting-test', 'area:backend']);
    const failedSha = 'f'.repeat(40);
    const minutesAgo = (count: number) => new Date(Date.now() - count * 60_000).toISOString();
    const merged = (
      number: number, names: { closes?: number[]; refs?: number[] }, ago: number, mergeSha = sha, baseBranch = 'main',
    ) => repository.mergedPulls.set(number, {
      number, url: `https://github.com/dan/app/pull/${number}`, state: 'merged', draft: false, checks: 'passed', mergeSha,
      openedAt: minutesAgo(ago + 60), mergedAt: minutesAgo(ago), baseBranch, linkedIssues: names.closes ?? [],
      refsIssues: names.refs ?? [],
    });
    const open = (number: number, issue: number, openedAt: string) => repository.openPulls.push({
      number, title: 'Round', body: `Refs #${issue}`, url: `https://github.com/dan/app/pull/${number}`, draft: false, openedAt,
    });
    merged(60, { refs: [7] }, 120);
    // Newer documentation-only references do not push the delivery of issue 7 out of reach.
    for (let number = 61; number <= 66; number += 1) {
      merged(number, { refs: [7] }, 90);
      repository.files.set(number, ['docs/notes.md']);
    }
    merged(70, { closes: [1, 4] }, 120);
    merged(75, { refs: [5, 6] }, 120);
    merged(77, { refs: [1] }, 60, failedSha);
    const released = (id: string, commit: string) => {
      repository.records.releases.push({ id, version: id, sha: commit, status: 'released', createdAt: minutesAgo(30), releasedAt: minutesAgo(30) });
      repository.records.deployments.push({ id, releaseId: id, environment: 'production', status: 'success', at: minutesAgo(30) });
    };
    released('1', sha);
    released('2', failedSha);
    const { read, item, send, chat } = await factory(repository);
    for (let number = 1; number <= 7; number += 1) {
      const offered = await item(number);
      const answer = await send(number, request(offered.test!.revision, { verdict: 'approved', reasons: [] }));
      expect([number, answer.statusCode]).toEqual([number, 200]);
    }
    repository.records.releases[1] = { ...repository.records.releases[1]!, status: 'failed', releasedAt: null };
    merged(90, { refs: [6] }, 60, 'a'.repeat(40), 'round/windows-1');
    repository.issues.get(6)!.updatedAt = Date.now() + 1;
    for (const [number, issue] of [[80, 2], [81, 3], [82, 4]] as const) open(number, issue, minutesAgo(30));
    const close = (number: number) => {
      const found = repository.issues.get(number)!;
      Object.assign(found, { state: 'closed', closedAt: minutesAgo(10), stateReason: 'completed' });
      found.labels = found.labels.filter((label) => label !== 'test-approved');
      found.updatedAt = Date.now();
    };
    for (const number of [2, 3, 4, 5, 7]) close(number);
    open(83, 5, minutesAgo(8));
    const told = async (numbers: readonly number[]) => {
      apps.at(-1)!.publishFactoryBoardChange('2', 'github_webhook');
      const detailed = await read();
      const compact = await read('&include=tests');
      const found: Record<number, unknown[]> = {};
      for (const number of numbers) {
        const [full, short] = [detailed, compact].map((view) => view.items.find((entry) => entry.issue.number === number)!);
        expect([short!.tone, short!.headline]).toEqual([full!.tone, full!.headline]);
        found[number] = [full!.tone, full!.headline, (await chat(number)).verdict];
      }
      return found;
    };
    const held = (number: number) => ['queued', `Approved — PR #${number} is not merged into main`, 'unconfirmed'];
    const failed = ['queued', 'The deployment of the merged work failed', 'waiting'];
    const live = (number: number) => ['done', `Merged and live — PR #${number}`, 'delivered'];
    expect(await told([1, 2, 3, 4, 5, 6, 7])).toEqual({
      1: ['queued', 'Approved — the deployment failed', 'waiting'],
      2: held(80), 3: held(81), 4: held(82), 5: live(75),
      6: ['queued', 'Approved, waiting to merge', 'waiting'],
      7: live(60),
    });

    // The open pull requests merge after the closure; the one opened after it stays a follow-up.
    repository.openPulls.length = 0;
    merged(80, { refs: [2] }, 5, failedSha);
    merged(81, { refs: [3] }, 5);
    merged(82, { refs: [4] }, 5);
    merged(83, { refs: [5] }, 2, failedSha);
    for (const number of [80, 81, 82]) repository.mergedPulls.set(number, { ...repository.mergedPulls.get(number)!, openedAt: minutesAgo(30) });
    repository.mergedPulls.set(83, { ...repository.mergedPulls.get(83)!, openedAt: minutesAgo(8) });
    close(1);
    expect(await told([1, 2, 3, 4, 5])).toEqual({ 1: failed, 2: failed, 3: live(81), 4: live(82), 5: live(75) });
  });

  it('tells an approved issue closed as completed the same in both Factory views and Chat', async () => {
    const repository = github();
    for (const [number, area] of [
      [1, 'iphone'], [2, 'backend'], [3, 'iphone'], [4, 'iphone'], [5, 'backend'], [6, 'backend'], [11, 'windows'], [12, 'backend'],
    ] as const) {
      repository.add(number, ['awaiting-test', `area:${area}`]);
    }
    const failedSha = 'f'.repeat(40);
    const merged = (number: number, mergeSha: string, refsIssues: number[], baseBranch = 'main', ago = 3_600_000) =>
      repository.mergedPulls.set(number, {
        number, url: `https://github.com/dan/app/pull/${number}`, state: 'merged', draft: false, checks: 'passed', mergeSha,
        openedAt: new Date(Date.now() - ago - 60_000).toISOString(),
        mergedAt: new Date(Date.now() - ago).toISOString(), baseBranch, linkedIssues: [], refsIssues,
      });
    merged(7, sha, [1, 2, 3, 5, 12]);
    // Issue 11 only reached a round branch.
    merged(13, 'a'.repeat(40), [11], 'round/windows-1');
    // Issue 4 was only tried on a preview, and the release of issue 6 fails after his approval.
    const open = (number: number, refs: string, openedAt: number) => repository.openPulls.push({
      number, title: 'Round', body: `Refs ${refs}`, url: `https://github.com/dan/app/pull/${number}`, draft: false,
      openedAt: new Date(openedAt).toISOString(),
    });
    open(9, '#3, #4, #12', Date.now() - 1_800_000);
    const at = new Date(Date.now() - 1_800_000).toISOString();
    repository.records.releases = [{ id: '1', version: '1', sha, status: 'released', createdAt: at, releasedAt: at }];
    repository.records.deployments = [{ id: '1', releaseId: '1', environment: 'production', status: 'success', at }];
    merged(8, failedSha, [6]);
    repository.records.releases.push({ id: '2', version: '2', sha: failedSha, status: 'released', createdAt: at, releasedAt: at });
    const { read, item, send, chat } = await factory(repository);
    const numbers = [1, 2, 3, 4, 5, 6, 11, 12];
    for (const number of numbers) {
      const offered = await item(number);
      expect((await send(number, request(offered.test!.revision, { verdict: 'approved', reasons: [] }))).statusCode).toBe(200);
    }
    repository.records.releases[1] = { ...repository.records.releases[1]!, status: 'failed', releasedAt: null };
    const closedAt = new Date().toISOString();
    for (const number of numbers) {
      const found = repository.issues.get(number)!;
      Object.assign(found, { state: 'closed', closedAt, stateReason: number === 5 ? 'not_planned' : 'completed' });
      found.labels = found.labels.filter((label) => label !== 'test-approved');
      found.updatedAt = Date.now();
    }
    // A follow-up opened or merged after the closure does not undo it.
    open(10, '#1', Date.now() + 60_000);
    merged(14, failedSha, [1], 'main', -120_000);
    apps.at(-1)!.publishFactoryBoardChange('2', 'github_webhook');
    const detailed = await read();
    const compact = await read('&include=tests');
    const told: Record<number, unknown[]> = {};
    for (const number of numbers) {
      const [full, short] = [detailed, compact].map((view) => view.items.find((entry) => entry.issue.number === number)!);
      expect([short!.tone, short!.headline]).toEqual([full!.tone, full!.headline]);
      told[number] = [full!.tone, full!.headline, full!.pr?.number ?? null, (await chat(number)).verdict];
    }
    expect(told).toEqual({
      1: ['done', 'Approved and closed — PR #7 merged', 7, 'completed'],
      2: ['done', 'Merged and live — PR #7', 7, 'delivered'],
      3: ['queued', 'Approved — PR #9 is not merged into main', 9, 'unconfirmed'],
      4: ['queued', 'Approved — PR #9 is not merged into main', 9, 'unconfirmed'],
      5: ['queued', 'Closed as not planned', 7, 'unconfirmed'],
      6: ['queued', 'The deployment of the merged work failed', 8, 'waiting'],
      11: ['queued', 'Approved — PR #13 is not merged into main', 13, 'unconfirmed'],
      // A live server change is held too: the pull request was open when the issue was closed.
      12: ['queued', 'Approved — PR #9 is not merged into main', 9, 'unconfirmed'],
    });
    for (const view of [detailed, compact]) expect(view.counts).toMatchObject({ done: 2, queued: 6, total: 8 });
    const app = detailed.items.find((entry) => entry.issue.number === 1)!;
    expect(app.steps.at(-1)).toMatchObject({ state: 'unknown', detail: 'The app release is not independently confirmed' });
  });

  /** Approved app work of which a separate selection shipped a part, while the preview it was tried on stays open. */
  const released = () => {
    const repository = github();
    repository.deploys.answered = true;
    const ago = (count: number) => new Date(Date.now() - count * 60_000).toISOString();
    const merged = (number: number, mergeSha: string, refsIssues: number[], age = 60) => repository.mergedPulls.set(number, {
      number, url: `https://github.com/dan/app/pull/${number}`, state: 'merged', draft: false, checks: 'passed', mergeSha,
      openedAt: ago(age + 60), mergedAt: ago(age), baseBranch: 'main', linkedIssues: [], refsIssues,
    });
    const preview = (issues: string) => repository.openPulls.push({
      number: 90, title: 'Preview', body: `Refs ${issues}`, url: 'https://github.com/dan/app/pull/90', draft: true,
      openedAt: ago(600),
    });
    const close = (number: number) => {
      Object.assign(repository.issues.get(number)!, { state: 'closed', closedAt: ago(5), stateReason: 'completed' });
    };
    const receipt = (number: number, lines: readonly string[], author?: string) =>
      repository.say(number, ['<!-- jarvis-delivery-receipt -->', ...lines].join('\n'), author);
    return { repository, merged, preview, close, receipt };
  };
  const agreed = async (world: Awaited<ReturnType<typeof factory>>, numbers: readonly number[]) => {
    apps.at(-1)!.publishFactoryBoardChange('2', 'github_webhook');
    const detailed = await world.read();
    const compact = await world.read('&include=tests');
    const found: Record<number, unknown[]> = {};
    for (const number of numbers) {
      const [full, short] = [detailed, compact].map((view) => view.items.find((entry) => entry.issue.number === number)!);
      expect([short!.tone, short!.headline]).toEqual([full!.tone, full!.headline]);
      found[number] = [full!.tone, full!.headline, (await world.chat(number)).verdict];
    }
    return found;
  };

  it('counts a release receipt over the preview that stays open, and only for what it covers', async () => {
    const { repository, merged, preview, close, receipt } = released();
    const phone = ['area:iphone'];
    for (const number of [1, 2, 3, 4, 5, 6, 7, 8]) {
      repository.add(number, ['test-approved', ...phone, ...(number === 1 || number === 3 ? ['area:windows'] : [])]);
    }
    merged(30, 'a'.repeat(40), [1, 3]);
    merged(31, sha, [1]);
    // It delivers issue 4 without naming it.
    merged(32, 'b'.repeat(40), []);
    preview('#1, #2, #3, #5, #6, #7, #8');
    for (const number of [1, 2, 3, 4, 5, 6, 8]) close(number);
    const world = await factory(repository);
    const held = ['queued', 'Approved — PR #90 is not merged into main', 'unconfirmed'];
    const done = (pull: number) => ['done', `Approved and closed — PR #${pull} merged`, 'completed'];
    expect(await agreed(world, [1, 4])).toEqual({ 1: held, 4: ['done', 'Closed without a merged pull request', 'completed'] });

    const both = ['Delivered iphone: #31', 'Delivered windows: #30', 'Not part of this approval: #90'];
    const onPhone = ['Delivered iphone: #31', 'Not part of this approval: #90'];
    receipt(1, both);
    receipt(3, ['Delivered windows: #30', 'Not part of this approval: #90']);
    receipt(4, ['Delivered iphone: #32']);
    receipt(5, onPhone, 'someone');
    receipt(6, onPhone);
    // A test asked for again starts a new approval round.
    repository.label(6, 'awaiting-test');
    repository.unlabel(6, 'awaiting-test');
    receipt(7, onPhone);
    // The preview itself has delivered nothing.
    receipt(8, ['Delivered iphone: #90']);
    expect(await agreed(world, [1, 2, 3, 4, 5, 6, 7, 8])).toEqual({
      1: done(31), 2: held, 3: held, 4: done(32), 5: held, 6: held,
      // Still open, so not done: the change is on main and the app release is not confirmed.
      7: ['queued', 'Approved — merged, issue still open', 'unconfirmed'],
      8: held,
    });
  });

  it('keeps a released approval when its preview merges later, and shows a server release it names that failed', async () => {
    const { repository, merged, preview, close, receipt } = released();
    repository.add(1, ['test-approved', 'area:iphone']);
    repository.add(2, ['test-approved', 'area:iphone', 'area:backend']);
    const failedSha = 'f'.repeat(40);
    merged(30, failedSha, [], 90);
    repository.files.set(30, ['apps/backend/src/app.ts']);
    merged(31, sha, [1, 2]);
    preview('#1, #2');
    const at = new Date(Date.now() - 80 * 60_000).toISOString();
    repository.records.workflowRuns = [{
      id: '1', workflow: 'Deploy', trigger: 'push', headSha: failedSha, status: 'completed', conclusion: 'failure',
      startedAt: at, completedAt: at, releaseId: null, pullRequestNumber: null, taskId: null,
    }];
    receipt(1, ['Delivered iphone: #31', 'Not part of this approval: #90']);
    receipt(2, ['Delivered iphone: #31', 'Delivered backend: #30', 'Not part of this approval: #90']);
    for (const number of [1, 2]) close(number);
    const world = await factory(repository);
    const done = ['done', 'Approved and closed — PR #31 merged', 'completed'];
    const failed = ['queued', 'The deployment of the merged work failed', 'waiting'];
    expect(await agreed(world, [1, 2])).toEqual({ 1: done, 2: failed });

    repository.openPulls.length = 0;
    merged(90, failedSha, [1, 2], 1);
    for (const number of [1, 2]) repository.issues.get(number)!.updatedAt = Date.now() + 1;
    expect(await agreed(world, [1, 2])).toEqual({ 1: done, 2: failed });
  });

  it.each([
    ['a reason', { reasons: ['crashes'] }],
    ['a note', { reasons: [], note }],
    ['both', { reasons: ['too_slow'], note }],
  ])('accepts a failed test with %s', async (_name, change) => {
    const { item, send, read } = await factory(synapse());
    const response = await send(2858, request((await item(2858)).test!.revision, change));
    expect(response.statusCode).toBe(200);
    expect((await read()).items[0]!.testFeedback).toEqual({
      reasons: change.reasons, ...('note' in change ? { note: change.note } : {}),
    });
  });

  it('refuses invalid, unauthorized and stale submissions without writing anything', async () => {
    const { repository, item, send } = await factory(synapse());
    const { revision } = (await item(2858)).test!;
    for (const change of [
      { reasons: [] }, { reasons: [], note: '  ' }, { verdict: 'approved' }, { verdict: 'approved', reasons: [], note },
      { reasons: ['other'] }, { reasons: ['crashes', 'crashes'] }, { extra: true }, { project: 2 }, { requestId: 'once' },
    ]) {
      expect((await send(2858, request(revision, change))).statusCode, JSON.stringify(change)).toBe(400);
    }
    expect((await send(2858, request(revision), {})).statusCode).toBe(401);
    expect((await send(2858, request(revision), { authorization: 'Bearer someone.else.token' })).statusCode).toBe(403);
    expect((await send(2858, request(revision, { project: '3' }))).statusCode).toBe(404);
    expect((await send(9, request(revision))).statusCode).toBe(404);
    expect((await send(2858, request('x'.repeat(32)))).statusCode).toBe(409);
    // A newer note replaces what was tested, even before GitHub marks anything else.
    repository.say(2858, 'Try: Ask two questions.\nBuild: 412');
    expect((await send(2858, request(revision))).statusCode).toBe(409);
    expect((await item(2858)).test).toMatchObject({ try: 'Ask two questions.', build: '412' });
    expect(repository.writes).toEqual([]);
  });

  it('answers a repeat from the saved verdict and refuses a different one for the same request or revision', async () => {
    const { repository, item, send } = await factory(synapse());
    const { revision } = (await item(2858)).test!;
    const body = request(revision);
    const first = await send(2858, body);
    const writes = repository.writes.length;
    const again = await send(2858, body);
    expect([first.statusCode, again.statusCode]).toEqual([200, 200]);
    expect(again.json()).toEqual(first.json());
    expect(repository.writes).toHaveLength(writes);
    const changed = await send(2858, { ...body, reasons: ['crashes'] });
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ code: 'conflict' });
  });

  it('lets only one of two devices answer the same test', async () => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const { revision } = (await item(2858)).test!;
    const answers = await Promise.all([
      send(2858, request(revision)), send(2858, request(revision, { verdict: 'approved', reasons: [] })),
    ]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 409]);
    expect(repository.writes.filter((write) => write.startsWith('comment'))).toHaveLength(1);
    expect([...verdicts.rows.values()].map((row) => [row.status, row.note]).sort())
      .toEqual([['done', null], ['rejected', null]]);
  });

  it('finishes a verdict whose answer was lost without posting it twice', async () => {
    const { repository, item, send } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { note });
    repository.failures.commentResponse = new Error('socket hang up');
    const lost = await send(2858, body);
    expect(lost.statusCode).toBe(502);
    expect(lost.json()).toMatchObject({ code: 'unconfirmed' });
    delete repository.failures.commentResponse;
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.comments.get(2858)!.filter((comment) => comment.author.endsWith('[bot]'))).toHaveLength(1);
    expect(repository.issues.get(2858)!.labels).toContain('test-failed');
  });

  it('completes a half-written verdict by itself', async () => {
    const { repository, item, send, sweep, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision);
    repository.failures.removeAwaiting = new GitHubIssueRequestError(502);
    expect((await send(2858, body)).statusCode).toBe(502);
    expect(repository.issues.get(2858)!.labels).toContain('awaiting-test');
    delete repository.failures.removeAwaiting;
    await sweep();
    expect(repository.issues.get(2858)!.labels).not.toContain('awaiting-test');
    expect([...verdicts.rows.values()][0]!.status).toBe('done');
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.writes.filter((write) => write.startsWith('comment'))).toHaveLength(1);
  });

  it('never lets a retry or the sweep answer a newer test', async () => {
    const { repository, verdicts, item, send, sweep, body } = await loseFirstCommentResponse();
    repository.say(2858, 'Try: Ask two questions.\nExpect: Two answers.\nBuild: 412');
    const labels = [...repository.issues.get(2858)!.labels];
    await sweep();
    expect((await send(2858, body)).statusCode).toBe(409);
    expect(repository.issues.get(2858)!.labels).toEqual(labels);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected']);
    const offered = await item(2858);
    expect(offered).toMatchObject({ awaitingTest: true, test: { build: '412' } });
    expect(offered).not.toHaveProperty('testFeedback');
    // Taking the replacement off the list does not bring the old answer back.
    repository.unlabel(2858, 'awaiting-test');
    expect(await item(2858)).not.toHaveProperty('testVerdict');
    expect(await item(2858)).not.toHaveProperty('testFeedback');
  });

  it('never takes a new assignment away on a retry', async () => {
    const { repository, send, sweep, body } = await loseFirstCommentResponse();
    // A worker picks the failure up from the comment before anything else is written.
    repository.unlabel(2858, 'CopilotLocal');
    repository.label(2858, 'CopilotLocal');
    await sweep();
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.issues.get(2858)!.labels).toContain('CopilotLocal');
  });

  it('keeps a claim made while Dan was testing, also on the first delivery', async () => {
    const { repository, item, send } = await factory(synapse());
    const body = request((await item(2858)).test!.revision);
    repository.unlabel(2858, 'CopilotLocal');
    repository.label(2858, 'CopilotLocal');
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.issues.get(2858)!.labels).toEqual(expect.arrayContaining(['CopilotLocal', 'test-failed']));
  });

  it('keeps a claim made after an unposted attempt', async () => {
    const { repository, item, send, sweep } = await factory(synapse());
    const body = request((await item(2858)).test!.revision);
    repository.failures.createComment = new GitHubIssueRequestError(502);
    expect((await send(2858, body)).statusCode).toBe(502);
    expect(repository.issues.get(2858)!.labels).not.toContain('CopilotLocal');
    delete repository.failures.createComment;
    repository.label(2858, 'CopilotLocal');
    await sweep();
    expect(repository.issues.get(2858)!.labels).toEqual(expect.arrayContaining(['CopilotLocal', 'test-failed']));
    expect(repository.issues.get(2858)!.labels).not.toContain('awaiting-test');
  });

  it.each([
    ['a test asked for again with the same note', (repository: ReturnType<typeof github>) => {
      repository.unlabel(2858, 'awaiting-test');
      repository.label(2858, 'awaiting-test');
    }, 'rejected', 409],
    ['a later verdict', (repository: ReturnType<typeof github>) => {
      repository.say(2858, '**Dan approved this test.**\n\n<!-- jarvis-test-verdict:later -->', 'jarvis-app[bot]');
    }, 'rejected', 409],
    ['a newer merge under the same note', deliverAgain, 'pending', 502],
  ])('leaves %s alone', async (_name, change, status, code) => {
    const { repository, verdicts, send, sweep, body } = await loseFirstCommentResponse();
    change(repository);
    const labels = [...repository.issues.get(2858)!.labels];
    await sweep();
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual([status]);
    expect((await send(2858, body)).statusCode).toBe(code);
    expect(repository.issues.get(2858)!.labels).toEqual(labels);
  });

  it('finishes a posted verdict when rework has only opened a draft pull request', async () => {
    const { repository, send, sweep, body } = await loseFirstCommentResponse();
    repository.openPulls.push(
      { number: 2999, title: 'Rework (Refs #2858)', body: null, url: 'https://github.com/dan/app/pull/2999', draft: true });
    await sweep();
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.issues.get(2858)!.labels).toContain('test-failed');
  });

  it('never says nothing was saved once the verdict may be committed', async () => {
    const { repository, verdicts, item, send } = await factory(synapse());
    const body = request((await item(2858)).test!.revision);
    const claim = verdicts.store.claim;
    vi.spyOn(verdicts.store, 'claim').mockImplementationOnce(async (record) => {
      await claim(record);
      throw new Error('connection lost after commit');
    });
    const lost = await send(2858, body);
    expect(lost.statusCode).toBe(502);
    expect(lost.json()).toMatchObject({ code: 'unconfirmed' });
    vi.spyOn(verdicts.store, 'get').mockRejectedValueOnce(new Error('database away'));
    expect((await send(2858, body)).statusCode).toBe(502);
    expect(repository.writes).toEqual([]);
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.issues.get(2858)!.labels).toContain('test-failed');
  });

  it('says nothing was saved when GitHub refused before anything was written', async () => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision);
    repository.failures.removeClaim = new GitHubIssueRequestError(403);
    const refused = await send(2858, body);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ code: 'unavailable' });
    expect(verdicts.rows.size).toBe(0);
    delete repository.failures.removeClaim;
    expect((await send(2858, body)).statusCode).toBe(200);
  });

  it('gives a retry that arrives while the send still runs its answer, and keeps the next approval moving', async () => {
    const repository = synapse();
    repository.add(1, ['awaiting-test']);
    repository.say(1, 'Try: Open it.');
    const { item, send, read } = await factory(repository);
    const body = request((await item(2858)).test!.revision);
    const next = request((await item(1)).test!.revision, { verdict: 'approved', reasons: [] });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    const createComment = repository.client.createComment;
    repository.client.createComment = async (...args) => {
      if (args[1] === 2858) {
        held = true;
        await slow;
      }
      return createComment(...args);
    };
    const boardReads = vi.spyOn(repository.reader, 'read');

    const first = send(2858, body).then((response) => response);
    await vi.waitFor(() => expect(held).toBe(true));
    const reads = boardReads.mock.calls.length;
    const retry = send(2858, body).then((response) => response);
    expect((await send(2858, { ...body, reasons: ['crashes'] })).json()).toMatchObject({ code: 'conflict' });
    expect(boardReads).toHaveBeenCalledTimes(reads);
    expect((await send(1, next)).statusCode).toBe(200);
    release();
    const answers = await Promise.all([first, retry]);

    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200]);
    expect(answers[1]!.json()).toEqual(answers[0]!.json());
    expect(repository.writes.filter((write) => write.startsWith('comment'))).toEqual(['comment #1', 'comment #2858']);
    expect((await read()).items.filter((entry) => entry.awaitingTest)).toEqual([]);
  });

  it('confirms two approvals once each while events keep arriving, and Windows and iPhone then agree', async () => {
    const repository = synapse();
    repository.add(1, ['awaiting-test']);
    repository.say(1, 'Try: Open it.');
    const { item, send, read } = await factory(repository);
    const approval = async (number: number) =>
      request((await item(number)).test!.revision, { verdict: 'approved', reasons: [] });
    const [first, second] = [await approval(2858), await approval(1)];
    // A GitHub event arrives during every board read from here on.
    const boardRead = repository.reader.read.bind(repository.reader);
    let busy = true;
    const reads = vi.fn(async (...args: Parameters<FactoryBoardReader['read']>) => {
      const found = await boardRead(...args);
      if (busy) apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
      return found;
    });
    repository.reader.read = reads;

    // The answer to one is lost, so it is sent again while the other is sent.
    repository.failures.commentResponse = new Error('socket hang up');
    expect((await send(2858, first)).statusCode).toBe(502);
    delete repository.failures.commentResponse;
    reads.mockClear();
    const answers = await Promise.all([send(2858, first), send(1, second)]);
    expect(answers.map((answer) => [answer.statusCode, answer.json().issue, answer.json().requestId])).toEqual(
      [[200, 2858, first.requestId], [200, 1, second.requestId]]);
    // One read for each approval, however many events arrive.
    expect(reads.mock.calls.length).toBeLessThanOrEqual(2);
    for (const number of [1, 2858]) {
      expect(repository.issues.get(number)!.labels).toContain('test-approved');
      expect(repository.issues.get(number)!.labels).not.toContain('awaiting-test');
      expect(repository.writes.filter((write) => write === `comment #${number}`)).toHaveLength(1);
    }
    const windows = await read('&include=tests');
    const phone = await read();
    for (const view of [windows, phone]) {
      expect(view.stale).toBe(true);
      expect(view.counts.awaitingTest).toBe(0);
      expect(view.items.map((entry) => [entry.stale, entry.headline.startsWith('Approved')])).toEqual(
        [[false, true], [false, true]]);
    }
    expect(phone.items.map((entry) => entry.testVerdict)).toEqual(['approved', 'approved']);

    busy = false;
    repository.say(1, 'Try: Open it again.');
    repository.label(1, 'awaiting-test');
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    for (const view of [await read('&include=tests'), await read()]) {
      expect(view.stale).toBe(false);
      expect(view.items.find((entry) => entry.issue.number === 1)).toMatchObject({ awaitingTest: true });
    }
    expect(await item(1)).toMatchObject({ test: { try: 'Open it again.' } });
  });

  it('refuses a test that was delivered again while it was being read', async () => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    const boardRead = repository.reader.read.bind(repository.reader);
    let release: (() => void) | undefined;
    repository.reader.read = async (...args) => {
      const found = await boardRead(...args);
      // What the first read found, kept back until the newer delivery has been announced.
      const source = { issues: found.issues, pullRequests: [...found.pullRequests] };
      if (!release) await new Promise<void>((resolve) => { release = resolve; });
      return source;
    };
    const answer = send(2858, body).then((response) => response);
    await vi.waitFor(() => expect(release).toBeDefined());
    deliverAgain(repository);
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    release!();
    expect((await answer).json()).toMatchObject({ code: 'stale' });
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((saved) => saved.status)).toEqual(['rejected']);
    expect((await item(2858)).test!.revision).not.toBe(body.revision);
  });

  it.each([
    ['during the second read', 'read', 409, 'rejected'],
    ['just after the second read', 'timeline', 502, 'pending'],
  ])('never approves a build delivered %s', async (_when, moment, status, saved) => {
    const { repository, item, send, sweep, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { note });
    // Something merged since the test was asked for, so it is read a second time, while CI keeps reporting.
    documentationFollowUp(repository);
    onBoardRead(repository, (read) => {
      if (read === 1) apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
      if (read === 2 && moment === 'read') deliverAgain(repository);
    });
    const timelineRead = repository.client.readTimeline!.bind(repository.client);
    let timelines = 0;
    repository.client.readTimeline = async (...args) => {
      // The answer's own reading of the test, the attempt, its second check of the test, then the attempt again.
      if (++timelines === 4 && moment === 'timeline') deliverAgain(repository);
      return timelineRead(...args);
    };

    expect((await send(2858, body)).statusCode).toBe(status);
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((row) => [row.status, row.note])).toEqual([[saved, note]]);
    if (saved === 'pending') await sweep();
    expect((await send(2858, body)).json()).toMatchObject({ code: 'stale' });
    expect(repository.writes).toEqual([]);
    expect(repository.issues.get(2858)!.labels).toContain('awaiting-test');
  });

  it.each([
    ['while the test is first read', 'board'],
    ['after that check, before anything is written', 'timeline'],
  ])('writes nothing when the delivering pull request is edited to no longer refer to the issue %s', async (_when, moment) => {
    const { repository, item, send, verdicts } = await factory(synapse());
    deliverAgain(repository);
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    const unrefer = () => repository.mergedPulls.set(2950, { ...repository.mergedPulls.get(2950)!, refsIssues: [] });
    if (moment === 'board') onBoardRead(repository, unrefer);
    else {
      const timelineRead = repository.client.readTimeline!.bind(repository.client);
      let timelines = 0;
      repository.client.readTimeline = async (...args) => {
        const found = await timelineRead(...args);
        // The answer's own reading of the test, then the attempt's before it writes.
        if (++timelines === 2) unrefer();
        return found;
      };
    }
    const answer = await send(2858, body);
    expect([answer.statusCode, answer.json()]).toEqual([409, expect.objectContaining({ code: 'stale' })]);
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected']);
    expect(repository.issues.get(2858)!.labels).toContain('awaiting-test');
    // What is offered next is the test without that delivery, so it can be answered.
    const offered = (await item(2858)).test!.revision;
    expect(offered).not.toBe(body.revision);
    expect((await send(2858, request(offered, { verdict: 'approved', reasons: [] }))).statusCode).toBe(200);
  });

  it('asks only for the delivering pull request itself before it writes', async () => {
    const repository = synapse();
    deliverAgain(repository);
    const requests = productionPullReads(repository);
    const { item, send } = await factory(repository, tellingStore(() => { requests.length = 0; }));
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    expect((await send(2858, body)).statusCode).toBe(200);
    // No checks, commit status, branch rules or reviews: nothing to wait for between the reading and the write.
    expect(requests).toEqual(['/pulls/2950']);
  });

  it.each([
    ['the delivery stops referring to the issue', 'approved', (repository: ReturnType<typeof github>) => {
      repository.mergedPulls.set(2950, { ...repository.mergedPulls.get(2950)!, refsIssues: [] });
    }],
    ['the test is asked for again', 'approved', contradictions['a new test request']!],
    ['the test note is replaced', 'approved', contradictions['a new test note']!],
    ['the test is asked for again under a failed verdict', 'failed', contradictions['a new test request']!],
  ])('writes nothing when %s while the last reads are under way', async (_what, verdict, change) => {
    const repository = synapse();
    deliverAgain(repository);
    let saved = false;
    productionPullReads(repository, (path) => {
      if (!saved || path !== '/pulls/2950') return;
      saved = false;
      change(repository);
    });
    // A timeline is the longer read, so it answers after the pull request was asked for.
    const timelineRead = repository.client.readTimeline!.bind(repository.client);
    repository.client.readTimeline = async (...args) => {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return timelineRead(...args);
    };
    const { item, send, verdicts } = await factory(repository, tellingStore(() => { saved = true; }));
    const body = request((await item(2858)).test!.revision, verdict === 'approved' ? { verdict, reasons: [] } : {});
    const answer = await send(2858, body);
    expect([answer.statusCode, answer.json()]).toEqual([409, expect.objectContaining({ code: 'stale' })]);
    expect(repository.writes).toEqual([]);
    expect(repository.issues.get(2858)!.labels).toEqual(expect.arrayContaining(['awaiting-test', 'CopilotLocal']));
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected']);
  });

  it.each([
    ['GitHub fails', () => new Response('{}', { status: 500 })],
    ['GitHub answers with another pull request', () => Response.json({
      number: 1, body: null, draft: false, html_url: 'https://github.com/dan/app/pull/1',
    })],
  ])('saves nothing and asks once when %s on the last read, and approves the next send', async (_what, broken) => {
    const repository = synapse();
    deliverAgain(repository);
    let failing = false;
    let saved = false;
    const requests = productionPullReads(repository, () => failing && saved ? broken() : undefined);
    const { item, send, verdicts } = await factory(repository, tellingStore(() => { saved = true; requests.length = 0; }));
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    failing = true;
    expect((await send(2858, body)).statusCode).toBe(503);
    expect(requests).toEqual(['/pulls/2950']);
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()]).toEqual([]);
    failing = false;
    saved = false;
    expect((await send(2858, body)).statusCode).toBe(200);
  });

  it('still approves when only documentation merged since the test was asked for, reading it once more', async () => {
    const { repository, item, send } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    documentationFollowUp(repository);
    const reads = vi.spyOn(repository.reader, 'read');
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(repository.issues.get(2858)!.labels).toContain('test-approved');
  });

  it('never finishes an unconfirmed approval on a build delivered while it is checked again', async () => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    repository.failures.commentResponse = new Error('socket hang up');
    expect((await send(2858, body)).statusCode).toBe(502);
    delete repository.failures.commentResponse;
    const labels = [...repository.issues.get(2858)!.labels];
    // The redelivery lands after the check has read the delivery, while it reads the note, before any webhook.
    const timelineRead = repository.client.readTimeline!.bind(repository.client);
    let timelines = 0;
    repository.client.readTimeline = async (...args) => {
      if (++timelines === 2) deliverAgain(repository);
      return timelineRead(...args);
    };
    for (let attempt = 0; attempt < 2; attempt += 1) expect((await send(2858, body)).statusCode).toBe(502);
    expect(repository.issues.get(2858)!.labels).toEqual(labels);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['pending']);
  });

  it.each([
    ['first', 1, 503, []],
    ['second', 2, 502, ['pending']],
  ])('approves nothing when the %s read of the test fails, and finishes later', async (_which, failing, status, rows) => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision);
    documentationFollowUp(repository);
    onBoardRead(repository, (read) => { if (read === failing) throw new Error('GitHub is down'); });
    expect((await send(2858, body)).statusCode).toBe(status);
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(rows);
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.writes.filter((write) => write.startsWith('comment'))).toHaveLength(1);
  });

  it.each(Object.keys(contradictions).flatMap((change) =>
    ['submission', 'identical retry', 'recovery'].map((how) => [change, how])))(
    'writes nothing when %s shows while a %s reads the test again', async (change, how) => {
      const { repository, item, send, sweep, verdicts } = await factory(synapse());
      const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
      if (how !== 'submission') {
        repository.failures.createComment = new Error('socket hang up');
        expect((await send(2858, body)).statusCode).toBe(502);
        delete repository.failures.createComment;
      }
      documentationFollowUp(repository);
      // After the timeline has been read once, during the reading of the test that follows it.
      onBoardRead(repository, (read) => { if (read === (how === 'submission' ? 2 : 1)) contradictions[change]!(repository); });

      if (how === 'recovery') await sweep();
      else expect((await send(2858, body)).json()).toMatchObject({ code: 'stale' });
      expect(repository.writes).toEqual([]);
      expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected']);
    });

  it.each([
    ['pull request', 'readPullRequest', 'kept'],
    ['pull request', 'readPullRequest', 'applied again'],
    ['changed files', 'readPullFiles', 'kept'],
    ['changed files', 'readPullFiles', 'applied again'],
  ] as const)(
    'approves nothing while a redelivery’s %s cannot be read (%s), with the test label %s', async (_what, read, label) => {
      const { repository, item, send, sweep, verdicts } = await factory(synapse());
      const body = request((await item(2858)).test!.revision, { note });
      mergeBesideTheDraft(repository);
      if (label === 'applied again') contradictions['a new test request']!(repository);
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      const answered = repository.reader[read]!;
      repository.reader[read] = (async (repo: string, token: string, number: number) => {
        if (number === 2950) throw new Error('rate limited');
        return answered(repo, token, number);
      }) as never;

      // Asked for again since he read it, it is another test, but nothing is refused until that can be told.
      const again = label === 'applied again';
      expect((await send(2858, body)).statusCode).toBe(again ? 503 : 502);
      if (!again) await sweep();
      expect(repository.writes).toEqual([]);
      expect(repository.issues.get(2858)!.labels).toContain('awaiting-test');
      expect([...verdicts.rows.values()].map((row) => [row.status, row.note])).toEqual(again ? [] : [['pending', note]]);

      repository.reader[read] = answered as never;
      expect((await send(2858, body)).json()).toMatchObject({ code: 'stale' });
      expect(repository.writes).toEqual([]);
    });

  it.each([
    ['refuses the old build', mergeBesideTheDraft, 2950, 409],
    ['still approves over documentation', documentationFollowUp, 2960, 200],
  ])('%s when GitHub does not say when the pull request merged', async (_what, deliver, number, status) => {
    const { repository, item, send } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    deliver(repository);
    const timelineRead = repository.client.readTimeline!.bind(repository.client);
    repository.client.readTimeline = async (...args) => (await timelineRead(...args)).map((entry) =>
      entry.type === 'pull' && entry.url.endsWith(`/${number}`) ? { type: 'pull', url: entry.url, text: entry.text } : entry);

    expect((await send(2858, body)).statusCode).toBe(status);
    expect(repository.writes.length > 0).toBe(status === 200);
  });

  it('writes nothing once its ownership has run out before the first write, and finishes later', async () => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { note });
    documentationFollowUp(repository);
    onBoardRead(repository, (read) => {
      if (read === 2) vi.spyOn(Date, 'now').mockImplementation(() => realNow() + pastOwnership);
    });

    expect((await send(2858, body)).statusCode).toBe(502);
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((row) => [row.status, row.attempts])).toEqual([['pending', 1]]);
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.writes.filter((write) => write.startsWith('comment'))).toEqual(['comment #2858']);
  });

  it.each([
    // Held on the attempt's second reading of the issue, after it found nothing posted: the reproduced double comment.
    ['before the first write', 'readIssue', 3],
    // Held on a write that follows the comment.
    ['between two writes', 'ensureLabel', 1],
  ] as const)('lets recovery take over a slow attempt %s, which then writes and records nothing', async (_when, held, call) => {
    const { repository, item, send, sweep, verdicts, logged } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { note });
    documentationFollowUp(repository);
    const answered = repository.client[held]!.bind(repository.client) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    let release: (() => void) | undefined;
    repository.client[held] = (async (...args: unknown[]) => {
      const slow = ++calls === call;
      const found = await answered(...args);
      if (slow) await new Promise<void>((resolve) => { release = resolve; });
      return found;
    }) as never;

    const attempt = send(2858, body).then((response) => response);
    await vi.waitFor(() => expect(release).toBeDefined());
    await sweep(pastOwnership);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['done']);
    const writes = ['remove CopilotLocal #2858', 'comment #2858', 'add test-failed #2858', 'remove awaiting-test #2858'];
    expect(repository.writes).toEqual(writes);
    release!();

    expect((await attempt).statusCode).toBe(502);
    expect(repository.writes).toEqual(writes);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['done']);
    expect((await send(2858, body)).statusCode).toBe(200);
    expect(repository.writes).toEqual(writes);
    expect(repository.comments.get(2858)!.filter((entry) => entry.body.includes(note))).toEqual([]);
    expect(logged.filter((line) => line.includes(note))).toEqual([]);
  });

  it('never writes an answer once a newer one was saved for the issue', async () => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const older = request((await item(2858)).test!.revision, { note });
    repository.failures.createComment = new Error('socket hang up');
    expect((await send(2858, older)).statusCode).toBe(502);
    deliverAgain(repository);
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    const newer = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    expect((await send(2858, newer)).statusCode).toBe(502);
    delete repository.failures.createComment;

    // The older answer released the claim before its comment failed; it writes nothing more.
    expect((await send(2858, older)).json()).toMatchObject({ code: 'stale' });
    expect(repository.writes).toEqual(['remove CopilotLocal #2858']);
    expect((await send(2858, newer)).statusCode).toBe(200);
    expect(repository.writes.filter((write) => write.startsWith('comment'))).toEqual(['comment #2858']);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected', 'done']);
  });

  const paths = ['submission', 'identical retry', 'recovery'] as const;
  /** Saves the answer and, for a retry or recovery, leaves it pending with nothing written. Returns how it is taken up. */
  async function answerThrough(context: Awaited<ReturnType<typeof factory>>, how: typeof paths[number], change: () => void) {
    const { repository, item, send, sweep } = context;
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    if (how !== 'submission') {
      repository.failures.createComment = new Error('socket hang up');
      expect((await send(2858, body)).statusCode).toBe(502);
      delete repository.failures.createComment;
    }
    change();
    if (how === 'recovery') await sweep();
    return { body, status: how === 'recovery' ? null : (await send(2858, body)).statusCode };
  }

  it.each(paths)('approves nothing over a redelivery that GitHub times nowhere, on %s', async (how) => {
    const context = await factory(synapse());
    const { repository, verdicts } = context;
    const { status } = await answerThrough(context, how, () => {
      mergeBesideTheDraft(repository);
      forgetMergeTime(repository, 2950);
    });
    if (status !== null) expect(status).toBe(502);
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['pending']);
  });

  it.each(paths)('approves over documentation that GitHub times nowhere, on %s', async (how) => {
    const context = await factory(synapse());
    const { repository, verdicts } = context;
    await answerThrough(context, how, () => {
      documentationFollowUp(repository);
      forgetMergeTime(repository, 2960);
    });
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['done']);
    expect(repository.issues.get(2858)!.labels).toContain('test-approved');
  });

  it('approves nothing over a closing merge that cannot be placed after an earlier one', async () => {
    const repository = synapse();
    mergeBesideTheDraft(repository);
    const earlier = {
      ...repository.mergedPulls.get(2950)!, linkedIssues: [2858], refsIssues: [],
      mergedAt: new Date(Date.now() - 3_600_000).toISOString(),
    };
    repository.mergedPulls.set(2950, earlier);
    repository.deploys.answered = true;
    const { item, send } = await factory(repository);
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    repository.mergedPulls.set(2951, {
      ...earlier, number: 2951, url: 'https://github.com/dan/app/pull/2951', mergeSha: 'e'.repeat(40),
    });
    forgetMergeTime(repository, 2951);

    expect((await send(2858, body)).statusCode).toBe(502);
    expect(repository.writes).toEqual([]);
  });

  it.each(paths)('approves nothing once an open documentation pull request gained code and merged, on %s', async (how) => {
    const context = await factory(synapse());
    const { repository, verdicts } = context;
    const { status } = await answerThrough(context, how, () => documentationGainsCode(repository));
    if (status !== null) expect(status).toBe(409);
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected']);
  });

  it.each(Object.keys(contradictions))(
    'writes nothing when %s shows in the same second, before the timeline is first read', async (change) => {
      const { repository, item, send, verdicts } = await factory(synapse());
      const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
      const claim = verdicts.store.claim.bind(verdicts.store);
      verdicts.store.claim = async (record) => {
        const outcome = await claim(record);
        contradictions[change]!(repository);
        return outcome;
      };

      expect((await send(2858, body)).json()).toMatchObject({ code: 'stale' });
      expect(repository.writes).toEqual([]);
      expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected']);
    });

  it.each([
    ['by the event it was accepted on', false],
    ['by its second, on a row saved before events were kept', true],
  ])('recovery tells a request made again in the same second %s', async (_how, legacy) => {
    const context = await factory(synapse());
    const { repository, verdicts } = context;
    await answerThrough(context, 'recovery', () => {
      if (legacy) for (const [id, row] of verdicts.rows) verdicts.rows.set(id, { ...row, asked: null });
      contradictions['a new test request']!(repository);
    });
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected']);
  });

  it('approves a test asked for again in the same second it was answered', async () => {
    const { repository, item, send } = await factory(synapse());
    contradictions['a new test request']!(repository);
    const body = request((await item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
    expect((await send(2858, body)).statusCode).toBe(200);
  });

  it.each(['a new test request', 'another verdict'])(
    'keeps refusing a request after %s showed during its second read, also after a restart', async (change) => {
      const first = await factory(synapse());
      const { repository, verdicts } = first;
      const body = request((await first.item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
      documentationFollowUp(repository);
      onBoardRead(repository, (read) => { if (read === 2) contradictions[change]!(repository); });
      expect((await first.send(2858, body)).json()).toMatchObject({ code: 'stale' });
      expect((await first.send(2858, body)).json()).toMatchObject({ code: 'stale' });

      const restarted = await factory(repository, verdicts);
      expect((await restarted.send(2858, body)).json()).toMatchObject({ code: 'stale' });
      expect((await restarted.send(2858, { ...body, verdict: 'failed', reasons: ['crashes'] })).json())
        .toMatchObject({ code: 'conflict' });
      expect(repository.writes).toEqual([]);
      expect(repository.issues.get(2858)!.labels).toContain('awaiting-test');

      // The test as it now stands is answered with a new request.
      const fresh = request((await restarted.item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
      expect((await restarted.send(2858, fresh)).statusCode).toBe(200);
      expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected', 'done']);
    });

  it.each(['submission', 'recovery'] as const)(
    'never records a %s once a newer answer was saved just before its completion', async (how) => {
      const context = await factory(synapse());
      const { repository, send, verdicts } = context;
      const complete = verdicts.store.complete.bind(verdicts.store);
      let newer: string | undefined;
      verdicts.store.complete = async (requestId, owner) => {
        if (!newer) {
          newer = crypto.randomUUID();
          await verdicts.store.claim({
            ...verdicts.rows.get(requestId)!, requestId: newer, revision: 'n'.repeat(32), verdict: 'failed', reasons: ['crashes'],
          });
        }
        return complete(requestId, owner);
      };
      const { body, status } = await answerThrough(context, how, () => {});
      if (status !== null) expect(status).toBe(502);
      expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['pending', 'pending']);
      const writes = [...repository.writes];

      expect((await send(2858, body)).json()).toMatchObject({ code: 'stale' });
      expect(repository.writes).toEqual(writes);
      expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['rejected', 'pending']);
    });

  it.each(paths)('writes nothing on a test put up again after he read it, on %s', async (how) => {
    const { repository, item, send, sweep, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { note });
    if (how !== 'submission') {
      repository.failures.removeClaim = new Error('socket hang up');
      expect((await send(2858, body)).statusCode).toBe(502);
      delete repository.failures.removeClaim;
    }
    putUpAgain(repository);
    if (how === 'recovery') await sweep();
    else expect((await send(2858, body)).json()).toMatchObject({ code: 'stale' });

    expect(repository.writes).toEqual([]);
    expect(repository.issues.get(2858)!.labels).toEqual(expect.arrayContaining(['CopilotLocal', 'awaiting-test']));
    // Only an answer that was already saved keeps its note.
    expect([...verdicts.rows.values()].map((row) => [row.status, row.note]))
      .toEqual([['rejected', how === 'submission' ? null : note]]);
    expect((await item(2858)).test!.revision).not.toBe(body.revision);
  });

  it('keeps one revision through activity that is not another test', async () => {
    const { repository, item } = await factory(synapse());
    const { revision } = (await item(2858)).test!;
    repository.say(2858, 'Still looking.', 'someone-else');
    repository.label(2858, 'P0');
    repository.unlabel(2858, 'area:chat');
    documentationFollowUp(repository);
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    expect((await item(2858)).test!.revision).toBe(revision);
  });

  it.each(['the test label is gone', 'the note changed', 'another build was delivered'] as const)(
    'keeps a request refused before it was saved refused, also after a restart, when %s', async (why) => {
      const first = await factory(synapse());
      const { repository, verdicts } = first;
      const body = request((await first.item(2858)).test!.revision, { note });
      if (why === 'the test label is gone') repository.unlabel(2858, 'awaiting-test');
      else if (why === 'the note changed') contradictions['a new test note']!(repository);
      else deliverAgain(repository);
      expect((await first.send(2858, body)).json()).toMatchObject({ code: 'stale' });
      expect([...verdicts.rows.values()].map((row) => [row.status, row.note, row.reasons])).toEqual([['rejected', null, []]]);

      repository.label(2858, 'awaiting-test');
      const restarted = await factory(repository, verdicts);
      const retries = await Promise.all([restarted.send(2858, body), restarted.send(2858, body)]);
      expect(retries.map((response) => response.statusCode)).toEqual([409, 409]);
      expect(repository.writes).toEqual([]);
      expect([...first.logged, ...restarted.logged].filter((line) => line.includes(note))).toEqual([]);
    });

  it('keeps the second device refused when the first device’s answer comes to nothing', async () => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const { revision } = (await item(2858)).test!;
    const [first, second] = [0, 1].map(() => request(revision, { verdict: 'approved', reasons: [] }));
    const createComment = repository.client.createComment.bind(repository.client);
    let release: (() => void) | undefined;
    repository.client.createComment = async (...args) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return createComment(...args);
    };
    repository.failures.createComment = new GitHubIssueRequestError(403);

    const waiting = send(2858, first!).then((response) => response);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect((await send(2858, second!)).json()).toMatchObject({ code: 'conflict' });
    release!();
    expect((await waiting).statusCode).toBe(503);
    delete repository.failures.createComment;
    repository.client.createComment = createComment;

    expect((await send(2858, second!)).statusCode).toBe(409);
    expect((await send(2858, first!)).statusCode).toBe(200);
    expect(repository.writes.filter((write) => write.startsWith('comment'))).toEqual(['comment #2858']);
    expect([...verdicts.rows.values()].map((row) => row.status).sort()).toEqual(['done', 'rejected']);
  });

  it('saves and refuses nothing while the test cannot be read', async () => {
    const { repository, item, send, verdicts } = await factory(synapse());
    const body = request((await item(2858)).test!.revision, { note });
    const timelineRead = repository.client.readTimeline!.bind(repository.client);
    repository.client.readTimeline = async () => { throw new Error('rate limited'); };
    expect((await send(2858, body)).statusCode).toBe(503);
    expect(verdicts.rows.size).toBe(0);
    repository.client.readTimeline = timelineRead;
    expect((await send(2858, body)).statusCode).toBe(200);
  });

  it.each(paths)('approves nothing over a closing merge with no commit, on %s', async (how) => {
    const context = await factory(synapse());
    const { repository, send, verdicts } = context;
    repository.deploys.answered = true;
    // Old enough to count as deployed once it is read.
    const mergedAt = new Date(Date.now() - 3_600_000).toISOString();
    const { body, status } = await answerThrough(context, how, () => merge(repository, 2951, 'closing', { mergeSha: null, mergedAt }));
    if (status !== null) expect(status).toBe(502);
    expect(repository.writes).toEqual([]);
    expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['pending']);

    // Once GitHub names the commit, it is another delivery than the one he read.
    merge(repository, 2951, 'closing', { mergedAt });
    expect((await send(2858, body)).statusCode).toBe(409);
    expect(repository.writes).toEqual([]);
  });

  it.each([['referring', 'referring', 2941], ['closing', 'closing', 2961], ['closing', 'referring', 2941]] as const)(
    'approves nothing once a %s and a %s merge share a second', async (first, second, number) => {
      const repository = synapse();
      repository.deploys.answered = true;
      const mergedAt = new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d{3}Z$/u, 'Z');
      merge(repository, 2950, first, { mergedAt });
      const before = await factory(repository);
      const body = request((await before.item(2858)).test!.revision, { verdict: 'approved', reasons: [] });
      // Numbered so that picking by number or by reading order would keep the one he saw.
      merge(repository, number, second, { mergedAt, mergeSha: 'e'.repeat(40) });
      // A restarted service has no memory of which of them it saw first.
      const { item, send } = await factory(repository, before.verdicts);

      expect((await send(2858, body)).statusCode).toBe(409);
      expect(repository.writes).toEqual([]);
      // Read with both of them, the test can be answered.
      const both = (await item(2858)).test!.revision;
      expect(both).not.toBe(body.revision);
      expect((await send(2858, request(both, { verdict: 'approved', reasons: [] }))).statusCode).toBe(200);
    });

  it('asks a client holding a revision from the previous release to read the test again', async () => {
    const { repository, item, send } = await factory(synapse());
    const { revision } = (await item(2858)).test!;
    const before = previousRevision();
    expect(testBuildOf(before)).toBe(testBuildOf(revision));
    expect(before).not.toBe(revision);
    expect((await send(2858, request(before))).json()).toMatchObject({ code: 'stale' });
    expect(repository.writes).toEqual([]);
    expect((await send(2858, request(revision))).statusCode).toBe(200);
  });

  it.each([
    ['finishes', () => {}, 'done'],
    ['gives up on a build delivered since', deliverAgain, 'rejected'],
    ['gives up once another pull request carries the test', replacePullRequest, 'rejected'],
  ].flatMap(([what, change, status]) => ['identical retry', 'recovery'].map((how) => [what, how, change, status] as const)))(
    '%s an answer the previous release left pending, on %s', async (_what, how, change, status) => {
      const { repository, item, send, sweep, verdicts } = await factory(synapse());
      const body = await savedByThePreviousRelease(verdicts);
      (change as typeof replacePullRequest)(repository);
      if (how === 'recovery') await sweep();
      else expect((await send(2858, body)).statusCode).toBe(status === 'done' ? 200 : 409);

      expect([...verdicts.rows.values()].map((row) => [row.status, row.note])).toEqual([[status, note]]);
      if (status === 'done') {
        expect(repository.writes.filter((write) => write.startsWith('comment'))).toEqual(['comment #2858']);
        return;
      }
      expect(repository.writes).toEqual([]);
      // Nothing of the old answer shows on the test that replaced it.
      const offered = await item(2858);
      expect(offered).toMatchObject({ awaitingTest: true });
      expect(offered).not.toHaveProperty('testVerdict');
      expect(offered).not.toHaveProperty('testFeedback');
    });

  it.each([['before the comment', 'createComment'], ['after the comment', 'commentResponse']] as const)(
    'finishes an answer of the previous release that stopped %s', async (_when, failure) => {
      const { repository, send, sweep, verdicts } = await factory(synapse());
      const body = await savedByThePreviousRelease(verdicts);
      repository.failures[failure] = new Error('socket hang up');
      expect((await send(2858, body)).statusCode).toBe(502);
      delete repository.failures[failure];
      await sweep();

      expect([...verdicts.rows.values()].map((row) => row.status)).toEqual(['done']);
      expect(repository.writes.filter((write) => write.startsWith('comment'))).toEqual(['comment #2858']);
      expect(repository.issues.get(2858)!.labels).toContain('test-failed');
      expect(repository.issues.get(2858)!.labels).not.toContain('CopilotLocal');
    });

  it('reads each test timeline once for a cold overview, and only what changed after', async () => {
    const repository = github();
    for (let number = 1; number <= 16; number += 1) {
      repository.add(number, ['awaiting-test']);
      repository.say(number, 'Try: Open it.');
    }
    const timelines = vi.spyOn(repository.client, 'readTimeline');
    const searches = vi.spyOn(repository.reader, 'issuePullRequests');
    const { read } = await factory(repository);

    await Promise.all([read(), read(), read()]);
    expect([timelines.mock.calls.length, searches.mock.calls.length]).toEqual([16, 0]);
    await read();
    expect(timelines).toHaveBeenCalledTimes(16);
    repository.say(3, 'Another look.');
    apps[0]!.publishFactoryBoardChange('2', 'github_webhook');
    await read();
    expect([timelines.mock.calls.length, searches.mock.calls.length]).toEqual([17, 0]);
  });

  it('marks a test it cannot read as stale, and returns it with its delivery once it can', async () => {
    const repository = synapse();
    repository.deploys.answered = true;
    merge(repository, 2950, 'referring');
    const timelineRead = repository.client.readTimeline!.bind(repository.client);
    let down = true;
    const reads = vi.fn(async (...args: Parameters<typeof timelineRead>) => {
      if (down) throw new Error('rate limited');
      return timelineRead(...args);
    });
    repository.client.readTimeline = reads;
    // Installed before the service is built, which keeps the clock it is given.
    let later = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + later);
    const { item } = await factory(repository);

    const unread = await item(2858);
    expect(unread).toMatchObject({ awaitingTest: true, stale: true });
    expect(unread).not.toHaveProperty('test');
    await item(2858);
    expect(reads).toHaveBeenCalledTimes(1);

    down = false;
    later = 11_000;
    const recovered = await item(2858);
    expect(recovered.stale).toBe(false);
    expect(reads).toHaveBeenCalledTimes(2);
    // The same test as a service that never failed to read it offers.
    expect(recovered.test!.revision).toBe((await (await factory(repository)).item(2858)).test!.revision);
  });

  it('keeps the same ownership rules in memory as in SQL', async () => {
    await checkVerdictOwnership(createMemoryTestVerdictStore().store, (issue, change = {}) => ({
      requestId: crypto.randomUUID(), projectId: '2', issue, revision: 'r'.repeat(32), verdict: 'failed', reasons: ['crashes'],
      note, build: '412', fingerprint: 'f'.repeat(64), asked: '', ...change,
    }));
  });

  it('counts a test on every device it needs, only for a reader that asks', async () => {
    const repository = github();
    repository.add(1, ['awaiting-test', 'area:iphone', 'area:watch', 'area:chat']);
    repository.add(2, ['awaiting-test', 'area:watch', 'area:watchos']);
    repository.add(3, ['awaiting-test', 'area:windows']);
    repository.add(4, ['awaiting-test', 'area:chat']);
    repository.add(5, ['awaiting-test'], 'Watch glance');
    repository.add(6, ['CopilotLocal', 'area:iphone', 'area:watch']);
    for (const number of [1, 2, 3, 4, 5]) repository.say(number, 'Try: Open it.');
    const { app, read, send } = await factory(repository);
    const asked = { 'x-jarvis-test-devices': '1' };

    const legacy = await read();
    const shared = await read(undefined, asked);
    expect(legacy.testDevices).toEqual({ iphone: 1, windows: 1, watch: 2, backend: 0, other: 1 });
    expect(shared.testDevices).toEqual({ iphone: 1, windows: 1, watch: 3, backend: 0, other: 1 });
    expect(shared.counts).toEqual(legacy.counts);
    expect(Object.fromEntries(shared.items.map((entry) => [entry.issue.number, entry.testDeviceKeys]))).toEqual({
      1: ['iphone', 'watch'], 2: ['watch'], 3: ['windows'], 4: ['other'], 5: ['watch'], 6: undefined,
    });
    // Each issue is listed once, and nothing else differs, the verdict revision included.
    expect(shared.items.map((entry) => ({ ...entry, testDeviceKeys: undefined }))).toEqual(legacy.items);
    expect(legacy.items.some((entry) => 'testDeviceKeys' in entry)).toBe(false);

    const older = await read('&include=tests', asked);
    expect(older).not.toHaveProperty('testDevices');
    expect(older.items.some((entry) => 'testDeviceKeys' in entry)).toBe(false);

    // A copy of one variant never validates the other.
    const url = '/factory/overview?project=2&include=tests&verdicts=1';
    const headers = { authorization: 'Bearer owner.signed.token' };
    const { etag } = (await app.inject({ method: 'GET', url, headers })).headers;
    const revalidated = await app.inject({ method: 'GET', url, headers: { ...headers, 'if-none-match': String(etag) } });
    const other = await app.inject({ method: 'GET', url, headers: { ...headers, ...asked, 'if-none-match': String(etag) } });
    expect([revalidated.statusCode, other.statusCode]).toEqual([304, 200]);

    const offered = shared.items.find((entry) => entry.issue.number === 1)!;
    const approved = request(offered.test!.revision, { verdict: 'approved', reasons: [] });
    expect((await send(1, approved)).statusCode).toBe(200);
    expect((await read(undefined, asked)).testDevices).toEqual({ iphone: 0, windows: 1, watch: 2, backend: 0, other: 1 });
    expect(repository.writes.filter((write) => write.startsWith('comment'))).toEqual(['comment #1']);
  });

  it('counts tests, stages and failing work before the list is cut', async () => {
    const repository = github();
    for (let number = 1; number <= 150; number += 1) repository.add(number, ['awaiting-test', 'area:windows', 'area:watch']);
    for (let number = 151; number <= 160; number += 1) repository.add(number, ['awaiting-test']);
    for (const [number, checks] of [[201, false], [202, false], [203, true]] as const) {
      repository.add(number, ['CopilotLocal']);
      repository.openPulls.push({
        number: number + 100, body: checks ? `Refs #${number}` : `Fixes #${number}`,
        url: `https://github.com/dan/app/pull/${number + 100}`, draft: false,
      });
    }
    repository.add(204, ['test-failed']);
    repository.add(205, ['awaiting-test', 'area:chat', 'area:ios']);
    repository.add(206, ['awaiting-test', 'area:watchos']);
    const agents = [201, 202, 203].map((number) => ({
      id: String(number), projectId: '2', issueNumber: number, state: 'Running', agent: 'codex', activity: null, attemptCount: 1,
      branch: null, pullRequest: null, priority: 0, createdAt: new Date().toISOString(), startedAt: null,
    }));
    const { read } = await factory(repository, undefined, agents);
    // Comments are read a bounded number at a time, so the counts never wait for them.
    const overview = await read();
    expect(overview.truncated).toBe(true);
    expect(overview.items).toHaveLength(150);
    expect(overview.counts.awaitingTest).toBe(162);
    expect(overview.testDevices).toEqual({ iphone: 1, windows: 150, watch: 1, backend: 0, other: 10 });
    // What Dan sent back keeps its place in the cut list.
    expect(overview.items.some((entry) => entry.issue.number === 204)).toBe(true);
    expect(overview.workingStages).toEqual({ coding: 0, checks: 3, review: 0, release: 0, other: 0 });
    expect(overview.workingFailing).toEqual({ coding: 0, checks: 0, review: 0, release: 0, other: 0 });
    const shared = await read(undefined, { 'x-jarvis-test-devices': '1' });
    expect(shared.items).toHaveLength(150);
    expect(shared.testDevices).toEqual({ iphone: 1, windows: 150, watch: 151, backend: 0, other: 10 });
  });
});
