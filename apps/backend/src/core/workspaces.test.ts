import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { backgroundJobKinds, isBackgroundJob } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { InMemoryHtmlArtifacts, InMemoryWorkspaceItems } from '../pi/conformance/groups/workspace-stores.testkit.js';
import { createBackgroundJobStore } from '../database/background-job-store.js';
import { WorkspaceHtmlArtifactNotFound, type WorkspaceHtmlArtifactStore } from '../database/workspace-html-artifact-store.js';
import { WorkspaceItemNotFound, type WorkspaceItemsStore } from '../database/workspace-items-store.js';
import type { WorkspacePinStore } from '../database/workspace-pin-store.js';
import { voiceWindowTurn } from './chat-blocks.js';
import { createWorkspacePinsModule } from './workspace-pins.js';
import { WorkspaceCommandBroker } from './workspace-commands.js';
import { createWorkspacesModule } from './workspaces.js';

const itemId = 'html_app:5eed0000-0000-4000-8000-000000000001';
const request = { agentPrincipal: { objectId: 'agent' }, server: { ownerObjectId: '12bcfab7-49ba-4cf7-8be7-780a13911f93' } } as unknown as FastifyRequest;
const notFound = { name: 'ToolRefusal', message: 'That Workspaces item was not found.' };

function open(name: string, store: Partial<WorkspaceItemsStore>, htmlArtifacts: Partial<WorkspaceHtmlArtifactStore> = {}) {
  const tool = createWorkspacesModule(store as WorkspaceItemsStore, htmlArtifacts as WorkspaceHtmlArtifactStore).tools.find((entry) => entry.name === name)!;
  return tool.execute({ id: itemId }, request, new AbortController().signal);
}

it('lists a stored research job on older clients without allowing a new one', async () => {
  const at = new Date();
  const row = {
    job_id: '5eed0000-0000-4000-8000-000000000001', kind: 'research', title: 'Archived job',
    status: 'failed', step: 1, steps: 2, detail: null, view_id: null, started_at: at, updated_at: at,
  };
  const sql = { input: () => sql, query: async () => ({ recordset: [row] }) };
  const store = createBackgroundJobStore({ request: () => sql } as unknown as Parameters<typeof createBackgroundJobStore>[0]);
  const jobs = await store.listVisible!(request.server.ownerObjectId);
  expect(jobs).toMatchObject([{ kind: 'research', status: 'failed', jobId: row.job_id }]);
  expect(isBackgroundJob(jobs[0])).toBe(true);
  expect(backgroundJobKinds).not.toContain('research');
});

it('lists, opens and manages a saved research report without needing the retired tool', async () => {
  const config = { ...loadConfig({}), logLevel: 'silent' as const };
  const owner = config.auth.ownerObjectId;
  const sourceId = itemId.slice(9);
  const id = 'research:' + sourceId;
  const title = 'Saved comparison';
  const createdAt = '2026-11-20T09:00:00.000Z';
  const html = new InMemoryHtmlArtifacts();
  html.seed(owner, { id: sourceId, title, createdAt, html: '<p>Saved</p>' });
  const items = new InMemoryWorkspaceItems(html);
  items.seed(owner, { id, sourceId, title, createdAt, kind: 'research', promptSummary: title, pinned: true });
  const app = buildApp(config, undefined, {
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    modules: [createWorkspacesModule(items as unknown as WorkspaceItemsStore, html as unknown as WorkspaceHtmlArtifactStore)],
  });
  const headers = { authorization: 'Bearer a.b.c' };
  const show = vi.spyOn(app.workspaceCommands, 'execute').mockResolvedValue('chat');
  const url = '/workspaces/' + id;
  try {
    const list = () => app.inject({ url: '/workspaces?kind=research', headers });
    expect((await list()).json().items).toMatchObject([{ id, pinned: true }]);
    expect((await app.inject({ method: 'POST', url: url + '/open', headers, payload: {} })).statusCode).toBe(200);
    expect(show.mock.calls[0]?.[1]).toMatchObject({ view: { renderer: 'html-app', data: { artifactId: sourceId } } });
    const patch = { title: 'Renamed', pinned: false };
    expect((await app.inject({ method: 'PATCH', url, headers, payload: patch })).json()).toMatchObject(patch);
    expect((await app.inject({ method: 'DELETE', url, headers, payload: { confirm: true } })).json()).toEqual({ deleted: true });
    expect((await list()).json().items).toEqual([]);
  } finally { await app.close(); }
});

describe('opening a saved Workspaces item that is gone', () => {
  it.each(['workspaces_open', 'folio_open'])('%s says the item was not found instead of failing', async (name) => {
    await expect(open(name, { get: async () => { throw new WorkspaceItemNotFound(); } })).rejects.toMatchObject(notFound);
  });

  it('says so too when the item is listed but its saved page is gone', async () => {
    const store = { get: async () => ({ item: { id: itemId, kind: 'html_app', title: 'Spending', promptSummary: 'Spending', createdAt: '2026-11-20T09:00:00.000Z', pinned: false }, sourceId: itemId.slice(9) }) };
    await expect(open('workspaces_open', store as unknown as Partial<WorkspaceItemsStore>, { read: async () => { throw new WorkspaceHtmlArtifactNotFound(); } }))
      .rejects.toMatchObject(notFound);
  });
});

it('reopens saved items and pins in CarPlay Chat without issuing a follow-up focus command', async () => {
  const broker = new WorkspaceCommandBroker();
  const execute = vi.spyOn(broker, 'execute');
  const save = vi.fn(async () => true);
  const req = { ...request, server: { ...request.server, workspaceCommands: broker, jarvisTools: { list: () => [] },
    conversationStore: { saveVoiceWindow: save }, nowEventHub: { publish: () => {} } } } as unknown as FastifyRequest;
  const item = { id: itemId, kind: 'html_app', title: 'Saved report', promptSummary: 'Report',
    createdAt: '2026-11-20T09:00:00.000Z', pinned: false };
  const store = { get: async () => ({ item, sourceId: itemId.slice(9) }) };
  const saved = createWorkspacesModule(store as unknown as WorkspaceItemsStore, { read: async () => ({}) } as WorkspaceHtmlArtifactStore);
  const pins = createWorkspacePinsModule({ list: async () => [{ viewId: 'forecast', pinnedAt: item.createdAt,
    view: { version: 1, title: 'Forecast', renderer: 'text', source: { id: 'now', status: 'complete' }, data: { format: 'plain', content: 'Cloudy.' } },
  }] } as unknown as WorkspacePinStore);
  await voiceWindowTurn.run({ app: req.server, turnId: '42', carPlay: true }, async () => {
    const signal = new AbortController().signal;
    expect(await saved.tools.find(tool => tool.name === 'workspaces_open')!.execute({ id: itemId }, req, signal))
      .toMatchObject({ attached: true, confirmation: 'Visual saved in Chat.' });
    expect(await pins.tools.find(tool => tool.name === 'pin_restore')!.execute({ viewId: 'forecast' }, req, signal))
      .toMatchObject({ attached: true, confirmation: 'Visual saved in Chat.' });
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(execute.mock.calls.map(([, command]) => command.operation)).toEqual(['create', 'create']);
});
