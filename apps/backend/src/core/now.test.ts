import { randomUUID } from 'node:crypto';
import http from 'node:http';
import Fastify, { type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isNowSseEvent, type JarvisActivityEvent, type WorkspaceSnapshot } from '@jarvis/contracts';
import { createEventHub } from './event-hub.js';
import { UiNavigationBroker } from '../ui-navigation/index.js';
import { boardFrameWindowMs, coalesceBoardFrames, registerNowRoutes, type NowFeedUpdate } from './now.js';
import { registerWorkspaceCommandRoutes, WorkspaceCommandBroker } from './workspace-commands.js';
import { createTrustedCalendarAvailability } from './workspace-control-v2.js';
import { windowsTurn, type WindowsTurnOrigin } from './windows-origin.js';

interface ParsedSseFrame {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

interface SseStream {
  readonly nextEvent: () => Promise<ParsedSseFrame>;
  readonly ended: Promise<void>;
  readonly close: () => void;
}

function openSse(baseUrl: string, path: string, headers: Record<string, string> = {}): Promise<SseStream> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers,
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Unexpected SSE status ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      let buffer = '';
      const queue: ParsedSseFrame[] = [];
      const waiters: Array<(event: ParsedSseFrame) => void> = [];
      const push = (event: ParsedSseFrame) => {
        const waiter = waiters.shift();
        if (waiter) waiter(event);
        else queue.push(event);
      };
      res.on('data', (chunk: string) => {
        buffer += chunk;
        while (true) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary === -1) break;
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!raw.trim() || raw.startsWith(':')) continue;
          let eventName = '';
          const dataLines: string[] = [];
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!eventName || dataLines.length === 0) continue;
          push({ event: eventName, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
        }
      });
      let resolveEnded!: () => void;
      const ended = new Promise<void>((done) => {
        resolveEnded = done;
      });
      res.once('end', resolveEnded);
      res.once('close', resolveEnded);
      resolve({
        nextEvent: () => new Promise<ParsedSseFrame>((accept, decline) => {
          const queued = queue.shift();
          if (queued) {
            accept(queued);
            return;
          }
          const timer = setTimeout(() => decline(new Error('Timed out waiting for SSE event')), 3_000);
          waiters.push((event) => {
            clearTimeout(timer);
            accept(event);
          });
        }),
        ended,
        close: () => {
          res.destroy();
          req.destroy();
        },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('GET /now/events board frames', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('sends a burst of changes as one frame now and the latest one after the window', () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const frames = coalesceBoardFrames((projectId, version) => { sent.push(`${projectId}:${version}`); });
    // Each webhook of a CI run is one change; every frame makes the phone read the board and overview again.
    for (let version = 1; version <= 20; version += 1) frames.push('2', version);
    frames.push('3', 1);
    expect(sent).toEqual(['2:1', '3:1']);
    vi.advanceTimersByTime(boardFrameWindowMs);
    expect(sent).toEqual(['2:1', '3:1', '2:20']);
    vi.advanceTimersByTime(boardFrameWindowMs);
    frames.push('2', 21);
    frames.push('2', 22);
    expect(sent).toEqual(['2:1', '3:1', '2:20', '2:21']);
    frames.stop();
    vi.advanceTimersByTime(boardFrameWindowMs);
    expect(sent).toHaveLength(4);
  });
});

describe('GET /now/events workspace-ready handshake (#2563)', () => {
  const owner = 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef';
  const openStreams: SseStream[] = [];
  let app: ReturnType<typeof Fastify> | undefined;

  afterEach(async () => {
    for (const stream of openStreams.splice(0)) stream.close();
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  async function startApp(clock: number | (() => number) = Date.parse('2026-04-19T09:00:00.000Z')) {
    const nowFn = typeof clock === 'function' ? clock : () => clock;
    const broker = new WorkspaceCommandBroker(nowFn);
    const nowEventHub = createEventHub<NowFeedUpdate>();
    app = Fastify();
    app.decorate('ownerObjectId', owner);
    app.decorate('workspaceCommands', broker);
    app.decorate('uiNavigation', new UiNavigationBroker({ logger: app.log }));
    app.decorate('nowEventHub', nowEventHub);
    app.decorate('jarvisActivityHub', createEventHub<JarvisActivityEvent>());
    app.decorate('shutdownConnections', new Set<() => void>());
    app.decorate('isStopping', false);
    app.decorate('jarvisTools', { list: () => [] });
    app.addHook('onRequest', async (request: FastifyRequest) => {
      request.principal = {
        objectId: owner,
        tenantId: 'tenant-1',
        displayName: 'Test Owner',
      };
    });
    registerNowRoutes(app);
    registerWorkspaceCommandRoutes(app);
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    return { app, broker, nowEventHub, address };
  }

  it('keeps the legacy browser activity finish shape and passes receipt details to native clients', async () => {
    const { app: server, address } = await startApp();
    const browser = await openSse(address, '/now/events?client=browser');
    const native = await openSse(address, '/now/events', { 'x-jarvis-windows-client': randomUUID() });
    openStreams.push(browser, native);
    await Promise.all([browser.nextEvent(), native.nextEvent()]);
    const finish = { type: 'tool-call-finished', activityId: randomUUID(), source: 'chat',
      toolName: 'mail_send', messageId: '100', outcome: 'error' } as const;
    server.jarvisActivityHub.publish({ ...finish, outcomeUnknown: true });
    expect(await browser.nextEvent()).toEqual({ event: 'jarvis-activity', data: finish });
    expect(await native.nextEvent()).toEqual({ event: 'jarvis-activity', data: { ...finish, outcomeUnknown: true } });
  });

  it('only sends Mail receipts to Windows sessions, even when a browser copies the client header',async () => {
    const {address,nowEventHub} = await startApp();
    const headers = {'x-jarvis-windows-client':randomUUID()};
    const desktop = await openSse(address,'/now/events',headers);
    const browser = await openSse(address,'/now/events?client=browser',headers);
    openStreams.push(desktop,browser);
    await Promise.all([desktop.nextEvent(),browser.nextEvent()]);
    const data = {accountId:'test',receipt:{sendId:randomUUID(),status:'queued' as const,cancelUntil:new Date().toISOString()}};
    nowEventHub.publish({type:'mail_send_receipt',data});
    nowEventHub.publish({type:'settings_changed',scope:'models'});
    expect(await desktop.nextEvent()).toEqual({event:'mail_send_receipt',data});
    expect((await browser.nextEvent()).event).toBe('settings_changed');
  });

  it('echoes htmlDelivery on workspace-ready only to a stream that asked for it', async () => {
    const { address } = await startApp();
    const asking = await openSse(address, '/now/events', { 'x-jarvis-html-delivery': '1' });
    const askingWindows = await openSse(address, '/now/events', { 'x-jarvis-windows-client': randomUUID(), 'x-jarvis-html-delivery': '1' });
    const legacy = await openSse(address, '/now/events', { 'x-jarvis-windows-client': randomUUID() });
    const wrongValue = await openSse(address, '/now/events', { 'x-jarvis-html-delivery': 'true' });
    openStreams.push(asking, askingWindows, legacy, wrongValue);
    const [askingReady, askingWindowsReady, legacyReady, wrongReady] =
      await Promise.all([asking, askingWindows, legacy, wrongValue].map((stream) => stream.nextEvent()));
    for (const ready of [askingReady, askingWindowsReady, legacyReady, wrongReady]) expect(isNowSseEvent(ready)).toBe(true);
    expect(askingReady!.data).toMatchObject({ htmlDelivery: true });
    expect(askingWindowsReady!.data).toMatchObject({ htmlDelivery: true, windowsControlVersion: 2 });
    expect(legacyReady!.data).not.toHaveProperty('htmlDelivery');
    expect(wrongReady!.data).not.toHaveProperty('htmlDelivery');
  });

  it('advertises windowsControlVersion: 2 on workspace-ready only for authenticated Windows clients and passes isNowSseEvent', async () => {
    const { address } = await startApp();
    const clientId = randomUUID();

    const windowsStream = await openSse(address, '/now/events', {
      'x-jarvis-windows-client': clientId,
    });
    openStreams.push(windowsStream);
    const windowsReady = await windowsStream.nextEvent();
    expect(isNowSseEvent(windowsReady)).toBe(true);
    expect(windowsReady.event).toBe('workspace-ready');
    expect(windowsReady.data.windowsControlVersion).toBe(2);
    expect(windowsReady.data.windowsTurnOrigin).toBe(true);
    expect(windowsReady.data.windowsVoiceTab).toBe(false);
    expect(windowsReady.data.pcHost).toBeUndefined();

    // Windows client with voice panel browser + PC host emits windowsVoiceTab: true and pcHost: true.
    const fullWindowsStream = await openSse(address, '/now/events', {
      'x-jarvis-windows-client': randomUUID(),
      'x-jarvis-panel-browser': '1',
      'x-jarvis-pc-host': '1',
    });
    openStreams.push(fullWindowsStream);
    const fullWindowsReady = await fullWindowsStream.nextEvent();
    expect(isNowSseEvent(fullWindowsReady)).toBe(true);
    expect(fullWindowsReady.event).toBe('workspace-ready');
    expect(fullWindowsReady.data).toMatchObject({
      windowsControlVersion: 2,
      windowsTurnOrigin: true,
      windowsVoiceTab: true,
      pcHost: true,
    });

    // Windows client with voice panel browser and no PC host omits pcHost.
    const voiceOnlyStream = await openSse(address, '/now/events', {
      'x-jarvis-windows-client': randomUUID(),
      'x-jarvis-panel-browser': '1',
    });
    openStreams.push(voiceOnlyStream);
    const voiceOnlyReady = await voiceOnlyStream.nextEvent();
    expect(isNowSseEvent(voiceOnlyReady)).toBe(true);
    expect(voiceOnlyReady.data).toMatchObject({
      windowsControlVersion: 2,
      windowsTurnOrigin: true,
      windowsVoiceTab: true,
    });
    expect(voiceOnlyReady.data.pcHost).toBeUndefined();

    // Real Node global fetch shape (matches apps/windows/electron/owner-service.mjs):
    // Node/undici sends `sec-fetch-mode: cors` alone without `sec-fetch-site`, `sec-fetch-dest`, or `origin`.
    const nodeFetchShapeStream = await openSse(address, '/now/events', {
      'x-jarvis-windows-client': randomUUID(),
      'sec-fetch-mode': 'cors',
    });
    openStreams.push(nodeFetchShapeStream);
    const nodeFetchShapeReady = await nodeFetchShapeStream.nextEvent();
    expect(isNowSseEvent(nodeFetchShapeReady)).toBe(true);
    expect(nodeFetchShapeReady.data).toMatchObject({
      windowsControlVersion: 2,
      windowsTurnOrigin: true,
      windowsVoiceTab: false,
    });
    nodeFetchShapeStream.close();

    // Verify actual loopback globalThis.fetch with x-jarvis-windows-client also receives v2 workspace-ready.
    const liveFetchController = new AbortController();
    const liveFetchResponse = await fetch(`${address}/now/events`, {
      headers: { accept: 'text/event-stream', 'x-jarvis-windows-client': randomUUID() },
      signal: liveFetchController.signal,
    });
    expect(liveFetchResponse.status).toBe(200);
    const liveReader = liveFetchResponse.body?.getReader();
    expect(liveReader).toBeDefined();
    let liveBuffer = '';
    while (!liveBuffer.includes('\n\n')) {
      const chunk = await liveReader!.read();
      if (chunk.done) break;
      liveBuffer += Buffer.from(chunk.value).toString('utf8');
    }
    liveFetchController.abort();
    await liveReader?.cancel().catch(() => {});
    const liveDataLine = liveBuffer.split('\n').find((line) => line.startsWith('data: '));
    expect(liveDataLine).toBeDefined();
    const liveReadyPayload = JSON.parse(liveDataLine!.slice(6)) as Record<string, unknown>;
    expect(liveReadyPayload).toMatchObject({ windowsControlVersion: 2, windowsTurnOrigin: true });

    // Browser query param, Origin header, same-origin browser fetch metadata + UUID, iPhone (no header), and invalid UUID must NEVER get v2.
    const nonWindowsCases: Array<{ path: string; headers: Record<string, string> }> = [
      { path: '/now/events?client=browser', headers: {} },
      { path: '/now/events', headers: { origin: 'https://jarvis.example.test' } },
      { path: '/now/events', headers: { 'sec-fetch-mode': 'cors' } },
      { path: '/now/events', headers: {} },
      { path: '/now/events', headers: { 'x-jarvis-windows-client': clientId, origin: 'https://evil.example' } },
      { path: '/now/events?client=browser', headers: { 'x-jarvis-windows-client': clientId } },
      { path: '/now/events', headers: { 'x-jarvis-windows-client': clientId, 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin' } },
      { path: '/now/events', headers: { 'x-jarvis-windows-client': clientId, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } },
      { path: '/now/events', headers: { 'x-jarvis-windows-client': clientId, 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty' } },
      { path: '/now/events', headers: { 'x-jarvis-windows-client': clientId, 'sec-fetch-mode': 'navigate', 'sec-fetch-user': '?1' } },
      { path: '/now/events', headers: { 'x-jarvis-windows-client': 'not-a-uuid' } },
    ];

    for (const testCase of nonWindowsCases) {
      const stream = await openSse(address, testCase.path, testCase.headers);
      openStreams.push(stream);
      const ready = await stream.nextEvent();
      expect(isNowSseEvent(ready)).toBe(true);
      expect(ready.event).toBe('workspace-ready');
      expect(ready.data.windowsControlVersion).toBeUndefined();
      expect(ready.data.windowsTurnOrigin).toBeUndefined();
      expect(ready.data.windowsVoiceTab).toBeUndefined();
      expect(ready.data.pcHost).toBeUndefined();
      stream.close();
    }
  });

  it('rejects a version 2 snapshot from a non-Windows stream and delivers v2 commands end-to-end on Windows SSE', async () => {
    const nowMs = Date.parse('2026-04-19T09:00:00.000Z');
    const { app: server, broker, address } = await startApp(nowMs);
    const clientId = randomUUID();

    const browserStream = await openSse(address, '/now/events?client=browser');
    openStreams.push(browserStream);
    const browserReady = await browserStream.nextEvent();
    if (browserReady.event !== 'workspace-ready') throw new Error('expected workspace-ready');

    const v2Snapshot: WorkspaceSnapshot = {
      windows: [],
      contextPanelOpen: false,
      device: { kind: 'desktop' },
      controlContext: {
        version: 2,
        revision: 'rev-1',
        surface: 'today',
        targets: [
          { ref: 'tg-focus', label: 'Focus mode', actions: ['enable', 'disable'], checked: false },
        ],
        recent: [],
        showData: [
          { topic: 'calendar', periods: ['today', 'tomorrow'], filters: ['free'] },
        ],
      },
    };

    const rejected = await server.inject({
      method: 'POST',
      url: '/now/workspace/state',
      payload: { sessionId: browserReady.data.sessionId, ...v2Snapshot },
    });
    expect(rejected.statusCode).toBe(409);

    const windowsStream = await openSse(address, '/now/events', {
      'x-jarvis-windows-client': clientId,
    });
    openStreams.push(windowsStream);
    const windowsReady = await windowsStream.nextEvent();
    if (windowsReady.event !== 'workspace-ready') throw new Error('expected workspace-ready');

    const accepted = await server.inject({
      method: 'POST',
      url: '/now/workspace/state',
      headers: { 'x-jarvis-windows-client': clientId },
      payload: { sessionId: windowsReady.data.sessionId, ...v2Snapshot },
    });
    expect(accepted.statusCode).toBe(204);

    const origin: WindowsTurnOrigin = { ownerId: owner, clientId, surface: 'desktop' };
    const bound = windowsTurn.run(origin, () => broker.bindWindowsControlV2(origin));
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    const availability = createTrustedCalendarAvailability({
      timeZone: 'Europe/Copenhagen',
      start: '2026-04-18T22:00:00.000Z',
      end: '2026-04-19T22:00:00.000Z',
      minimumMinutes: 60,
      slots: [{ start: '2026-04-19T12:00:00.000Z', end: '2026-04-19T13:30:00.000Z' }],
    }, { period: 'today', expectedTimeZone: 'Europe/Copenhagen', nowMs });

    const dispatchPromise = windowsTurn.run(origin, () => broker.dispatchWindowsShowDataV2(
      bound.value,
      { topic: 'calendar', period: 'today', filter: 'free', availability },
      new AbortController().signal,
      { expectedTimeZone: 'Europe/Copenhagen' },
    ));

    const commandEvent = await windowsStream.nextEvent();
    expect(isNowSseEvent(commandEvent)).toBe(true);
    expect(commandEvent.event).toBe('workspace-command');
    if (!isNowSseEvent(commandEvent) || commandEvent.event !== 'workspace-command') {
      throw new Error('expected workspace-command');
    }
    expect(commandEvent.data.command).toMatchObject({
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      filter: 'free',
    });

    const windowsSessionId = String(windowsReady.data.sessionId);

    // Spoofed Windows client header on ack must be rejected with 409.
    const spoofedAck = await server.inject({
      method: 'POST',
      url: `/now/workspace/commands/${commandEvent.data.command.commandId}/ack`,
      headers: { 'x-jarvis-windows-client': randomUUID() },
      payload: { sessionId: windowsSessionId, applied: true },
    });
    expect(spoofedAck.statusCode).toBe(409);

    // Contradictory applied:true + outcome/reason acks must return 400 without mutating or settling the pending command.
    const contradictoryOutcomeAck = await server.inject({
      method: 'POST',
      url: `/now/workspace/commands/${commandEvent.data.command.commandId}/ack`,
      payload: { sessionId: windowsSessionId, applied: true, outcome: 'refused' },
    });
    expect(contradictoryOutcomeAck.statusCode).toBe(400);

    const contradictoryReasonAck = await server.inject({
      method: 'POST',
      url: `/now/workspace/commands/${commandEvent.data.command.commandId}/ack`,
      payload: { sessionId: windowsSessionId, applied: true, reason: 'Client refused' },
    });
    expect(contradictoryReasonAck.statusCode).toBe(400);

    // Real Windows client ack (headerless { sessionId, applied: true } matching workspace-feed.mjs) still settles cleanly.
    const realAck = await server.inject({
      method: 'POST',
      url: `/now/workspace/commands/${commandEvent.data.command.commandId}/ack`,
      payload: { sessionId: windowsSessionId, applied: true },
    });
    expect(realAck.statusCode).toBe(204);

    const receipt = await dispatchPromise;
    expect(receipt).toEqual({
      applied: true,
      clientId,
      commandDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      commandId: commandEvent.data.command.commandId,
      ownerId: owner,
      operation: 'show-data',
      topic: 'calendar',
      period: 'today',
      filter: 'free',
      sessionId: windowsSessionId,
    });
  });

  it('recovers idle stale Windows SSE snapshots after standby or shorter expiry via bounded reconnect without disrupting unrelated clients', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let nowMs = Date.parse('2026-04-19T09:00:00.000Z');
      const { app: server, broker, nowEventHub, address } = await startApp(() => nowMs);
      const clientA = randomUUID();
      const clientB = randomUUID();
      const originA: WindowsTurnOrigin = { ownerId: owner, clientId: clientA, surface: 'desktop' };

      const v2Snapshot: WorkspaceSnapshot = {
        windows: [],
        contextPanelOpen: false,
        device: { kind: 'desktop' },
        controlContext: {
          version: 2,
          revision: 'rev-1',
          surface: 'today',
          targets: [{ ref: 'btn-sync', label: 'Sync', actions: ['activate'] }],
          recent: [],
          showData: [{ topic: 'steps', periods: ['today'] }],
        },
      };

      const browserStream = await openSse(address, '/now/events?client=browser');
      openStreams.push(browserStream);
      await browserStream.nextEvent();

      const windowsStreamB = await openSse(address, '/now/events', { 'x-jarvis-windows-client': clientB });
      openStreams.push(windowsStreamB);
      const readyB = await windowsStreamB.nextEvent();
      if (readyB.event !== 'workspace-ready') throw new Error('expected workspace-ready');
      expect((await server.inject({
        method: 'POST',
        url: '/now/workspace/state',
        headers: { 'x-jarvis-windows-client': clientB },
        payload: { sessionId: readyB.data.sessionId, ...v2Snapshot },
      })).statusCode).toBe(204);

      const windowsStreamA = await openSse(address, '/now/events', { 'x-jarvis-windows-client': clientA });
      openStreams.push(windowsStreamA);
      const readyA1 = await windowsStreamA.nextEvent();
      if (readyA1.event !== 'workspace-ready') throw new Error('expected workspace-ready');
      expect((await server.inject({
        method: 'POST',
        url: '/now/workspace/state',
        headers: { 'x-jarvis-windows-client': clientA },
        payload: { sessionId: readyA1.data.sessionId, ...v2Snapshot },
      })).statusCode).toBe(204);

      const initialBoundA = windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA));
      expect(initialBoundA.ok).toBe(true);
      if (!initialBoundA.ok) return;

      // 1. Standby simulation: wall clock advances 35 minutes while client SSE stays open; clientB stays fresh.
      nowMs += 35 * 60_000;
      expect((await server.inject({
        method: 'POST',
        url: '/now/workspace/state',
        headers: { 'x-jarvis-windows-client': clientB },
        payload: { sessionId: readyB.data.sessionId, ...v2Snapshot },
      })).statusCode).toBe(204);

      // Next 25s heartbeat proactively closes ONLY the idle stale Windows stream (clientA).
      await vi.advanceTimersByTimeAsync(25_000);
      await windowsStreamA.ended;

      // Unrelated browser and fresh Windows clientB streams remain open and receive live events (including scoped settings_changed).
      nowEventHub.publish({ type: 'settings_changed' });
      nowEventHub.publish({ type: 'settings_changed', scope: 'models' });
      expect((await browserStream.nextEvent())).toEqual({ event: 'settings_changed', data: {} });
      expect((await windowsStreamB.nextEvent())).toEqual({ event: 'settings_changed', data: {} });
      nowEventHub.publish({ type: 'refresh' });
      expect((await browserStream.nextEvent()).event).toBe('now');
      expect((await windowsStreamB.nextEvent()).event).toBe('now');

      // Installed df73dd0ae clientA reconnects on stream EOF, receives a new sessionId, and posts a fresh snapshot.
      const windowsStreamA2 = await openSse(address, '/now/events', { 'x-jarvis-windows-client': clientA });
      openStreams.push(windowsStreamA2);
      const readyA2 = await windowsStreamA2.nextEvent();
      if (readyA2.event !== 'workspace-ready') throw new Error('expected workspace-ready');
      expect(readyA2.data.sessionId).not.toBe(readyA1.data.sessionId);
      expect((await server.inject({
        method: 'POST',
        url: '/now/workspace/state',
        headers: { 'x-jarvis-windows-client': clientA },
        payload: { sessionId: readyA2.data.sessionId, ...v2Snapshot },
      })).statusCode).toBe(204);

      // Prior binding cannot silently substitute onto the new session; fresh bind succeeds.
      expect(windowsTurn.run(originA, () => broker.validateWindowsControlV2(
        initialBoundA.value,
        { revision: 'rev-1', ref: 'btn-sync', action: 'activate' },
      ))).toMatchObject({ ok: false, code: 'session_changed' });
      expect(windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA)).ok).toBe(true);

      // 2. Shorter expiry (60s) on an idle 5-minute-old snapshot fails closed with stale_snapshot (no replay/weakening)
      //    and triggers bounded SSE reconnect so clientA recovers a fresh snapshot without user UI mutation.
      nowMs += 5 * 60_000;
      expect(windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA, { maxSnapshotAgeMs: 60_000 })))
        .toMatchObject({ ok: false, code: 'stale_snapshot' });
      await windowsStreamA2.ended;

      const windowsStreamA3 = await openSse(address, '/now/events', { 'x-jarvis-windows-client': clientA });
      openStreams.push(windowsStreamA3);
      const readyA3 = await windowsStreamA3.nextEvent();
      if (readyA3.event !== 'workspace-ready') throw new Error('expected workspace-ready');
      expect(readyA3.data.sessionId).not.toBe(readyA2.data.sessionId);
      expect((await server.inject({
        method: 'POST',
        url: '/now/workspace/state',
        headers: { 'x-jarvis-windows-client': clientA },
        payload: { sessionId: readyA3.data.sessionId, ...v2Snapshot },
      })).statusCode).toBe(204);
      expect(windowsTurn.run(originA, () => broker.bindWindowsControlV2(originA, { maxSnapshotAgeMs: 60_000 })).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
