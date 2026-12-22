import { describe, expect, it, vi } from 'vitest';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import { createGitHubIssueClient } from '../github/issues.js';
import { createFactoryLabelColourProjection, type FactoryLabelColourReport } from './label-colours.js';

/** A repository's labels behind a fake fetch. Every request is recorded as "METHOD path body". */
function github(labels: Record<string, string>, options: { tokenFails?: () => boolean } = {}) {
  const requests: string[] = [];
  const issueWithPermissions = vi.fn(async () => {
    if (options.tokenFails?.()) throw new TypeError('no installation');
    return 'fixture';
  });
  const fetchImpl = (async (url: string, init: { method: string; body?: string }) => {
    const path = decodeURIComponent(new URL(url).pathname);
    requests.push(`${init.method} ${path}${init.body ? ` ${init.body}` : ''}`);
    const name = path.split('/labels/')[1]!;
    if (!(name in labels)) return new Response('{}', { status: 404 });
    if (init.method === 'PATCH') labels[name] = (JSON.parse(init.body!) as { color: string }).color;
    return new Response(JSON.stringify({ name, color: labels[name] }));
  }) as unknown as typeof fetch;
  return {
    labels, requests, issueWithPermissions,
    client: createGitHubIssueClient({ issueWithPermissions } as unknown as GitHubAppTokenIssuer, fetchImpl),
  };
}

function project(world: ReturnType<typeof github>, saved: Record<string, string>, repository = 'DanAakesen/jarvis') {
  const reports: FactoryLabelColourReport[] = [];
  return {
    reports,
    run: createFactoryLabelColourProjection({
      github: world.client, repository, readAppearance: async () => ({ ...saved }), report: (outcome) => reports.push(outcome),
    }),
  };
}

const currentLabels = () => ({
  'needs-decision': 'D93F0B', 'awaiting-test': '6BA5F3', 'status: in progress': 'FBCA04', 'status: queued': '9099a6',
});

describe('Factory colours on the status labels', () => {
  it('changes only the colour of existing labels, taking the default for a colour that was reset', async () => {
    const world = github(currentLabels());
    const { run, reports } = project(world, { 'factory-test': '#112233' });
    await run!();
    expect(world.labels).toEqual({
      'needs-decision': 'ef5356', 'awaiting-test': '112233', 'status: in progress': 'e4b21a', 'status: queued': '9099a6',
    });
    expect(world.requests.filter((line) => !line.startsWith('GET '))).toEqual([
      'PATCH /repos/DanAakesen/jarvis/labels/needs-decision {"color":"ef5356"}',
      'PATCH /repos/DanAakesen/jarvis/labels/awaiting-test {"color":"112233"}',
      'PATCH /repos/DanAakesen/jarvis/labels/status: in progress {"color":"e4b21a"}',
    ]);
    expect(reports).toEqual([{ results: {
      'needs-decision': 'updated', 'awaiting-test': 'updated', 'status: in progress': 'updated', 'status: queued': 'unchanged',
    } }]);
    expect(world.issueWithPermissions).toHaveBeenCalledWith('DanAakesen/jarvis', { issues: 'write' });
  });

  it('never creates a label that is missing', async () => {
    const world = github({ 'awaiting-test': '6BA5F3' });
    const { run, reports } = project(world, {});
    await run!();
    expect(world.requests.map((line) => line.split(' ')[0])).toEqual(['GET', 'GET', 'PATCH', 'GET', 'GET']);
    expect(reports[0]!.results).toMatchObject({ 'needs-decision': 'missing', 'awaiting-test': 'updated' });
  });

  it('does nothing for any repository but DanAakesen/jarvis', () => {
    const world = github(currentLabels());
    for (const repository of ['DarAakesen/jarvis', 'DanAakesen/other', 'someone/jarvis']) {
      expect(project(world, {}, repository).run).toBeUndefined();
    }
    expect(project(world, {}, 'danaakesen/Jarvis').run).toBeDefined();
    expect(world.requests).toEqual([]);
  });

  it('runs one at a time and ends at the newest saved colour', async () => {
    const world = github(currentLabels());
    const saved: Record<string, string> = { 'factory-test': '#111111' };
    const { run, reports } = project(world, saved);
    const first = run!();
    saved['factory-test'] = '#222222';
    const second = run!();
    saved['factory-test'] = '#333333';
    const third = run!();
    expect(second).toBe(first);
    expect(third).toBe(first);
    await first;
    expect(world.labels['awaiting-test']).toBe('333333');
    expect(reports.length).toBeLessThanOrEqual(2);
  });

  it('never rejects when GitHub or the settings read fails, and the next change tries again', async () => {
    let fail = true;
    const world = github(currentLabels(), { tokenFails: () => fail });
    const { run, reports } = project(world, { 'factory-test': '#112233' });
    await expect(run!()).resolves.toBeUndefined();
    expect(reports).toEqual([{ failure: 'TypeError' }]);
    expect(world.requests).toEqual([]);

    fail = false;
    await run!();
    expect(world.labels['awaiting-test']).toBe('112233');
  });
});
