import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { randomUUID } from 'node:crypto';
import { failureCopy, isChatBlock } from '@jarvis/contracts';
import { createHtmlViewModule } from './html-view.js';
import { createImageGenerationModule } from './image-generation.js';
import { createImageRunnerStub } from '../pi/conformance/groups/workspace-services.testkit.js';
import type { BackendModule } from '../modules.js';
import { ChatBlockBuffer, deliverChatWindow, finalizeChatBlock, showInChatTool } from './chat-blocks.js';
import { createConversationModule } from './conversation.js';
import { submissionPayloadHash } from './conversation-submissions.js';
import { PiGatewayError } from '../pi/errors.js';
import type { ConversationAgent, ConversationAgentInput } from './chat-agent.js';
import type { ConversationMessage, ConversationStore } from './conversation-store.js';
import { ToolRefusal } from './tool-registry.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

const forecastInput = {
  version: 1 as const,
  type: 'forecast' as const,
  title: 'Copenhagen · Fri 20 Nov',
  source: { label: 'Open-Meteo' },
  summary: 'Friday 20 November in Copenhagen: mostly cloudy, high 9 °C, low 5 °C.',
  data: { place: 'Copenhagen', date: '2026-11-20', conditions: 'Mostly cloudy', symbol: 'cloudy' as const, highC: 9, lowC: 5 },
};

function setup(
  agentTurn: (app: ReturnType<typeof buildApp>, input: ConversationAgentInput) => AsyncGenerator<string>,
  channel: 'chat' | 'voice' = 'chat',
  notification?: {
    readonly awaitApproval: (turnMessageId: string) => Promise<void>;
    readonly onAssistantStored?: () => void;
    readonly onNotify?: () => void;
  },
  modules: BackendModule[] = [],
  storeExtras: Partial<ConversationStore> = {},
) {
  const messages: (ConversationMessage & { blocks?: unknown })[] = [];
  const running: { app?: ReturnType<typeof buildApp> } = {};
  const store = {
    getSession: async (id: string) => ({ id, channel, language: 'en', startedAt: new Date(), endedAt: null }),
    getMessageSessionId: async () => '7',
    getHistory: async () => ({
      messages: messages.map(message => ({ ...message, channel, language: 'en', interrupted: false,
        voiceMinutes: null, toolCalls: [], attachments: [] })),
      nextCursor: null,
    }),
    addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null; blocks?: unknown;
      nativeResults?: unknown }) => {
      const message = {
        id: String(messages.length + 1), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model,
        at: new Date(), ...(input.blocks === undefined ? {} : { blocks: input.blocks }),
        ...(input.nativeResults === undefined ? {} : { nativeResults: input.nativeResults }),
      };
      messages.push(message as ConversationMessage);
      if (input.role === 'jarvis') notification?.onAssistantStored?.();
      return message;
    },
    getDanMessagesAfter: async () => [],
    getDanMessageIdBySourceItemId: async () => null,
    readRecentUserMessages: async () => [],
    ...storeExtras,
  } as unknown as ConversationStore;
  const agent: ConversationAgent = { stream: input => agentTurn(running.app!, input) };
  const app = buildApp(config, undefined, {
    modules: [createConversationModule(), ...modules],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    conversationStore: store, piAgent: agent,
    ...(notification ? {
      notifyReply: () => { notification.onNotify?.(); },
      awaitReplyNotificationApproval: notification.awaitApproval,
    } : {}),
  });
  running.app = app;
  apps.push(app);
  const turn = async () => {
    const response = await app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns', payload: { text: 'Friday in Copenhagen?' },
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
    });
    return response.body.split('\n\n').filter(Boolean).map((frame) => ({
      name: /^event: (.*)$/mu.exec(frame)![1]!, data: JSON.parse(/^data: (.*)$/mu.exec(frame)![1]!) as Record<string, unknown>,
    }));
  };
  return { app, turn, messages };
}

function toolRequest(app: ReturnType<typeof buildApp>, headers: Record<string, string>) {
  return { server: app, headers, principal: null } as unknown as FastifyRequest;
}

/** The web client's reproduction: eight window tables and eight full schedules in multibyte text, each as large as the contracts accept. */
function largestReply() {
  const at = '2026-12-28T10:00:00.000Z';
  const windows = Array.from({ length: 8 }, (_, index) => {
    const view = { version: 1, renderer: 'table', title: 'Træningsuge', source: { id: 'now', status: 'complete' },
      data: { columns: ['Note'], rows: Array.from({ length: 128 }, () => ['Løbetur ved søen – roligt tempo. '.repeat(52)]) } } as const;
    return { view, block: { version: 1, type: 'view', windowId: `week${index}`, id: randomUUID(), title: 'Træningsuge',
      summary: 'Ugens træning', source: { label: 'Jarvis', issuedAt: at }, data: { view } } as const };
  });
  const schedule = { kind: 'calendar-schedule', timeZone: 'Europe/Copenhagen', complete: true,
    range: { start: at, end: '2027-01-04T00:00:00.000Z' },
    events: Array.from({ length: 50 }, (_, index) => ({ eventId: String(index).padStart(1024, '€'), calendarId: '€'.repeat(512),
      readOnly: false, title: '€'.repeat(200), location: '€'.repeat(200), allDay: false, start: at, end: at })) } as const;
  const attach = (server: ReturnType<typeof buildApp>, turnId: string) => {
    for (const { view, block } of windows) {
      expect(isChatBlock(block)).toBe(true);
      expect(server.chatBlocks.add('7', block, Date.now(), turnId)).toBe(true);
      server.nativeResults.bindWindow(server.ownerObjectId, turnId, block.windowId, view, schedule);
      server.nativeResults.syncDeliveredChatWindow(server.ownerObjectId, turnId, block.windowId, view, block);
    }
  };
  return { windows, schedule, attach };
}

describe('chat block buffer', () => {
  it('saves and pushes nothing when Stop lands during the reply-notification wait (#2913 BA-108)', async () => {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const awaitApproval = vi.fn(() => waiting);
    const onNotify = vi.fn();
    const { app, turn, messages } = setup(async function* () { yield 'Sunny on Friday.'; }, 'chat', { awaitApproval, onNotify });
    const running = turn();
    await vi.waitFor(() => expect(awaitApproval).toHaveBeenCalled());
    const stop = await app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns/1/cancel', payload: {}, headers: { authorization: 'Bearer a.b.c' },
    });
    expect(stop.json()).toEqual({ cancelled: true });
    release();
    expect((await running).at(-1)).toMatchObject({ name: 'error', data: { code: 'stopped' } });
    expect(messages.map(message => message.role)).toEqual(['dan']);
    expect(onNotify).not.toHaveBeenCalled();
  });

  it('hands blocks over once and caps one reply', () => {
    const buffer = new ChatBlockBuffer();
    const block = finalizeChatBlock(forecastInput);
    for (let index = 0; index < 8; index += 1) expect(buffer.add('7', block)).toBe(true);
    expect(buffer.add('7', block)).toBe(false);
    expect(buffer.take('7')).toHaveLength(8);
    expect(buffer.take('7')).toEqual([]);
  });

  it('forgets blocks of a turn that never finished', () => {
    const buffer = new ChatBlockBuffer();
    buffer.add('7', finalizeChatBlock(forecastInput), 0);
    buffer.add('8', finalizeChatBlock(forecastInput), 16 * 60 * 1000);
    expect(buffer.take('7')).toEqual([]);
  });

  it('stamps an id and keeps a given issue time', () => {
    const stamped = finalizeChatBlock(forecastInput, new Date('2026-11-16T16:02:00.000Z'));
    expect(stamped.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(stamped.source.issuedAt).toBe('2026-11-16T16:02:00.000Z');
    const given = finalizeChatBlock({ ...forecastInput, source: { label: 'Open-Meteo', issuedAt: '2026-11-15T08:00:00Z' } });
    expect(given.source.issuedAt).toBe('2026-11-15T08:00:00Z');
  });

  it('leaves out a block an older round produced when a newer round takes its reply', () => {
    const buffer = new ChatBlockBuffer();
    const older = finalizeChatBlock({ ...forecastInput, title: 'Old date' });
    const newer = finalizeChatBlock({ ...forecastInput, title: 'Corrected date' });
    const unattributed = finalizeChatBlock({ ...forecastInput, title: 'No owner message' });
    buffer.add('7', newer, Date.now(), '12');
    buffer.add('7', older, Date.now(), '9');
    buffer.add('7', unattributed);
    const taken = buffer.takeFor('7', '12');
    expect(taken.blocks.map(block => block.title)).toEqual(['Corrected date', 'No owner message']);
    expect(taken.late).toBe(1);
    expect(buffer.take('7')).toEqual([]);
  });

  it('keeps a block of the newer round when the older round only takes its own', () => {
    const buffer = new ChatBlockBuffer();
    buffer.add('7', finalizeChatBlock({ ...forecastInput, title: 'Newer' }), Date.now(), '12');
    expect(buffer.takeFor('7', '9').blocks.map(block => block.title)).toEqual(['Newer']);
  });

  it('never rewrites a window of a newer round from an older round that settles later', () => {
    const buffer = new ChatBlockBuffer();
    const window = (title: string) => finalizeChatBlock({ version: 1, type: 'view', title, windowId: 'schedule', source: { label: 'Calendar' },
      summary: title, data: { view: { version: 1, renderer: 'list', title, data: { items: [] }, source: { id: 'calendar', status: 'complete' } } } } as never);
    expect(buffer.add('7', window('Corrected date'), Date.now(), '12')).toBe(true);
    expect(buffer.add('7', window('Old date'), Date.now(), '9')).toBe(false);
    expect(buffer.takeFor('7', '12').blocks.map(block => block.title)).toEqual(['Corrected date']);
  });
});

describe('show_in_chat', () => {
  it('queues a valid block for the reply of the calling turn', async () => {
    const { app } = setup(async function* () { yield 'unused'; });
    const result = await showInChatTool.execute(forecastInput, toolRequest(app, { 'x-jarvis-message-id': '1' }), new AbortController().signal);
    expect(result).toMatchObject({ blockId: expect.any(String) });
    expect(app.chatBlocks.take('7')).toHaveLength(1);
  });

  it('refuses a block that breaks the contract, in a voice session, and without a reply to attach to', async () => {
    const { app } = setup(async function* () { yield 'unused'; });
    const signal = new AbortController().signal;
    const bad = { ...forecastInput, data: { ...forecastInput.data, lowC: 30 } };
    await expect(showInChatTool.execute(bad, toolRequest(app, { 'x-jarvis-message-id': '1' }), signal)).rejects.toBeInstanceOf(ToolRefusal);
    await expect(showInChatTool.execute(forecastInput, toolRequest(app, {}), signal)).rejects.toThrow(/no chat reply/u);
    expect(app.chatBlocks.take('7')).toEqual([]);
  });

  it('refuses prose as a block for good, so the words go in the reply instead', async () => {
    const { app } = setup(async function* () { yield 'unused'; });
    const prose = { version: 1, type: 'view', title: 'Weather today', source: { label: 'Open-Meteo' }, summary: 'Cloudy, about four degrees.',
      data: { view: { version: 1, title: 'Weather today', renderer: 'text', source: { id: 'now', status: 'complete' },
        data: { format: 'plain', content: 'Cloudy, about four degrees.' } } } };
    await expect(showInChatTool.execute(prose, toolRequest(app, { 'x-jarvis-message-id': '1' }), new AbortController().signal))
      .rejects.toThrow(/final for these words.*typed reply/su);
    expect(app.chatBlocks.take('7')).toEqual([]);
  });

  it('refuses a spoken turn, which has no typed reply to hold a block, and points to the screen', async () => {
    const { app } = setup(async function* () { yield 'unused'; }, 'voice');
    await expect(showInChatTool.execute(forecastInput, toolRequest(app, { 'x-jarvis-message-id': '1' }), new AbortController().signal))
      .rejects.toThrow(/workspace_command/u);
    expect(app.chatBlocks.take('7')).toEqual([]);
  });
});

describe('chat turn with blocks', () => {
  it.each(['phone', 'tablet', 'desktop'] as const)('delivers an actionable window to the %s browser and persists its native preview', async kind => {
    const view = { version: 1, title: 'Meal details', renderer: 'text', source: { id: 'now', status: 'complete' },
      data: { format: 'plain', content: 'Lunch' } } as const;
    const command = { commandId: randomUUID(), viewId: 'lunch', operation: 'create', view,
      ...(kind === 'phone' ? { target: 'phone' as const } : {}) } as const;
    const { app, turn } = setup(async function* (server) {
      await deliverChatWindow(server, '7', command, new AbortController().signal);
      yield 'Meal details';
    });
    const broker = app.workspaceCommands;
    const received: string[] = [];
    const browser = broker.connect(app.ownerObjectId, (event, data) => {
      if (event === 'workspace-command') {
        received.push(data.command.commandId);
        queueMicrotask(() => broker.acknowledge(app.ownerObjectId, browser.sessionId, data.command.commandId, true));
      }
      return true;
    }, true);
    const nativeDelivery = vi.fn(() => true);
    const native = broker.connect(app.ownerObjectId, nativeDelivery);
    const layout = { windows: [], contextPanelOpen: false };
    broker.updateSnapshot(app.ownerObjectId, browser.sessionId, { ...layout, device: { kind } });
    broker.updateSnapshot(app.ownerObjectId, native.sessionId, { ...layout, device: { kind: 'phone', label: 'iPhone', appleMaps: true } });
    const done = (await turn()).at(-1)!;
    expect(done.data.blocks).toMatchObject([{ type: 'view', windowId: 'lunch', data: { view } }]);
    expect(received).toEqual([command.commandId]);
    expect(nativeDelivery).not.toHaveBeenCalled();
  });

  it('saves an offline phone image preview without putting a signed link in history and renews its URL on reopen', async () => {
    const artifactId = randomUUID();
    const readUrl = vi.fn(async () => 'https://raw.githubusercontent.com/generated/image.png?sig=' + randomUUID());
    const artifacts = { registerUpload: vi.fn(() => ({ artifactId, uploadKey: 'fixture' })), upload: vi.fn(async () => artifactId),
      readUrl, releaseUpload: vi.fn() };
    const imageModule = createImageGenerationModule({
      runner: createImageRunnerStub(artifacts), selectModel: async () => ({ model: 'gpt-6-luna', reasoningEffort: 'none' }),
      artifacts: artifacts as never,
    });
    const { app, turn } = setup(async function* (server) {
      const request = Object.assign(toolRequest(server, { 'x-jarvis-message-id': '1' }), { agentPrincipal: { kind: 'jarvis-agent' } });
      await imageModule.tools[0]!.execute({ prompt: 'A lighthouse' }, request, new AbortController().signal);
      yield 'Here it is.';
    }, 'chat', undefined, [imageModule]);
    const dispatch = vi.spyOn(app.workspaceCommands, 'execute');
    const reply = (await turn()).at(-1)!;
    expect(reply.name).toBe('done');
    expect(reply.data.blocks).toMatchObject([{ type: 'view', data: { imageArtifactId: artifactId } }]);
    const headers = { authorization: 'Bearer a.b.c' };
    const history = await app.inject({ method: 'GET', url: '/conversation/history?sessionId=7', headers });
    expect(history.json().messages[1].blocks).toEqual(reply.data.blocks);
    expect(history.body).not.toContain('sig=');
    const reopen = () => app.inject({ method: 'GET', url: '/factory/workspace-artifacts/images/' + artifactId, headers });
    const first = await reopen();
    const next = await reopen();
    expect([first.statusCode, next.statusCode]).toEqual([200, 200]);
    expect(next.json().url).not.toBe(first.json().url);
    expect(readUrl).toHaveBeenLastCalledWith(artifactId, app.ownerObjectId, expect.any(AbortSignal));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('keeps a model-composed interactive app as the whole reply, then revises it in place in a later turn', async () => {
    const id = randomUUID();
    const saved = new Map<string, { title: string; version: number }>();
    const artifacts = {
      create: async (_owner: string, title: string) => { saved.set(id, { title, version: 1 }); return { id, title }; },
      update: async (artifactId: string, _owner: string, _html: string, _signal: AbortSignal, title?: string) => {
        const current = saved.get(artifactId)!;
        const next = { title: title ?? current.title, version: current.version + 1 };
        saved.set(artifactId, next);
        return { id: artifactId, ...next };
      },
    };
    const tools = createHtmlViewModule(artifacts as never).tools;
    const create = tools.find(tool => tool.name === 'create_html_view')!;
    const update = tools.find(tool => tool.name === 'update_html_view')!;
    // Synthetic input no prompt or fixture knows: a dial that rescales a bar, then a revised layout with a second control.
    const dial = '<!doctype html><html><head><title>Dial</title></head><body><label>Gain <input id="g" type="range" min="1" max="9" value="3"></label>' +
      '<svg width="120" height="20"><rect id="b" height="20" width="30"/></svg><script>g.oninput=()=>b.setAttribute("width",g.value*10)</script></body></html>';
    const revised = dial.replace('</label>', '</label><label>Offset <input id="o" type="number" value="0"></label>');
    let turns = 0;
    const { app, turn, messages } = setup(async function* (server) {
      const request = Object.assign(toolRequest(server, { 'x-jarvis-message-id': String(turns * 2 + 1) }), { agentPrincipal: { kind: 'jarvis-agent' } });
      const signal = new AbortController().signal;
      turns += 1;
      if (turns === 1) await create.execute({ title: 'Dial', html: dial, sources: [] }, request, signal);
      else await update.execute({ artifactId: id, html: revised }, request, signal);
      // The window is the answer: the model adds no words, and the turn still completes.
      yield* [];
    });
    const first = (await turn()).at(-1)!;
    expect(first.name).toBe('done');
    expect(first.data.blocks).toMatchObject([{ type: 'view', title: 'Dial', artifactVersion: 1, data: { view: { renderer: 'html-app', data: { artifactId: id } } } }]);
    const second = (await turn()).at(-1)!;
    expect(second.name).toBe('done');
    expect(second.data.blocks).toMatchObject([{ type: 'view', artifactVersion: 2, data: { view: { renderer: 'html-app', data: { artifactId: id } } } }]);
    const [original, revision] = [(first.data.blocks as { windowId: string }[])[0]!, (second.data.blocks as { windowId: string }[])[0]!];
    expect(revision.windowId).toBe(original.windowId);
    // History reopens each reply at the version it showed.
    const history = await app.inject({ method: 'GET', url: '/conversation/history?sessionId=7', headers: { authorization: 'Bearer a.b.c' } });
    const stored = history.json().messages.filter((message: { role: string }) => message.role === 'jarvis') as { blocks: { artifactVersion: number }[] }[];
    expect(stored.map((message) => message.blocks[0]!.artifactVersion)).toEqual([1, 2]);
    expect(messages.filter((message) => message.role === 'jarvis')).toHaveLength(2);
  });

  it('saves two generated apps inline with their revisions and retains them after another turn', async () => {
    const artifacts = { create: async (_owner: string, title: string) => ({ id: randomUUID(), title }),
      update: async (id: string) => ({ id, title: 'First, edited', version: 2 }) };
    const tools = createHtmlViewModule(artifacts as never).tools;
    const create = tools.find(tool => tool.name === 'create_html_view')!;
    const update = tools.find(tool => tool.name === 'update_html_view')!;
    const html = '<!doctype html><html><head><title>Test</title></head><body><input type="range"></body></html>';
    let firstTurn = true;
    const { app, turn, messages } = setup(async function* (server) {
      if (firstTurn) {
        firstTurn = false;
        const request = Object.assign(toolRequest(server, { 'x-jarvis-message-id': '1' }), { agentPrincipal: { kind: 'jarvis-agent' } });
        const signal = new AbortController().signal;
        const first = await create.execute({ title: 'First', html, sources: [] }, request, signal) as { artifactId: string };
        await create.execute({ title: 'Second', html, sources: [] }, request, signal);
        await update.execute({ artifactId: first.artifactId, html }, request, signal);
        return;
      }
      yield 'Ready.';
    });
    const dispatch = vi.spyOn(app.workspaceCommands, 'execute');
    const first = (await turn()).at(-1)!;
    expect(first.name).toBe('done');
    expect(first.data.blocks).toMatchObject([
      { type: 'view', title: 'First, edited', artifactVersion: 2 },
      { type: 'view', title: 'Second', artifactVersion: 1 },
    ]);
    await turn();
    const history = await app.inject({ method: 'GET', url: '/conversation/history?sessionId=7',
      headers: { authorization: 'Bearer a.b.c' } });
    expect(history.statusCode).toBe(200);
    const reopened = history.json().messages[1].blocks as { id: string; windowId: string }[];
    expect(messages[1]!.blocks).toEqual(reopened);
    expect(reopened.every(block => isChatBlock(block))).toBe(true);
    expect(new Set(reopened.map(block => block.id)).size).toBe(2);
    expect(new Set(reopened.map(block => block.windowId)).size).toBe(2);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('saves the blocks in the assistant message and sends them with the reply', async () => {
    const { turn, messages } = setup(async function* (app) {
      app.chatBlocks.add('7', finalizeChatBlock(forecastInput));
      yield 'Here is Friday in Copenhagen.';
    });
    const events = await turn();
    const done = events.at(-1)!;
    expect(done.name).toBe('done');
    expect(done.data.blocks).toHaveLength(1);
    expect(messages.at(-1)).toMatchObject({ role: 'jarvis', text: 'Here is Friday in Copenhagen.' });
    expect(messages.at(-1)!.blocks).toEqual(done.data.blocks);
  });

  it.each(['continued', 'interrupted'])('streams the largest %s reply whole, answers the steer once and repeats nothing on reattach', async event => {
    const headers = { authorization: 'Bearer a.b.c' };
    const { windows, schedule, attach } = largestReply();
    const words = 'Her er ugen – roligt tempo og god søvn. '.repeat(200);
    const asked: (string | undefined)[] = [];
    const { app, messages } = setup(async function* (server, input) {
      asked.push(input.messageId);
      if (input.steering) { yield 'Second answer.'; return; }
      attach(server, '1');
      for (let part = 0; part < 40; part += 1) yield words;
      const steered = await server.inject({ method: 'POST', url: '/conversation/sessions/7/steer', headers, payload: { text: 'And tomorrow?' } });
      expect(steered.statusCode).toBe(202);
      // A round that fails with a follow-up waiting is saved as interrupted; one that finishes is continued.
      if (event === 'interrupted') throw new PiGatewayError('pi_unavailable', 'unreachable', { detail: 'http_503' });
    });

    const first = await app.inject({ method: 'POST', url: '/conversation/sessions/7/turns', headers, payload: { text: 'Show everything' } });
    const frames = first.body.split('\n\n').filter(Boolean);
    expect(frames.map(frame => frame.slice('event: '.length, frame.indexOf('\n'))))
      .toEqual(['user', ...Array<string>(40).fill('delta'), event, 'delta', 'done']);
    const saved = frames.at(-3)!;
    const reply = JSON.parse(saved.slice(saved.indexOf('data: ') + 'data: '.length)) as { blocks: unknown; nativeResults: unknown };
    expect(Buffer.byteLength(saved)).toBeGreaterThan(4 * 1024 * 1024);
    expect(saved.length).toBeLessThan(6 * 1024 * 1024);
    expect(reply.blocks).toEqual(windows.map(window => window.block));
    expect(reply.nativeResults).toEqual(windows.map(({ block }) => ({ version: 1, blockId: block.id, ...schedule })));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const again = await app.inject({ method: 'GET', url: '/conversation/sessions/7/turns/1/events', headers });
      expect(again.body === first.body).toBe(true);
    }
    expect(asked).toEqual(['1', '2']);
    expect(messages.map(message => [message.sessionId, message.role, message.text])).toEqual([['7', 'dan', 'Show everything'],
      ['7', 'dan', 'And tomorrow?'], ['7', 'jarvis', event === 'interrupted' ? failureCopy.unreachable.chat : words.repeat(40)],
      ['7', 'jarvis', 'Second answer.']]);
  });

  it('keeps repeated large steered replies within what the readers take, and history has the omitted detail under the same id', async () => {
    const headers = { authorization: 'Bearer a.b.c' };
    const { windows, attach } = largestReply();
    let round = 0;
    const { app } = setup(async function* (server, input) {
      round += 1;
      if (round < 5) {
        attach(server, input.messageId!);
        const steered = await server.inject({ method: 'POST', url: '/conversation/sessions/7/steer', headers, payload: { text: `Again ${round}` } });
        expect(steered.statusCode).toBe(202);
      }
      yield `Answer ${round}.`;
    });

    const stream = await app.inject({ method: 'POST', url: '/conversation/sessions/7/turns', headers, payload: { text: 'Show everything' } });
    const replies = stream.body.split('\n\n').filter(frame => /^event: (continued|done)\n/u.test(frame))
      .map(frame => JSON.parse(frame.slice(frame.indexOf('data: ') + 'data: '.length)) as
        { id: string; text: string; blocks?: unknown; nativeResults?: unknown; detailOmitted?: boolean });
    expect(replies.map(reply => [reply.text, reply.detailOmitted ?? false, Array.isArray(reply.blocks)])).toEqual([
      ['Answer 1.', false, true], ['Answer 2.', false, true], ['Answer 3.', false, true], ['Answer 4.', true, false],
      ['Answer 5.', false, false]]);
    expect(replies[3]).not.toHaveProperty('nativeResults');
    expect(stream.rawPayload.length).toBeLessThan(16 * 1024 * 1024);

    const history = await app.inject({ method: 'GET', url: '/conversation/history?sessionId=7&limit=100', headers });
    const stored = (history.json() as { messages: { id: string; text: string; blocks?: unknown; nativeResults?: unknown[] }[] })
      .messages.find(message => message.id === replies[3]!.id)!;
    expect(stored.text).toBe('Answer 4.');
    expect(stored.blocks).toEqual(windows.map(window => window.block));
    expect(stored.nativeResults).toHaveLength(8);
  });

  it('after many large replies gives up only the oldest finished replay: the reply is in history and nothing runs twice', async () => {
    const headers = { authorization: 'Bearer a.b.c' };
    const { windows, attach } = largestReply();
    const submissionId = '00000000-0000-4000-8000-0000000000b1';
    let asked = 0;
    let failWrite = false;
    const stored: ConversationMessage[] = [];
    const { app, messages } = setup(async function* (server, input) {
      asked += 1;
      if (failWrite) { yield 'Words that were never saved.'; return; }
      // Both rounds of a steered turn answer with the largest reply.
      attach(server, input.messageId!);
      yield input.steering ? 'Second.' : 'First.';
      if (input.steering) return;
      expect((await server.inject({ method: 'POST', url: '/conversation/sessions/7/steer', headers, payload: { text: 'Again' } })).statusCode).toBe(202);
    }, 'chat', undefined, [], {
      // The receipt of the first press, as SQL would hold it for a retry.
      readSubmission: async () => stored.length ? { kind: 'turn', sessionId: '7', messageId: '1', turnId: '1',
        payloadHash: submissionPayloadHash('Show everything', []) } : null,
      addMessage: async input => {
        if (failWrite && input.role === 'jarvis') throw new Error('write failed');
        const message = { id: String(messages.length + 1), at: new Date(), ...input } as unknown as ConversationMessage;
        messages.push(message);
        stored.push(message);
        return message;
      },
    });
    const send = (payload: object) => app.inject({ method: 'POST', url: '/conversation/sessions/7/turns', headers, payload });
    const events = (turn: string) => app.inject({ method: 'GET', url: `/conversation/sessions/7/turns/${turn}/events`, headers });

    const first = await send({ text: 'Show everything', submissionId });
    expect(first.body).toContain('event: done');
    failWrite = true;
    const unsavedTurn = String(messages.length + 1);
    const unsaved = await send({ text: 'This write fails' });
    expect(unsaved.body).toContain('event: error');
    failWrite = false;
    // Six turns of two maximum replies pass 64 MiB, so the first turn gives up its replay.
    let newest = '';
    for (let index = 0; index < 6; index += 1) {
      newest = String(messages.length + 1);
      expect((await send({ text: `Large ${index}` })).body).toContain('event: done');
    }

    const gone = await events('1');
    expect([gone.statusCode, gone.json().error]).toEqual([404,
      'This reply cannot be reattached. Check saved conversation and action status before trying again.']);
    expect((await events(newest)).statusCode).toBe(200);
    const kept = await events(unsavedTurn);
    expect(kept.body).toBe(unsaved.body);
    expect(kept.body).toContain('Words that were never saved.');

    const before = [asked, messages.length];
    const retried = await send({ text: 'Show everything', submissionId });
    expect([retried.statusCode, retried.json().code, retried.json().messageId, retried.json().turnId])
      .toEqual([409, 'submission_received', '1', undefined]);
    const stopped = await app.inject({ method: 'POST', url: '/conversation/sessions/7/turns/1/cancel', headers });
    expect(stopped.json()).toEqual({ cancelled: false });
    expect([asked, messages.length]).toEqual(before);

    const history = await app.inject({ method: 'GET', url: '/conversation/history?sessionId=7&limit=100', headers });
    const saved = (history.json() as { messages: { id: string; role: string; blocks?: unknown }[] }).messages
      .find(message => message.role === 'jarvis')!;
    expect(saved.blocks).toEqual(windows.map(window => window.block));
  }, 180_000);

  it('does not show an obsolete block an older round settled late under the reply of the corrected request', async () => {
    const { app, turn, messages } = setup(async function* (server) {
      server.chatBlocks.add('7', finalizeChatBlock({ ...forecastInput, title: 'Thursday (obsolete)' }), Date.now(), '3');
      server.chatBlocks.add('7', finalizeChatBlock({ ...forecastInput, title: 'Friday (corrected)' }), Date.now(), '9');
      yield 'Friday is mostly cloudy.';
    });
    for (let id = 1; id <= 8; id += 1) {
      messages.push({ id: String(id), sessionId: '7', role: id % 2 ? 'dan' : 'jarvis', text: `Earlier ${id}`, model: null, at: new Date() } as ConversationMessage);
    }
    const done = (await turn()).at(-1)!;
    expect(done.name).toBe('done');
    expect((done.data.blocks as Array<{ title: string }>).map(block => block.title)).toEqual(['Friday (corrected)']);
    expect((messages.at(-1)!.blocks as Array<{ title: string }>).map(block => block.title)).toEqual(['Friday (corrected)']);
    expect(app.chatBlocks.take('7')).toEqual([]);
  });

  it('leaves a reply without blocks alone and drops blocks of a failed turn', async () => {
    const first = setup(async function* () { yield 'Just text.'; });
    expect((await first.turn()).at(-1)!.data).not.toHaveProperty('blocks');
    // eslint-disable-next-line require-yield
    const failed = setup(async function* (app) { app.chatBlocks.add('7', finalizeChatBlock(forecastInput)); throw new Error('provider failed'); });
    expect((await failed.turn()).at(-1)!.name).toBe('error');
    expect(failed.app.chatBlocks.take('7')).toEqual([]);
  });

  it('keeps the blocks beside a told warning when the turn ended in a failed read or an unconfirmed write, and not beside a bare error', async () => {
    const warning = 'I couldn\'t finish writing the reply. That didn\'t work. I couldn\'t confirm whether that went through.';
    const shown = async (app: ReturnType<typeof buildApp>) => {
      // The real tool, so its own note for the model is what would leak if anything copied it into the reply.
      const note = await showInChatTool.execute(forecastInput, toolRequest(app, { 'x-jarvis-message-id': '1' }), new AbortController().signal);
      return JSON.stringify(note);
    };
    for (const kind of ['reply_not_written', 'cut_off', 'took_too_long'] as const) {
      const inner: { note?: string } = {};
      // eslint-disable-next-line require-yield
      const { turn, messages } = setup(async function* (app) {
        inner.note = await shown(app);
        throw new PiGatewayError(kind === 'took_too_long' ? 'pi_timeout' : 'pi_failed', kind, { receipt: warning, words: warning });
      });
      const events = await turn();
      expect(events.map(event => event.name)).not.toContain('error');
      const done = events.at(-1)!;
      expect(done.name).toBe('done');
      expect(done.data).toMatchObject({ text: warning, replyIncomplete: true });
      expect(done.data.blocks).toHaveLength(1);
      expect(messages.at(-1)).toMatchObject({ role: 'jarvis', text: warning });
      expect(messages.at(-1)!.blocks).toEqual(done.data.blocks);
      expect(inner.note).toMatch(/block will appear/iu);
      expect(JSON.stringify(done.data)).not.toMatch(/block will appear|already shows|marked partial/iu);
    }
    // eslint-disable-next-line require-yield
    const bare = setup(async function* (app) { await shown(app); throw new PiGatewayError('pi_failed', 'cut_off', { words: warning }); });
    expect((await bare.turn()).at(-1)!.name).toBe('error');
    expect(bare.app.chatBlocks.take('7')).toEqual([]);
  });

  it('waits for exact-turn approval reconciliation before storing and queuing the reply', async () => {
    let release!: () => void;
    const approval = new Promise<void>((resolve) => { release = resolve; });
    const awaited: string[] = [];
    let assistantStored = false;
    const fixture = setup(async function* () { yield 'Exact turn reply.'; }, 'chat', {
      awaitApproval: async (turnMessageId) => {
        awaited.push(turnMessageId);
        await approval;
      },
      onAssistantStored: () => { assistantStored = true; },
    });

    const pending = fixture.turn();
    await vi.waitFor(() => expect(awaited).toEqual(['1']));
    expect(assistantStored).toBe(false);
    release();
    const events = await pending;
    expect(events.at(-1)?.name).toBe('done');
    expect(assistantStored).toBe(true);
  });

  it('preserves pushDelivery abandoned on conversation history when present', async () => {
    const store = {
      getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
      getHistory: async () => ({
        messages: [
          {
            id: '10', sessionId: '7', role: 'jarvis', text: 'Failed push', model: 'pi', at: new Date(),
            channel: 'chat', language: 'en', interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [],
            pushDelivery: 'abandoned' as const,
          },
          {
            id: '11', sessionId: '7', role: 'jarvis', text: 'Delivered push', model: 'pi', at: new Date(),
            channel: 'chat', language: 'en', interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [],
          },
        ],
        nextCursor: null,
      }),
    } as unknown as ConversationStore;
    const app = buildApp(config, undefined, {
      modules: [createConversationModule()],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      conversationStore: store,
    });
    apps.push(app);
    const history = await app.inject({
      method: 'GET', url: '/conversation/history?sessionId=7',
      headers: { authorization: 'Bearer a.b.c' },
    });
    expect(history.statusCode).toBe(200);
    const rows = history.json().messages as Array<{ id: string; pushDelivery?: string }>;
    expect(rows.find(m => m.id === '10')?.pushDelivery).toBe('abandoned');
    expect(rows.find(m => m.id === '11')?.pushDelivery).toBeUndefined();
  });
});
