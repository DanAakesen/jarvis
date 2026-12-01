import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { expect, it, vi } from 'vitest';
import type { ChatBlock } from '@jarvis/contracts';
import type { WorkspaceItemsStore } from '../database/workspace-items-store.js';
import { createFoundryStub } from '../pi/conformance/groups/workspace-services.testkit.js';
import { InMemoryHtmlArtifacts, InMemoryWorkspaceItems } from '../pi/conformance/groups/workspace-stores.testkit.js';
import { createHtmlResearchModule } from './research.js';

it('updates the originating chat window after a new turn starts and the phone is disconnected', async () => {
  const owner = randomUUID();
  const { client } = createFoundryStub();
  const artifacts = new InMemoryHtmlArtifacts();
  const items = new InMemoryWorkspaceItems(artifacts) as unknown as WorkspaceItemsStore;
  const research = createHtmlResearchModule(() => client, 'test-model', artifacts, { pollIntervalMs: 1 }, items);
  const execute = vi.fn();
  const setResultDelivery = vi.fn(async () => {});
  const saveChatWindow = vi.fn<(owner: string, turn: string, key: string, block: ChatBlock) => Promise<boolean>>().mockResolvedValue(true);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tracker = { jobId: randomUUID(), progress: () => gate, done: vi.fn(), fail: vi.fn(), setResultDelivery };
  const headers = { 'x-jarvis-message-id': '42' };
  const request = {
    headers, principal: { objectId: owner }, server: {
      ownerObjectId: owner, jarvisTools: { list: () => [] },
      workspaceCommands: { snapshot: () => null, execute },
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
  expect(execute).not.toHaveBeenCalled();
});
