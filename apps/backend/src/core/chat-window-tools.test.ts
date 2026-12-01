import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { expect, it, vi } from 'vitest';
import type { ChatBlock, HealthQueryResult, WorkspaceCommand } from '@jarvis/contracts';
import type { WorkspaceItemsStore } from '../database/workspace-items-store.js';
import { healthShowTool } from '../health/tools/show.js';
import { createFoundryStub, createOpenMeteoStub } from '../pi/conformance/groups/workspace-services.testkit.js';
import { InMemoryHtmlArtifacts, InMemoryWorkspaceItems } from '../pi/conformance/groups/workspace-stores.testkit.js';
import { createHtmlResearchModule } from './research.js';
import { createWeatherModule } from './weather.js';
import { ChatBlockBuffer } from './chat-blocks.js';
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
    source: 'daily.health.sleep', period, status: 'empty', units: {}, items: [], revision: 'example',
    provenance: { store: 'daily-sql', detail: 'retained-record', calculations: 'existing-read-model', consistency: 'independent-committed-reads' },
    freshness: { observedAt: new Date().toISOString(), sourceProcessedCommittedAt: null, latestReturnedRecordUpdatedAt: null, staleness: 'unknown' },
    coverage: { returned: 0, hasMore: false, next: null, sourceCompleteness: 'unknown' },
  };
  const health = healthShowTool({ query: async () => result });
  const receipt = await health.execute({ source: result.source, startDate: period.startDate, endDate: period.endDate }, request, signal);
  expect(receipt).toMatchObject({ view: { operation: voice ? 'refreshed' : 'attached' } });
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

it('updates the originating chat window after a new turn starts and the phone is disconnected', async () => {
  const owner = randomUUID();
  const { client } = createFoundryStub();
  const artifacts = new InMemoryHtmlArtifacts();
  const items = new InMemoryWorkspaceItems(artifacts) as unknown as WorkspaceItemsStore;
  const research = createHtmlResearchModule(() => client, 'test-model', artifacts, { pollIntervalMs: 1 }, items);
  const workspaceCommands = new WorkspaceCommandBroker();
  const setResultDelivery = vi.fn(async () => {});
  const saveChatWindow = vi.fn<(owner: string, turn: string, key: string, block: ChatBlock) => Promise<boolean>>().mockResolvedValue(true);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tracker = { jobId: randomUUID(), progress: () => gate, done: vi.fn(), fail: vi.fn(), setResultDelivery };
  const headers = { 'x-jarvis-message-id': '42' };
  const request = {
    headers, principal: { objectId: owner }, server: {
      ownerObjectId: owner, jarvisTools: { list: () => [] },
      workspaceCommands,
      conversationStore: { getMessageSessionId: async () => '7', getSession: async () => ({ channel: 'chat' }), saveChatWindow },
      backgroundJobs: { start: async () => tracker }, nowEventHub: { publish: vi.fn() },
    },
  } as unknown as FastifyRequest;
  await research.tools![0]!.execute({ topic: 'European batteries', title: 'Findings', depth: 'quick' }, request, new AbortController().signal);
  expect(saveChatWindow).toHaveBeenCalledTimes(1);
  headers['x-jarvis-message-id'] = '43';
  release();
  await vi.waitFor(() => expect(setResultDelivery).toHaveBeenCalledWith('delivered'));
  const writes = saveChatWindow.mock.calls;
  expect(writes.length).toBeGreaterThan(2);
  expect(writes.every(([id, turn, key]) => id === owner && turn === '42' && key === writes[0]![2])).toBe(true);
  expect(writes.at(-1)![3]).toMatchObject({ type: 'view', artifactVersion: 1, data: { view: { renderer: 'html-app' } } });
  expect(workspaceCommands.isConnected(owner)).toBe(false);
});
