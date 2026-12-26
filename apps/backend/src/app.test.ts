import { Writable } from 'node:stream';
import { ContainerClient } from '@azure/storage-blob';
import sql from 'mssql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type BuildAppOptions } from './app.js';
import { loadConfig } from './config.js';
import type { ConversationStore } from './core/conversation-store.js';
import { coreModule } from './core/index.js';
import { createRecipeModule } from './core/recipe-management.js';
import { ConversationAttachmentStore } from './database/conversation-attachment-store.js';
import { createLogger } from './logging.js';
import { createSystemStatusReader } from './system-status.js';
import type { WatchTranscriber } from './voice/watch-transcription.js';

const staticOrigin = 'https://fixture.azurestaticapps.net';
const config = loadConfig({ STATIC_WEB_APP_ORIGIN: staticOrigin });
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.useRealTimers();
});

function fixture(options: BuildAppOptions = {}) {
  const records: string[] = [];
  const sink = { trackTrace: vi.fn(), flush: vi.fn(async () => {}), shutdown: vi.fn(async () => {}) };
  const output = new Writable({ write(chunk: Buffer, _encoding, done) { records.push(chunk.toString()); done(); } });
  const app = buildApp(config, createLogger(config, sink, output), {
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan Aakesen' }),
    ...options,
  });
  apps.push(app);
  return { app, records, sink };
}

function attachmentStoreFixture() {
  const store = new ConversationAttachmentStore({
    pool: new sql.ConnectionPool({ server: 'fixture.invalid', database: 'fixture' }),
    container: new ContainerClient('https://fixture.blob.core.windows.net/attachments'),
    storageAccount: 'fixturestore',
    artifacts: { privateReadUrl: async () => 'https://fixture.invalid/unused' },
    retentionDays: 30,
  });
  const cleanupExpired = vi.spyOn(store, 'cleanupExpired').mockResolvedValue(0);
  return { store, cleanupExpired };
}

describe('Fastify backend', () => {
  it('allows production reminders without a browser origin', () => {
    const native = loadConfig({ NODE_ENV: 'production', JARVIS_PUSH_ENABLED: 'true', JARVIS_PROACTIVE_ENABLED: 'true' });
    expect(native.pushEnabled && native.proactiveEnabled).toBe(true);
    expect(native.staticWebAppOrigin).toBeUndefined();
  });

  it('ends generic conversation sessions without wall-clock voice usage', async () => {
    const endSession = vi.fn(async () => true);
    const onConversationSessionEnded = vi.fn();
    const { app } = fixture({
      conversationStore: { endSession } as unknown as ConversationStore,
      onConversationSessionEnded,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/conversation/sessions/7/end',
      headers: { authorization: 'Bearer a.b.c' },
    });

    expect(response.statusCode).toBe(204);
    expect(endSession).toHaveBeenCalledWith('7', { allowWallClockFallback: false });
    expect(onConversationSessionEnded).toHaveBeenCalledWith('7');
  });

  it('protects watch transcription and rejects unsafe audio without logging content', async () => {
    const transcribe = vi.fn<WatchTranscriber>(async () => 'private transcript');
    const { app, records } = fixture({ watchTranscriber: transcribe });
    const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
    const call = (payload: unknown, authenticated = true) => app.inject({
      method: 'POST', url: '/watch/transcribe', headers: authenticated ? headers : {}, payload,
    });
    expect((await call({ audio: 'AAA=' }, false)).statusCode).toBe(401);
    for (const audio of ['', 'a===', 'AB==', 'AA==', 'AAAA\n', Buffer.alloc(2_880_002).toString('base64')]) {
      expect((await call({ audio })).statusCode).toBe(400);
    }
    expect((await call({ audio: 'AAA=', extra: true })).statusCode).toBe(400);
    const response = await call({ audio: 'AAA=' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ text: 'private transcript' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(transcribe).toHaveBeenCalledOnce();
    expect(transcribe.mock.calls[0]?.[0]).toEqual(Buffer.from([0, 0]));
    expect(records.join('')).not.toContain('private transcript');
    transcribe.mockRejectedValueOnce(new Error('private provider details'));
    expect((await call({ audio: 'AAA=' })).statusCode).toBe(503);
    expect(records.join('')).not.toContain('private provider details');
    expect((await call({ audio: Buffer.alloc(2_880_000).toString('base64') })).statusCode).toBe(200);
    expect((await call({ audio: 'A'.repeat(3_850_000) })).statusCode).toBe(413);
  });

  // Each fixture boots a full app (about 0.5 s of CPU on a fast machine, 1 s or more on a CI runner), so the
  // checks below get their own tests instead of stacking four boots inside one 5 s limit.
  it('refuses non-owner principals and reports an unconfigured transcriber', async () => {
    const transcribe = vi.fn<WatchTranscriber>(async () => 'private transcript');
    const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
    const agent = fixture({ auth: async () => ({ kind: 'jarvis-agent', objectId: 'agent', tenantId: 'tenant' }), watchTranscriber: transcribe });
    expect((await agent.app.inject({ method: 'POST', url: '/watch/transcribe', headers, payload: { audio: 'AAA=' } })).statusCode).toBe(403);
    const unavailable = fixture();
    expect((await unavailable.app.inject({ method: 'POST', url: '/watch/transcribe', headers, payload: { audio: 'AAA=' } })).statusCode).toBe(503);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('limits concurrent watch transcriptions before reading a large body', async () => {
    const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
    let release!: () => void;
    let bothStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { bothStarted = resolve; });
    let active = 0;
    const limited = fixture({ watchTranscriber: async () => {
      if (++active === 2) bothStarted();
      await gate;
      return '';
    } });
    const pending = [1, 2].map(() => Promise.resolve(limited.app.inject({
      method: 'POST', url: '/watch/transcribe', headers, payload: { audio: 'AAA=' },
    })));
    try {
      await started;
      const busy = await limited.app.inject({
        method: 'POST', url: '/watch/transcribe',
        headers: { ...headers, 'content-type': 'application/json' }, payload: 'x'.repeat(3_850_000),
      });
      expect(busy.statusCode).toBe(429);
    } finally {
      release();
      await Promise.all(pending);
    }
    expect((await limited.app.inject({ method: 'POST', url: '/watch/transcribe', headers, payload: { audio: 'AAA=' } })).statusCode).toBe(200);
  });
  it('allows a slow Watch upload and gives recognition its own deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let beginUpload!: () => void;
    const uploading = new Promise<void>(resolve => { beginUpload = resolve; });
    let beginRecognition!: () => void;
    const recognizing = new Promise<void>(resolve => { beginRecognition = resolve; });
    const { app } = fixture({ watchTranscriber: async () => {
      beginRecognition();
      await new Promise(resolve => setTimeout(resolve, 12_000));
      return 'finished';
    } });
    app.addHook('preParsing', async (_request, _reply, payload) => {
      beginUpload();
      await new Promise(resolve => setTimeout(resolve, 25_000));
      return payload;
    });
    const pending = Promise.resolve(app.inject({
      method: 'POST', url: '/watch/transcribe', payload: { audio: 'AAA=' },
      headers: { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` },
    }));
    await uploading;
    await vi.advanceTimersByTimeAsync(25_000);
    await recognizing;
    await vi.advanceTimersByTimeAsync(12_000);
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ text: 'finished' });
  });

  it('times out a non-cooperative transcription at 20 seconds and releases capacity', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let signal: AbortSignal | undefined;
    const transcribe = vi.fn<WatchTranscriber>(async (_audio, requestSignal, stage) => {
      signal = requestSignal;
      stage?.('token_acquired');
      stage?.('transcription_requested');
      started();
      return new Promise(() => {});
    });
    const { app, records } = fixture({ watchTranscriber: transcribe });
    const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
    const call = () => Promise.resolve(app.inject({ method: 'POST', url: '/watch/transcribe', headers, payload: { audio: 'AAA=' } }));
    const pending = call();
    await ready;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    expect(response.statusCode).toBe(504);
    expect(response.json()).toEqual({ error: 'Transcription timed out' });
    expect(signal?.aborted).toBe(true);
    const logs = records.map((record) => JSON.parse(record) as { msg?: string; stage?: string; durationMs?: number; status?: string; reason?: string });
    for (const stage of ['request_accepted', 'owner_authenticated', 'audio_received', 'token_acquired',
      'transcription_requested', 'deadline_exceeded', 'completed']) {
      expect(logs.some((entry) => entry.msg === 'watch_transcription.stage' && entry.stage === stage &&
        typeof entry.durationMs === 'number')).toBe(true);
    }
    expect(logs).toContainEqual(expect.objectContaining({
      stage: 'completed', status: 'timeout', reason: 'deadline_exceeded',
    }));
    expect(logs).toContainEqual(expect.objectContaining({
      stage: 'audio_received', audioBytes: 2, audioMs: 0,
    }));
    expect(logs).toContainEqual(expect.objectContaining({
      stage: 'deadline_exceeded', lastStage: 'transcription_requested',
    }));
    expect(records.join('')).not.toContain('AAA=');
    expect(records.join('')).not.toContain('a.b.c');
    transcribe.mockResolvedValueOnce('recovered');
    expect((await call()).json()).toEqual({ text: 'recovered' });
  });
  it('records sanitized completion outcomes and recognition metadata', async () => {
    const transcribe = vi.fn<WatchTranscriber>(async (_audio, _signal, stage) => {
      stage?.('first_recognized', { language: 'da' });
      return 'private speech';
    });
    const { app, records } = fixture({ watchTranscriber: transcribe });
    const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
    const call = () => app.inject({ method: 'POST', url: '/watch/transcribe', headers, payload: { audio: 'AAA=' } });
    expect((await call()).statusCode).toBe(200);
    transcribe.mockImplementationOnce(async (_audio, _signal, stage) => {
      stage?.('transcription_response', { errorCode: 429 });
      throw new Error('private provider error');
    });
    expect((await call()).statusCode).toBe(503);
    transcribe.mockImplementationOnce(async (_audio, _signal, stage) => {
      stage?.('transcription_response');
      return '';
    });
    expect((await call()).statusCode).toBe(200);
    const logs = records.map(record => JSON.parse(record) as { stage?: string; status?: string; reason?: string });
    expect(logs.filter(record => record.stage === 'completed')).toEqual([
      expect.objectContaining({ status: 'success', reason: 'completed' }),
      expect.objectContaining({ status: 'failure', reason: 'request_failed' }),
      expect.objectContaining({ status: 'success', reason: 'completed' }),
    ]);
    expect(logs).toContainEqual(expect.objectContaining({ stage: 'first_recognized', language: 'da' }));
    expect(logs).toContainEqual(expect.objectContaining({ stage: 'transcription_response', errorCode: 429 }));
    expect(records.join('')).not.toContain('private speech');
    expect(records.join('')).not.toContain('private provider error');
  });
  it('owns one attachment cleanup timer independently of post-listen re-embedding', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { store, cleanupExpired } = attachmentStoreFixture();
    const onEmbeddingModelChanged = vi.fn(async () => {});
    const { app } = fixture({ conversationAttachments: store, onEmbeddingModelChanged });

    expect(cleanupExpired).not.toHaveBeenCalled();
    await app.listen({ port: 0, host: '127.0.0.1' });
    expect(cleanupExpired).toHaveBeenCalledExactlyOnceWith(100);
    await app.onEmbeddingModelChanged?.(app.backgroundJobs);
    await app.onEmbeddingModelChanged?.(app.backgroundJobs);
    expect(onEmbeddingModelChanged).toHaveBeenCalledTimes(2);
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanupExpired).toHaveBeenCalledTimes(2);
    await app.close();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanupExpired).toHaveBeenCalledTimes(2);
  });
  it('starts cleanup without re-embedding and reports failures without private details', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { store, cleanupExpired } = attachmentStoreFixture();
    cleanupExpired.mockRejectedValue(new Error('private attachment storage details'));
    const { app, records, sink } = fixture({ conversationAttachments: store });

    await app.ready();
    await Promise.resolve();
    expect(cleanupExpired).toHaveBeenCalledExactlyOnceWith(100);
    expect(records.join('')).toContain('conversation_attachments.cleanup_failed');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).toContain('conversation_attachments.cleanup_failed');
    expect(records.join('')).not.toContain('private attachment storage details');
    expect(JSON.stringify(sink.trackTrace.mock.calls)).not.toContain('private attachment storage details');
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    await app.close();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanupExpired).toHaveBeenCalledOnce();
  });
  it('reports the in-memory database wait without querying SQL or caching status', async () => {
    let waking = true;
    const databaseStatus = vi.fn(() => waking);
    const app = buildApp(config, undefined, {
      databaseStatus,
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan Aakesen' }),
    });
    apps.push(app);
    const headers = { authorization: `${['Bear', 'er'].join('')} ${['a', 'b', 'c'].join('.')}` };
    const response = await app.inject({ url: '/database/status', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ waking: true });
    expect(response.headers['cache-control']).toBe('no-store');
    waking = false;
    expect((await app.inject({ url: '/database/status', headers })).json()).toEqual({ waking: false });
    expect(databaseStatus).toHaveBeenCalledTimes(2);
  });
  it('does not expose database status to unauthenticated requests', async () => {
    const { app } = fixture();
    const response = await app.inject({ url: '/database/status' });
    expect(response.statusCode).toBe(401);
  });
  it('returns a real 200 health response without credentials', async () => {
    const { app } = fixture();
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    const head = await app.inject({ method: 'HEAD', url: '/health' });
    expect(head.statusCode).toBe(200);
    expect(head.headers['cache-control']).toBe('no-store');
    expect(head.body).toBe('');
  });
  it('returns fresh subsystem health and a full response on consecutive status checks', async () => {
    let status: 'ok' | 'down' = 'ok';
    const database = vi.fn(async () => ({ status }));
    const systemStatusReader = createSystemStatusReader({ database }, undefined);
    const { app } = fixture({ systemStatusReader });
    const headers = { authorization: 'Bearer a.b.c', 'if-none-match': '*' };

    for (const next of ['ok', 'down', 'ok'] as const) {
      status = next;
      const response = await app.inject({ url: '/status', headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers.etag).toBeUndefined();
      expect(response.json().entries).toContainEqual(expect.objectContaining({ id: 'database', status: next }));
    }
    expect(database).toHaveBeenCalledTimes(3);
  });
  it.each(['http://localhost:5173', staticOrigin])('allows only the approved origin %s', async (origin) => {
    const { app } = fixture();
    const response = await app.inject({ url: '/health', headers: { origin } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers.vary).toContain('Origin');
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });
  it.each(['https://unexpected.example', 'null', 'http://localhost:5174', 'http://127.0.0.1:5173', staticOrigin + '.evil.example', staticOrigin + '/', staticOrigin + ',http://localhost:5173'])('denies an unexpected origin %s', async (origin) => {
    const { app } = fixture();
    const response = await app.inject({ url: '/health', headers: { origin } });
    expect(response.statusCode).toBe(403);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
  it('supports authenticated API preflight from the web origin', async () => {
    const { app } = fixture();
    const response = await app.inject({ method: 'OPTIONS', url: '/health', headers: { origin: staticOrigin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,content-type,last-event-id,x-jarvis-turn-id' } });
    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(staticOrigin);
    expect(response.headers['access-control-allow-headers']).toBe('Authorization, Content-Type, Last-Event-ID, X-Jarvis-Turn-Id');
  });
  it('rejects disallowed or malformed preflight', async () => {
    const { app } = fixture();
    expect((await app.inject({ method: 'OPTIONS', url: '/health', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'OPTIONS', url: '/health', headers: { origin: staticOrigin } })).statusCode).toBe(400);
  });
  it('exports structured request logs without inbound secrets or provider error text', async () => {
    const { app, records, sink } = fixture();
    app.post('/failure/:name', async () => { throw new Error('provider-secret https://example.com?token=error-secret'); });
    const headers = { authorization: 'Bearer a.b.c', cookie: 'session=cookie-secret', 'x-request-id': 'request-id-secret' };
    const health = await app.inject({ url: '/health?token=query-secret', headers });
    const missing = await app.inject({ url: '/path-secret?token=missing-secret', headers });
    const failure = await app.inject({
      method: 'POST', url: '/failure/path-secret?token=error-query-secret',
      headers: { ...headers, 'x-private-header': 'header-secret' },
      payload: { private: 'body-secret' },
    });
    expect(health.statusCode).toBe(200);
    expect(missing.json()).toEqual({ error: 'Not found' });
    expect(failure.statusCode).toBe(500);
    expect(failure.json()).toEqual({ error: 'Internal server error' });
    const exported = JSON.stringify(sink.trackTrace.mock.calls);
    for (const text of [records.join(''), exported, missing.body, failure.body]) {
      expect(text).not.toMatch(/secret|Bearer|https:\/\/example/);
    }
    const completed = records.map((record) => JSON.parse(record)).filter((record) => record.msg === 'request.completed');
    expect(completed).toHaveLength(3);
    expect(completed[0]).toMatchObject({ service: 'jarvis-backend', method: 'GET', route: '/health', statusCode: 200, responseTime: expect.any(Number), reqId: expect.stringMatching(/^[\da-f-]{36}$/) });
    const started = records.map((record) => JSON.parse(record)).filter((record) => record.msg === 'request.started');
    expect(started).toHaveLength(3);
    expect(started.find((record) => record.route === '/failure/:name')).toMatchObject({
      method: 'POST', route: '/failure/:name', reqId: expect.stringMatching(/^[\da-f-]{36}$/),
    });
    expect(sink.trackTrace).toHaveBeenCalledWith(expect.objectContaining({
      message: 'request.failed', severity: 'Error',
      properties: expect.objectContaining({ statusCode: 500, route: '/failure/:name', kind: 'internal' }),
    }));
    expect(records.map((record) => JSON.parse(record)).find((record) => record.msg === 'request.failed'))
      .toMatchObject({ route: '/failure/:name', kind: 'internal', statusCode: 500 });
  });
  it('does not echo parser errors or request bodies', async () => {
    const { app, records } = fixture();
    const response = await app.inject({ method: 'POST', url: '/health', headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, payload: '{"secret":"body-secret"' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'Invalid request' });
    expect(records.join('')).not.toContain('body-secret');
  });
  it('serves empty compatibility responses on retired routines and recipes routes with no tools', async () => {
    const recipeModule = createRecipeModule();
    expect(recipeModule.tools).toEqual([]);
    const { app } = fixture({ modules: [recipeModule] });
    const headers = { authorization: 'Bearer a.b.c' };
    const id = 'a'.repeat(64);

    const routines = await app.inject({ method: 'GET', url: '/routines', headers });
    expect(routines.statusCode).toBe(200);
    expect(routines.headers['cache-control']).toBe('no-store');
    expect(routines.json()).toEqual({ routines: [] });

    const recipes = await app.inject({ method: 'GET', url: '/recipes', headers });
    expect(recipes.statusCode).toBe(200);
    expect(recipes.headers['cache-control']).toBe('no-store');
    expect(recipes.json()).toEqual({ recipes: [] });

    for (const url of [`/routines/${id}`, `/recipes/${id}`]) {
      const patch = await app.inject({ method: 'PATCH', url, headers, payload: { name: 'Renamed' } });
      expect(patch.statusCode).toBe(404);
      expect(patch.headers['cache-control']).toBe('no-store');
      expect(patch.json()).toEqual({ error: 'Routine not found' });
      const del = await app.inject({ method: 'DELETE', url, headers });
      expect(del.statusCode).toBe(404);
      expect(del.headers['cache-control']).toBe('no-store');
      expect(del.json()).toEqual({ error: 'Routine not found' });
    }

    expect((await app.inject({ method: 'DELETE', url: '/recipes/not-a-valid-id', headers })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/routines' })).statusCode).toBe(401);
  });
  it('retires presence tools, routes, agent presence fields, and Away notify fallback while keeping compatibility values', async () => {
    const toolNames = coreModule.tools.map((tool) => tool.name);
    expect(toolNames).not.toContain('set_presence_mode');
    expect(toolNames).not.toContain('set_away_mode');

    const notify = vi.fn(async () => {});
    const { app } = fixture({
      modules: [coreModule],
      auth: async (token) => token === 'agent.b.c'
        ? { kind: 'jarvis-agent', objectId: 'agent-1', tenantId: config.auth.tenantId }
        : { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan Aakesen' },
      settingsStore: { read: async () => ({}), write: async () => {} },
      ownerInteractions: {
        notify,
        requestConfirmation: vi.fn(async () => {}),
        pendingBrowserConfirmations: () => [],
      } as unknown as BuildAppOptions['ownerInteractions'],
      nowFeedStore: {
        read: async () => ({ running: [], items: [], updatedAt: '2026-10-15T12:00:00.000Z' }),
        dismiss: async () => false,
      },
    });
    const headers = { authorization: 'Bearer a.b.c' };

    for (const request of [
      { method: 'GET' as const, url: '/presence' },
      { method: 'PUT' as const, url: '/presence', payload: { mode: 'away' } },
      { method: 'POST' as const, url: '/now/present' },
    ]) {
      const authed = await app.inject({ ...request, headers });
      expect(authed.statusCode).toBe(404);
      expect(authed.json()).toEqual({ error: 'Not found' });
      expect((await app.inject(request)).statusCode).toBe(401);
    }

    const nowResponse = await app.inject({ method: 'GET', url: '/now', headers });
    expect(nowResponse.statusCode).toBe(200);
    expect(nowResponse.json().awayMode).toBe(false);

    const ownerSettings = await app.inject({ method: 'GET', url: '/settings', headers });
    expect(ownerSettings.statusCode).toBe(200);
    expect(ownerSettings.json().settings.personality.modeInstructions).toMatchObject({
      present: expect.any(String),
      away: expect.any(String),
      on_the_move: expect.any(String),
    });

    const agentSettings = await app.inject({ method: 'GET', url: '/agent/settings', headers: { authorization: 'Bearer agent.b.c' } });
    expect(agentSettings.statusCode).toBe(200);
    const agentBody = agentSettings.json();
    expect(agentBody).not.toHaveProperty('awayMode');
    expect(agentBody).not.toHaveProperty('mode');
    expect(agentBody).not.toHaveProperty('changedAt');
    expect(agentBody.personality).toEqual({ responseStyle: 'concise' });

    const nowEvents: unknown[] = [];
    const unsubscribe = app.nowEventHub.subscribe((event) => { nowEvents.push(event); });
    app.eventHub.publish({
      id: '1',
      taskId: 'task-1',
      type: 'state_changed',
      at: '2026-10-15T12:01:00.000Z',
      payload: { from: 'Running', to: 'NeedsAttention' },
    });
    unsubscribe();
    await new Promise((resolve) => setImmediate(resolve));
    expect(nowEvents).toContainEqual({ type: 'refresh' });
    expect(notify).not.toHaveBeenCalled();
  });
});
