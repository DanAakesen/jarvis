import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryEventQueueStore } from '../proactive/events/event-queue.js';
import { githubEvent } from '../proactive/events/producers.js';
import { mapGithubWebhook } from './webhook-mapping.js';
import { createGithubWebhookModule, githubWebhookEvents } from './webhook.js';
import {
  WEBHOOK_FIXTURE_NOW as NOW, WEBHOOK_REPO as REPO, ignoredWebhooks as notQueued, issue, pullRequest,
  queuedWebhooks as queued,
} from './webhook.testkit.js';
import { formatWake } from '../pi/brain/wake.js';

const SECRET = 'test-webhook-secret';
const dan = { login: 'DanAakesen' };
const anna = { login: 'anna' };
const repository = { full_name: REPO, default_branch: 'main' };

async function build() {
  const queue = createMemoryEventQueueStore();
  const seenDeliveries = new Set<string>();
  const results: boolean[] = [];
  const publishBoard = vi.fn();
  const app = Fastify();
  app.decorate('nowEventHub', { publish: vi.fn() } as never);
  app.decorate('projectStore', { list: async () => [{ id: 'project-1', repo: REPO, active: true }] } as never);
  app.decorate('publishFactoryBoardChange', publishBoard as never);
  const module = createGithubWebhookModule({
    deliveryStore: {
      async hasDelivery(id) { return seenDeliveries.has(id); },
      async record({ deliveryId }) {
        if (seenDeliveries.has(deliveryId)) return false;
        seenDeliveries.add(deliveryId);
        return true;
      },
      async recordPullRequest() {},
    },
    getSecret: async () => SECRET,
    isTrackedRepository: (name) => name.toLowerCase() === REPO.toLowerCase(),
    // What the backend does with each mapping: build the event and hand it to the queue.
    onMapping: async (mapping) => {
      const event = githubEvent(mapping, NOW);
      if (event) results.push((await queue.enqueue(event, NOW)).inserted);
    },
  });
  await app.register(module.registerRoutes);
  await app.ready();
  const post = async (event: string, payload: unknown, deliveryId: string) => {
    const body = JSON.stringify(payload);
    const response = await app.inject({
      method: 'POST', url: '/github/webhooks', payload: body,
      headers: {
        'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': deliveryId,
        'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
      },
    });
    return { statusCode: response.statusCode, status: (response.json() as { status?: string }).status };
  };
  return { app, queue, results, post, publishBoard };
}

describe('GitHub webhook signals for the proactive queue', () => {
  it('lets the commit history shown on Releases be read again after a push', async () => {
    const { app, post } = await build();
    const invalidate = vi.fn();
    Object.assign(app, { releaseHistory: { invalidate } });
    await post('push', { repository, ref: 'refs/heads/main', after: 'b'.repeat(40), sender: dan }, 'history-push');
    expect(invalidate).toHaveBeenCalledWith(REPO);
  });

  it('records a deploy, release or TestFlight run that did nothing as having no result, unlike other checks', () => {
    const conclusionOf = (path: string, result: string, name = 'Runner deploy') => mapGithubWebhook('workflow_run', {
      action: 'completed', repository,
      workflow_run: {
        id: 9, name, path, event: 'push', head_branch: 'main', head_sha: 'b'.repeat(40),
        run_number: 1, status: 'completed', conclusion: result, pull_requests: [],
      },
    });
    for (const result of ['skipped', 'neutral', 'stale']) {
      expect(conclusionOf('.github/workflows/runner-deploy.yml', result)).toMatchObject({ conclusion: null });
      expect(conclusionOf('.github/workflows/ios-testflight.yml', result, 'Upload TestFlight build 1'))
        .toMatchObject({ conclusion: null });
      expect(conclusionOf('.github/workflows/publish.yml', result, 'Release')).toMatchObject({ conclusion: null });
      expect(conclusionOf('.github/workflows/ci.yml', result, 'CI')).toMatchObject({ conclusion: 'success' });
    }
    expect(conclusionOf('.github/workflows/deploy.yml', 'startup_failure', 'Deploy'))
      .toMatchObject({ conclusion: 'failure' });
  });

  it('records an upload run under its upload title only when the TestFlight workflow and run number prove it', () => {
    const recorded = (path: string, name: string, title: string, number: number, event = 'workflow_dispatch') => {
      const mapping = mapGithubWebhook('workflow_run', {
        action: 'completed', repository, workflow: { name: 'iOS TestFlight' },
        workflow_run: {
          id: 9, name, display_title: title, path: `.github/workflows/${path}`, event, head_branch: 'main',
          head_sha: 'b'.repeat(40), run_number: number, status: 'completed', conclusion: 'failure', pull_requests: [],
        },
      });
      return mapping?.kind === 'workflow_run' ? mapping.recordedName ?? mapping.name : undefined;
    };
    const upload = 'Upload TestFlight build 387';

    expect(recorded('ios-testflight.yml', 'iOS TestFlight', upload, 387)).toBe(upload);
    expect(recorded('ios-testflight.yml', upload, upload, 387)).toBe(upload);
    // A receipt check, another build's number, another workflow and another trigger prove no upload.
    expect(recorded('ios-testflight.yml', 'iOS TestFlight', 'Check TestFlight build 364', 366)).toBe('iOS TestFlight');
    expect(recorded('ios-testflight.yml', upload, upload, 388)).toBe('iOS TestFlight');
    expect(recorded('ci.yml', upload, upload, 387)).toBe('iOS TestFlight');
    expect(recorded('ios-testflight.yml', upload, upload, 387, 'push')).toBe('iOS TestFlight');
  });

  it('carries only a same-repository GitHub URL as a direct event reference', () => {
    const fixture = queued.issueOpened!.payload;
    const issueValue = fixture.issue as Record<string, unknown>;
    const valid = mapGithubWebhook('issues', {
      ...fixture, issue: { ...issueValue, html_url: `https://github.com/${REPO}/issues/7?tab=details` },
    });
    expect(valid).toMatchObject({ kind: 'issue', url: `https://github.com/${REPO}/issues/7` });
    expect(githubEvent(valid!, NOW)?.detail?.url).toBe(`https://github.com/${REPO}/issues/7`);

    const external = mapGithubWebhook('issues', {
      ...fixture, issue: { ...issueValue, html_url: 'https://evil.example/issue/7' },
    });
    expect(external).not.toHaveProperty('url');
    expect(githubEvent(external!, NOW)?.detail).not.toHaveProperty('url');
  });

  it('preserves comment and review anchors in their source evidence', () => {
    const commentUrl = `https://github.com/${REPO}/issues/42#issuecomment-123`;
    const comment = mapGithubWebhook('issue_comment', {
      action: 'created', repository, sender: anna, issue: issue({ number: 42 }),
      comment: { id: 123, body: 'The exact comment', created_at: NOW.toISOString(), user: anna, html_url: commentUrl },
    });
    expect(comment).toMatchObject({ kind: 'issue_comment', url: commentUrl });
    expect(githubEvent(comment!, NOW)?.detail?.url).toBe(commentUrl);

    const reviewUrl = `https://github.com/${REPO}/pull/21#pullrequestreview-456`;
    const review = mapGithubWebhook('pull_request_review', {
      action: 'submitted', repository, sender: anna, pull_request: pullRequest({ number: 21 }),
      review: {
        id: 456, state: 'commented', submitted_at: NOW.toISOString(), user: anna,
        body: 'The exact review', html_url: reviewUrl,
      },
    });
    expect(review).toMatchObject({ kind: 'pull_request', activity: { reviewUrl } });
    expect(githubEvent(review!, NOW)?.detail?.url).toBe(reviewUrl);
  });

  it.each(Object.entries(queued))('queues %s once, with a stable key and a summary the queue accepts', async (name, fixture) => {
    const { app, queue, results, post } = await build();
    expect(await post(fixture.event, fixture.payload, `${name}-1`)).toEqual({ statusCode: 202, status: 'accepted' });
    const [event] = await queue.claim(NOW, 10, 60_000);
    expect(event).toMatchObject({ source: 'github', kind: fixture.kind, dedupeKey: fixture.dedupeKey, summary: fixture.summary });
    expect(event!.summary.length).toBeLessThanOrEqual(400);

    // The same delivery again, and GitHub redelivering the same payload under a new delivery ID.
    expect(await post(fixture.event, fixture.payload, `${name}-1`)).toEqual({ statusCode: 202, status: 'duplicate' });
    expect(await post(fixture.event, fixture.payload, `${name}-2`)).toEqual({ statusCode: 202, status: 'accepted' });
    expect(results).toEqual([true, false, false]);
    // The first claim still holds its lease, so any second row would show up here.
    expect(await queue.claim(NOW, 10, 60_000)).toEqual([]);
    await app.close();
  });

  it('queues every kind side by side and leaves every other payload out', async () => {
    const { app, queue, results, post } = await build();
    expect(githubEvent(mapGithubWebhook(queued.pullRequestClosed!.event, queued.pullRequestClosed!.payload)!, NOW)?.kind).toBe('pull_request.closed_unmerged');
    for (const [name, fixture] of Object.entries(queued)) await post(fixture.event, fixture.payload, name);
    const before = results.length;
    for (const [index, [, { event, payload }]] of Object.entries(notQueued).entries()) {
      expect((await post(event, payload, `skip-${index}`)).statusCode).toBe(202);
    }
    expect(results).toHaveLength(before);
    expect(results.every(Boolean)).toBe(true);
    const claimed = await queue.claim(NOW, 50, 60_000);
    expect(claimed.map(({ kind }) => kind).sort()).toEqual(Object.values(queued).map(({ kind }) => kind).sort());
    await app.close();
  });

  it('treats a second close of the same issue as a new event but a replay of the first as the same one', async () => {
    const { app, queue, results, post } = await build();
    const closed = (at: string) => ({
      action: 'closed', repository, sender: dan, issue: issue({ state: 'closed', closed_at: at, updated_at: at }),
    });
    await post('issues', closed('2026-11-21T11:00:00Z'), 'close-1');
    await post('issues', closed('2026-11-21T13:00:00Z'), 'close-2');
    await post('issues', closed('2026-11-21T11:00:00Z'), 'close-3');
    expect(results).toEqual([true, true, false]);
    expect(await queue.claim(NOW, 10, 60_000)).toHaveLength(2);
    await app.close();
  });

  it('keeps even an absurd title inside the 400 characters the queue stores, without splitting an emoji', async () => {
    const { app, queue, post } = await build();
    const title = '🔥'.repeat(300);
    await post('issues', { action: 'opened', issue: issue({ title }), repository, sender: { login: 'x'.repeat(200) } }, 'long');
    // One body starts a character later than the other, so one of the two is cut in the middle of an emoji's two UTF-16 units.
    for (const [id, body] of [[77, title], [78, `a${title}`]] as const) {
      await post('issue_comment', {
        action: 'created', issue: issue({ title }), repository, sender: anna,
        comment: { id, body, created_at: '2026-11-21T10:30:00Z', user: anna },
      }, `long-comment-${id}`);
    }
    const claimed = await queue.claim(NOW, 10, 60_000);
    expect(claimed).toHaveLength(3);
    for (const event of claimed) {
      expect(event.summary.length).toBeLessThanOrEqual(400);
      // A lone surrogate is what a cut in the middle of an emoji leaves behind.
      expect(event.summary).not.toMatch(/\p{Cs}/u);
    }
    await app.close();
  });

  it('cleans the branch name of a pull request from a fork before it reaches the wake', async () => {
    const { app, queue, post } = await build();
    // Git allows zero-width, bidirectional and tag characters in a ref name, and anyone can open a pull request from a fork.
    const dirty = 'feat/\u200Bsig\u202Enals\u{E0041}\u{E0042}';
    const fromFork = (action: string, extra: Record<string, unknown> = {}) => ({
      action, repository, sender: dan, pull_request: pullRequest({ head: { ref: dirty, sha: 'b'.repeat(40) }, ...extra }),
    });
    await post('pull_request', fromFork('opened'), 'fork-opened');
    await post('pull_request', {
      ...fromFork('review_requested', { updated_at: '2026-11-21T09:30:00Z' }), requested_reviewer: dan,
    }, 'fork-review');
    const events = await queue.claim(NOW, 10, 60_000);
    expect(events).toHaveLength(2);
    for (const event of events) expect(event.detail.branch).toBe('feat/ sig nals');
    // The line the model reads: no invisible, bidirectional or tag character anywhere in it.
    const lines = formatWake({ runId: 'run-1', now: NOW, timeZone: 'Europe/Copenhagen', events })
      .split('\n');
    for (const event of events) {
      const matches = lines.filter(line => line.startsWith(`- ${event.id} | `));
      expect(matches).toHaveLength(1);
      expect(matches[0]).toContain('feat/ sig nals');
      expect(matches[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    }
    await app.close();
  });

  it('still refreshes the Factory board once for every new issue delivery, mapped or not', async () => {
    const { app, post, publishBoard } = await build();
    await post('issues', queued.issueOpened!.payload, 'board-1');
    await post('issues', queued.issueOpened!.payload, 'board-1');
    expect(publishBoard).toHaveBeenCalledTimes(1);
    expect(publishBoard).toHaveBeenCalledWith('project-1', 'github_webhook', expect.any(String));
    await post('issues', notQueued['an issue label-only edit']!.payload, 'board-2');
    expect(publishBoard).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('refreshes the Factory board when a production deployment status arrives, so the overview can turn green', async () => {
    const { app, post, publishBoard } = await build();
    const payload = {
      repository,
      deployment: { id: 7, sha: 'a'.repeat(40), environment: 'production' },
      deployment_status: { state: 'success', created_at: '2026-05-01T10:00:00Z' },
    };
    await post('deployment_status', payload, 'deploy-1');
    await post('deployment_status', payload, 'deploy-1');
    expect(publishBoard).toHaveBeenCalledTimes(1);
    expect(publishBoard).toHaveBeenCalledWith('project-1', 'github_webhook', expect.any(String));
    await app.close();
  });

  it('is subscribed to every event the receiver acts on in the App manifest', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../../../docs/github-app-manifest.json', import.meta.url), 'utf8')) as {
      default_events: string[];
    };
    for (const event of githubWebhookEvents) expect(manifest.default_events).toContain(event);
  });
});
