import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { expect, it, vi } from 'vitest';
import type { HealthQueryResult, WorkspaceCommand } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { healthShowTool } from '../health/tools/show.js';
import { createOpenMeteoStub } from '../pi/conformance/groups/workspace-services.testkit.js';
import { InMemoryHtmlArtifacts, InMemoryWorkspaceItems } from '../pi/conformance/groups/workspace-stores.testkit.js';
import { createWeatherModule } from './weather.js';
import type { ConversationStore } from './conversation-store.js';
import { ChatBlockBuffer, chatWindowTurn, deliverChatWindow } from './chat-blocks.js';
import { WorkspaceCommandBroker } from './workspace-commands.js';

it.each(['disconnected Chat', 'desktop Chat', 'native Chat', 'Voice'] as const)('delivers Health and weather reports to %s', async mode => {
  const owner = randomUUID();
  const chatBlocks = new ChatBlockBuffer();
  const workspaceCommands = new WorkspaceCommandBroker();
  const commands: WorkspaceCommand[] = [];
  if (mode !== 'disconnected Chat') {
    const browser = mode === 'desktop Chat';
    const connection = workspaceCommands.connect(owner, (event, data) => {
      if (event === 'workspace-command') {
        commands.push(data.command);
        queueMicrotask(() => workspaceCommands.acknowledge(owner, connection.sessionId, data.command.commandId, true));
      }
      return true;
    }, browser);
    workspaceCommands.updateSnapshot(owner, connection.sessionId, { windows: [], contextPanelOpen: false,
      device: browser ? { kind: 'desktop' } : { kind: 'phone', label: 'iPhone', appleMaps: true } });
  }
  const tracker = { jobId: randomUUID(), progress: vi.fn(), done: vi.fn(), setResultDelivery: vi.fn(async () => {}), fail: vi.fn(async () => {}) };
  const voice = mode === 'Voice';
  const request = { headers: { 'x-jarvis-message-id': '42', 'x-jarvis-pi-channel': voice ? 'voice' : 'chat' }, principal: { objectId: owner }, log: { info: vi.fn() },
    server: { ownerObjectId: owner, jarvisTools: { list: () => [] }, chatBlocks, backgroundJobs: { start: async () => tracker },
      workspaceCommands,
      conversationStore: { getMessageSessionId: async () => '7', getSession: async () => ({ channel: 'chat' }) },
    },
  } as unknown as FastifyRequest;
  const period = { startDate: '2026-11-20', endDate: '2026-11-22', timeZone: 'Europe/Copenhagen' } as const;
  const signal = new AbortController().signal;
  const result: HealthQueryResult = {
    source: 'daily.health.sleep', period, status: 'available', units: {}, revision: 'example',
    items: [{ sleep_date: '2026-11-21', asleep_hours: 7.2, total_sleep_hours: 7.5, in_bed_hours: 8 }],
    provenance: { store: 'daily-sql', detail: 'retained-record', calculations: 'existing-read-model', consistency: 'independent-committed-reads' },
    freshness: { observedAt: new Date().toISOString(), sourceProcessedCommittedAt: null, latestReturnedRecordUpdatedAt: null, staleness: 'unknown' },
    coverage: { returned: 1, hasMore: false, next: null, sourceCompleteness: 'unknown' },
  };
  const health = healthShowTool({ query: async () => result });
  const selector = { source: result.source, startDate: period.startDate, endDate: period.endDate };
  // An empty read is the model's to say: no window, no block, and the "no records" fact comes back whole.
  const empty = await healthShowTool({ query: async () => ({ ...result, status: 'empty', items: [], coverage: { ...result.coverage, returned: 0 } }) })
    .execute(selector, request, signal);
  expect(empty).toMatchObject({ view: { operation: 'not_shown', renderer: 'none' }, answer: expect.stringContaining('No sleep records were returned from') });
  expect(commands).toEqual([]);
  expect(chatBlocks.take('7')).toEqual([]);
  const receipt = await health.execute(selector, request, signal);
  expect(receipt).toMatchObject({ view: { operation: voice ? 'refreshed' : 'attached', renderer: 'table' } });
  const artifacts = new InMemoryHtmlArtifacts();
  const weather = createWeatherModule(artifacts, createOpenMeteoStub().fetch, new InMemoryWorkspaceItems(artifacts));
  const forecast = await weather.tools[0]!.execute({ location: 'Copenhagen', report: true }, request, signal);
  expect(forecast).toMatchObject({ confirmation: voice ? 'Weather report opened in the workspace.' : 'Weather report attached to this reply.' });
  const report = await artifacts.read((forecast as { artifactId: string }).artifactId, owner, signal);
  expect(report.html).toContain('<h1 data-jarvis-standalone-title>Weather forecast</h1>');
  expect(report.html).toContain('var(--jarvis-text, CanvasText)');
  expect(report.html).toContain('feels like 5.1°C');
  expect(report.html).toContain('Humidity 82% · Wind 14.2 km/h · Precipitation 0 mm');
  expect(report.html).toContain('Day-by-day forecast');
  expect(report.html).toContain('Weather data by Open-Meteo');
  expect(chatBlocks.take('7')).toMatchObject(voice ? [] : [{ type: 'view' }, { type: 'view', artifactVersion: 1, data: { view: { renderer: 'html-app' } } }]);
  if (voice) expect(commands.map(command => command.operation)).toEqual(['update', 'show', 'create', 'update']);
  else if (mode === 'desktop Chat') expect(commands.map(command => command.operation)).toEqual(['update', 'update']);
  else expect(commands).toEqual([]);
});

it('keeps an HTML job update on its originating Chat turn after another turn starts while disconnected', async () => {
  const saveChatWindow = vi.fn<NonNullable<ConversationStore['saveChatWindow']>>().mockResolvedValue(true);
  const app = buildApp(loadConfig({}), undefined, {
    conversationStore: { getMessageSessionId: async () => '7', getSession: async () => ({ channel: 'chat' }),
      saveChatWindow } as unknown as ConversationStore,
  });
  try {
    const headers = { 'x-jarvis-message-id': '42' };
    const request = { server: app, headers } as unknown as FastifyRequest;
    const turn = (await chatWindowTurn(request))!;
    const job = await app.backgroundJobs.start('html_app', 'Saved page', 1);
    const signal = new AbortController().signal;
    const viewId = 'html-' + job.jobId.replaceAll('-', '');
    const title = 'Saved page';
    await deliverChatWindow(app, turn.sessionId, { commandId: randomUUID(), viewId, operation: 'create',
      view: { version: 1, title, source: { id: 'html_generation', status: 'partial' },
        renderer: 'text', data: { format: 'plain', content: 'Preparing page' } } }, signal, undefined, turn.messageId);
    headers['x-jarvis-message-id'] = '43';
    expect((await chatWindowTurn(request))?.messageId).toBe('43');
    await job.done(viewId);
    await deliverChatWindow(app, turn.sessionId, { commandId: randomUUID(), viewId, operation: 'update',
      view: { version: 1, title, source: { id: 'html_generation', status: 'complete' },
        renderer: 'html-app', data: { artifactId: job.jobId } } }, signal, 1, turn.messageId);
    const writes = saveChatWindow.mock.calls;
    expect(writes).toHaveLength(2);
    expect(writes.every(([id, message, key]) => id === app.ownerObjectId && message === '42' && key === writes[0]![2])).toBe(true);
    expect(writes[1]![3]).toMatchObject({ artifactVersion: 1, data: { view: { renderer: 'html-app' } } });
    expect(app.workspaceCommands.isConnected(app.ownerObjectId)).toBe(false);
  } finally { await app.close(); }
});
