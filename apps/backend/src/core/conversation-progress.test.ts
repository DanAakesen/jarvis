import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ConversationAgent, ConversationAgentChunk, ConversationAgentInput } from './chat-agent.js';
import { createConversationModule } from './conversation.js';
import type { ConversationMessage, ConversationStore } from './conversation-store.js';
import type { SubmissionReceipt } from './conversation-submissions.js';
import { createProactiveConversationContext } from '../proactive/conversation-context.js';
import { savedBindings, type SavedMessage } from '../proactive/conversation-selections.testkit.js';
import { registerPushRoutes } from '../push/routes.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

async function turn(chunks: ConversationAgentChunk[]) {
  const messages: ConversationMessage[] = [];
  const store = {
    getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
    getMessageSessionId: async () => '7',
    addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null }) => {
      const message = { id: String(messages.length + 1), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() };
      messages.push(message);
      return message;
    },
    getDanMessagesAfter: async () => [],
    getDanMessageIdBySourceItemId: async () => null,
    readRecentUserMessages: async () => [],
  } as unknown as ConversationStore;
  const agent: ConversationAgent = { stream: async function* () { yield* chunks; } };
  const app = buildApp(config, undefined, {
    modules: [createConversationModule()],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    conversationStore: store, piAgent: agent,
  });
  apps.push(app);
  const response = await app.inject({
    method: 'POST', url: '/conversation/sessions/7/turns', payload: { text: 'Look something up' },
    headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
  });
  const events = response.body.split('\n\n').filter(Boolean).map((frame) => ({
    name: /^event: (.*)$/mu.exec(frame)![1]!, data: JSON.parse(/^data: (.*)$/mu.exec(frame)![1]!) as Record<string, unknown>,
  }));
  return { events, reply: messages.find((message) => message.role === 'jarvis') };
}

describe('chat progress events', () => {
  it('keeps the UTF-8 reply limit exact across progress removal and a split emoji', async () => {
    const prefix = 'x'.repeat(512 * 1024 - 4);
    const chunks: ConversationAgentChunk[] = [' Checking.', { type: 'commentary', text: 'Checking.' }, prefix, '\ud83d', '\ude00'];
    expect((await turn(chunks)).reply?.text).toBe(prefix + '😀');
    const overflow = await turn([...chunks, 'x']);
    expect(overflow.events.some(event => event.name === 'error')).toBe(true);
    expect(overflow.reply?.text).not.toBe(prefix + '😀x');
  });

  it('moves streamed progress out of the reply, and a repeated or unmatched progress line never ends the turn', async () => {
    const { events, reply } = await turn([
      'Checking.', { type: 'acknowledgment', text: 'Checking.' },
      { type: 'acknowledgment', text: 'Checking.' },
      { type: 'commentary', text: 'Never streamed as reply text.' },
      'Done.',
    ]);
    expect(events.map((event) => event.name)).toEqual(expect.arrayContaining(['acknowledgment', 'commentary']));
    expect(events.filter((event) => event.name === 'acknowledgment')).toHaveLength(2);
    expect(events.some((event) => event.name === 'error')).toBe(false);
    expect(reply?.text).toBe('Done.');
  });

  it('reads proactiveConversationContext once per actual turn, keeps streaming on failure, skips auth failure and runtimeTest, and re-reads on steering', async () => {
    const messages: ConversationMessage[] = [];
    let steerQueued = false;
    const store = {
      getSession: async (id: string) => ({
        id,
        channel: 'chat',
        language: 'en',
        startedAt: new Date(),
        endedAt: null,
        runtimeTest: id === '99' ? 'foundry' : undefined,
      }),
      getMessageSessionId: async () => '7',
      addMessage: async (input: { sessionId: string; role: 'dan' | 'jarvis'; text: string; model: string | null }) => {
        const message = { id: String(messages.length + 1), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() };
        messages.push(message);
        return message;
      },
      getDanMessagesAfter: async () => [],
      getDanMessageIdBySourceItemId: async () => null,
      readRecentUserMessages: async () => [],
    } as unknown as ConversationStore;

    const seenContexts: Array<string | undefined> = [];
    const read = vi.fn(async () => {
      if (read.mock.calls.length === 1) throw new Error('proactive SQL timeout');
      return `ctx-${read.mock.calls.length}`;
    });
    const appRef: { current?: ReturnType<typeof buildApp> } = {};
    const agent: ConversationAgent = {
      stream: async function* (input: ConversationAgentInput) {
        seenContexts.push(input.proactiveContext);
        if (steerQueued) {
          steerQueued = false;
          const steerReply = await appRef.current!.inject({
            method: 'POST',
            url: '/conversation/sessions/7/steer',
            payload: { text: 'Actually use the fresh selection' },
            headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
          });
          expect(steerReply.statusCode).toBe(202);
        }
        yield `ok:${input.proactiveContext ?? 'none'}`;
      },
    };
    const app = buildApp(config, undefined, {
      modules: [createConversationModule()],
      auth: async (token) => (token === 'a.b.c'
        ? { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }
        : null),
      conversationStore: store,
      conversationAgent: agent,
      piAgent: agent,
      proactiveConversationContext: { read },
    });
    appRef.current = app;
    apps.push(app);

    // 1. Unauthenticated request must reject before touching proactiveConversationContext.
    const unauth = await app.inject({
      method: 'POST',
      url: '/conversation/sessions/7/turns',
      payload: { text: 'Hello' },
      headers: { 'content-type': 'application/json' },
    });
    expect(unauth.statusCode).toBe(401);
    expect(read).toHaveBeenCalledTimes(0);

    // 2. runtimeTest session must never read owner proactive context.
    const runtimeTest = await app.inject({
      method: 'POST',
      url: '/conversation/sessions/99/turns',
      payload: { text: 'Synthetic probe' },
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
    });
    expect(runtimeTest.statusCode).toBe(200);
    expect(read).toHaveBeenCalledTimes(0);
    expect(seenContexts).toEqual([undefined]);

    // 3. Real turn where read rejects: called ONCE (no duplicate pre-accept read) and stream still succeeds with undefined context.
    const resilient = await app.inject({
      method: 'POST',
      url: '/conversation/sessions/7/turns',
      payload: { text: 'Yes, done' },
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
    });
    expect(resilient.statusCode).toBe(200);
    expect(read).toHaveBeenCalledTimes(1);
    expect(resilient.body).not.toContain('event: error');
    expect(seenContexts.at(-1)).toBeUndefined();
    expect(messages.filter((m) => m.role === 'jarvis').at(-1)?.text).toBe('ok:none');

    // 4. Steered turn: reads once for initial turn and once fresh for the steering pass.
    steerQueued = true;
    const steered = await app.inject({
      method: 'POST',
      url: '/conversation/sessions/7/turns',
      payload: { text: 'First thought' },
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
    });
    expect(steered.statusCode).toBe(200);
    expect(read).toHaveBeenCalledTimes(3);
    expect(seenContexts.slice(-2)).toEqual(['ctx-2', 'ctx-3']);
  });

  it('binds exactly the attached Inbox item, refuses a changed one before storing, and releases it on cancel', async () => {
    const messages: ConversationMessage[] = [];
    const receipts = new Map<string, SubmissionReceipt>();
    // What each of Dan's messages saved about the item it carried.
    const saved: Array<Parameters<ConversationStore['addMessage']>[0]['inboxSubject']> = [];
    const lastSaved = () => saved.filter(Boolean).at(-1);
    const store = {
      getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
      getMessageSessionId: async () => '7',
      readSubmission: async (_owner: string, id: string) => receipts.get(id) ?? null,
      addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
        const message = { id: String(messages.length + 1), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() };
        messages.push(message as ConversationMessage);
        if (input.role === 'dan') saved.push(input.inboxSubject);
        if (input.submission) {
          const { id, kind, payloadHash } = input.submission;
          receipts.set(id, { kind, payloadHash, sessionId: input.sessionId, messageId: message.id, turnId: message.id });
        }
        return message;
      },
      getDanMessagesAfter: async () => [],
      getDanMessageIdBySourceItemId: async () => null,
      readRecentUserMessages: async () => [],
    } as unknown as ConversationStore;

    const ref = (revision: string) => ({ kind: 'finding' as const, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: revision.repeat(64) });
    const attached = { data: { kind: 'capture', title: 'Greenhouse idea' }, captureId: 'abcdef0123456789' };
    const other = { data: { kind: 'finding', title: 'Flight check-in' }, finding: { itemId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', material: 'm' } };
    const savedAttached = { kind: 'capture', id: attached.captureId, title: attached.data.title };
    const savedOther = { kind: 'finding', id: other.finding.itemId, title: other.data.title, finding: other.finding };
    const resolveSubject = vi.fn(async (input: { revision: string }) => {
      if (input.revision.startsWith('e')) throw new Error('vault down');
      return input.revision.startsWith('a') ? attached : input.revision.startsWith('c') ? other : 'stale' as const;
    });
    const read = vi.fn(async () => 'ctx');
    const release = vi.fn();
    const bindTurn = vi.fn(() => release);
    const markAsked = vi.fn(async () => {});
    let cancel = false;
    let steer: object | undefined;
    let steerStatus: number | undefined;
    const appRef: { current?: ReturnType<typeof buildApp> } = {};
    const post = (url: string, payload?: object) => appRef.current!.inject({
      method: 'POST', url, ...(payload ? { payload } : {}),
      headers: { authorization: 'Bearer a.b.c', ...(payload ? { 'content-type': 'application/json' } : {}) },
    });
    // As a client sends it: the words travel in `subjectText` while an item is attached.
    const words = (text: string, extra: { inboxSubject?: object | null }) =>
      extra.inboxSubject ? { subjectText: text, ...extra } : { text, ...extra };
    const agent: ConversationAgent = {
      stream: async function* () {
        if (cancel) await post(`/conversation/sessions/7/turns/${messages.at(-1)!.id}/cancel`);
        if (steer) {
          const payload = words('And this?', steer);
          steer = undefined;
          steerStatus = (await post('/conversation/sessions/7/steer', payload)).statusCode;
        }
        yield 'ok';
      },
    };
    const app = buildApp(config, undefined, {
      modules: [createConversationModule()],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      conversationStore: store, piAgent: agent,
      proactiveConversationContext: { read, bindTurn, markAsked },
      proactiveInboxView: { resolveSubject } as never,
    });
    appRef.current = app;
    apps.push(app);
    const send = (extra: { inboxSubject?: object | null; submissionId?: string }) =>
      post('/conversation/sessions/7/turns', words('Why this?', extra));
    const owner = config.auth.ownerObjectId;

    // An older client sends no field and keeps the earlier behaviour.
    expect((await send({})).statusCode).toBe(200);
    expect(read).toHaveBeenLastCalledWith(owner);
    expect(bindTurn).not.toHaveBeenCalled();

    expect((await send({ inboxSubject: { ...ref('a'), title: 'x' } })).statusCode).toBe(400);
    // The two shapes never mix, on a message or a steer: `text` beside an item is what an older server would silently accept.
    for (const route of ['turns', 'steer']) {
      for (const payload of [{ text: 'Why this?', inboxSubject: ref('a') }, { subjectText: 'Why this?' },
        { subjectText: 'Why this?', inboxSubject: null }, { text: 'x', subjectText: 'Why this?', inboxSubject: ref('a') }]) {
        const refused = await post(`/conversation/sessions/7/${route}`, payload);
        expect([refused.statusCode, refused.json()]).toEqual([400, { error: 'invalid_request' }]);
      }
    }
    // No item sits beside a mail or Home request; saying there is none does.
    const mailSelection = { accountId: 'a', threadId: 't', messageId: 'm', revision: 'r' };
    expect((await send({ inboxSubject: ref('a'), mailSelection } as never)).json()).toEqual({ error: 'invalid_request' });
    expect((await send({ inboxSubject: null, mailSelection } as never)).json()).toMatchObject({ code: 'mail_selection_unavailable' });
    const stored = messages.length;
    const stale = await send({ inboxSubject: ref('b') });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'stale_subject' });
    const unavailable = await send({ inboxSubject: ref('e') });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({ error: 'subject_unavailable' });
    expect(messages).toHaveLength(stored);
    expect(bindTurn).not.toHaveBeenCalled();
    expect(lastSaved()).toBeUndefined();

    // Retry with the current revision.
    const submissionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    expect((await send({ inboxSubject: ref('a'), submissionId })).statusCode).toBe(200);
    const sentId = String(stored + 1);
    expect(read).toHaveBeenLastCalledWith(owner, { subject: attached, messageId: sentId });
    expect(bindTurn).toHaveBeenLastCalledWith(sentId);
    expect(saved.filter(Boolean)).toEqual([savedAttached]);
    expect(release).toHaveBeenCalledTimes(1);

    // The same press again, after its item moved on: the receipt answers before the item is checked.
    resolveSubject.mockClear();
    const count = messages.length;
    const replay = await send({ inboxSubject: ref('b'), submissionId });
    expect([replay.statusCode, replay.json().code]).toEqual([409, 'submission_received']);
    expect(resolveSubject).not.toHaveBeenCalled();
    expect(messages).toHaveLength(count);

    expect((await send({ inboxSubject: null })).statusCode).toBe(200);
    expect(read).toHaveBeenLastCalledWith(owner, { subject: null, messageId: expect.any(String) });
    expect(bindTurn).toHaveBeenLastCalledWith(expect.any(String));
    expect(saved.filter(Boolean)).toHaveLength(1);
    expect(release).toHaveBeenCalledTimes(2);

    cancel = true;
    const cancelled = await send({ inboxSubject: ref('a') });
    expect(cancelled.body).toContain('"code":"stopped"');
    expect(release).toHaveBeenCalledTimes(3);

    cancel = false;
    const steered = async (sent: object, added: object) => {
      read.mockClear();
      bindTurn.mockClear();
      steer = added;
      expect((await send(sent)).statusCode).toBe(200);
      return steerStatus;
    };
    const readAttached = [owner, { subject: attached, messageId: expect.any(String) }];
    // A steer keeps the running turn's item unless it attaches another one.
    for (const added of [{}, { inboxSubject: null }]) {
      expect(await steered({ inboxSubject: ref('a') }, added)).toBe(202);
      expect(read.mock.calls).toEqual([readAttached, readAttached]);
    }
    expect(markAsked).not.toHaveBeenCalled();
    expect(await steered({ inboxSubject: ref('a') }, { inboxSubject: ref('c') })).toBe(202);
    expect(read.mock.calls).toEqual([readAttached, [owner, { subject: other, messageId: expect.any(String) }]]);
    expect(bindTurn).toHaveBeenLastCalledWith(String(messages.findLast((message) => message.role === 'dan')!.id));
    expect(lastSaved()).toEqual(savedOther);
    expect(markAsked).toHaveBeenCalledExactlyOnceWith(owner, other.finding.itemId);

    const before = messages.length;
    expect(await steered({ inboxSubject: ref('a') }, { inboxSubject: ref('b') })).toBe(409);
    expect(messages).toHaveLength(before + 2);
    expect(read).toHaveBeenCalledTimes(1);
    expect(lastSaved()).toEqual(savedAttached);

    expect(await steered({}, { inboxSubject: null })).toBe(202);
    expect(read.mock.calls).toEqual([[owner], [owner, { subject: null, messageId: expect.any(String) }]]);
    expect(await steered({}, {})).toBe(202);
    expect(read.mock.calls).toEqual([[owner], [owner]]);
    expect(bindTurn).not.toHaveBeenCalled();
  });

  it('shows in history exactly the item "this" would mean, through replacement, removal, restart and expiry', async () => {
    const messages: Array<SavedMessage & { channel: 'chat'; text: string }> = [];
    let ahead = 0;
    let lookupFails = false;
    const clock = () => new Date(Date.now() + ahead);
    const store = {
      getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: id === '6' ? new Date() : null }),
      getMessageSessionId: async () => '7',
      addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
        const message = { id: String(messages.length + 1), sessionId: input.sessionId, channel: 'chat' as const,
          role: input.role, text: input.text, model: input.model, at: clock(), inboxSubject: input.inboxSubject };
        messages.push(message);
        return message;
      },
      getHistory: async ({ sessionId }: { sessionId?: string }) => ({
        messages: messages.filter((message) => !sessionId || message.sessionId === sessionId)
          .map((message) => ({ ...message, language: 'en', interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [] })),
        nextCursor: null,
      }),
      getDanMessagesAfter: async () => [],
      getDanMessageIdBySourceItemId: async () => null,
      readRecentUserMessages: async () => [],
    } as unknown as ConversationStore;
    const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const resolveSubject = async ({ id }: { id: string }) => ({
      data: { title: id === a ? 'Renew passport' : 'Flight check-in' }, finding: { itemId: id, material: 'm' },
    });
    const bindings = savedBindings(() => messages);
    // A new app and context on the same saved messages is a restarted process.
    const start = () => {
      const context = createProactiveConversationContext(
        config.auth.ownerObjectId,
        { async get() { return undefined; } },
        { async read() { return undefined; }, async select() { return true; }, async clear() { return false; }, async markAsked() {},
          removeBindings: bindings.removeBindings,
          async binding(messageId, since) {
            if (lookupFails) throw new Error('database unavailable');
            return bindings.binding(messageId, since);
          } },
        undefined,
        clock,
      );
      const app = buildApp(config, undefined, {
        modules: [createConversationModule()],
        auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
        conversationStore: store, piAgent: { stream: async function* () { yield 'ok'; } },
        proactiveConversationContext: context,
        proactiveInboxView: { resolveSubject } as never,
      });
      registerPushRoutes(app, true, () => ({ store: {} as never, publicOrigin: 'https://jarvis.test' }));
      apps.push(app);
      return app;
    };
    let app = start();
    const headers = { authorization: 'Bearer a.b.c' };
    const history = async (query = '?sessionId=7') => {
      const response = await app.inject({ method: 'GET', url: `/conversation/history${query}`, headers });
      expect(response.statusCode).toBe(200);
      return response.json() as { currentInboxSubject?: { id: string; title: string; attachedAt: string; expiresAt: string } | null };
    };
    const current = async (query?: string) => (await history(query)).currentInboxSubject;
    const send = async (id?: string) => expect((await app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns', headers,
      payload: id ? { subjectText: 'Why this?', inboxSubject: { kind: 'finding', id, revision: 'a'.repeat(64) } }
        : { text: 'And then?', inboxSubject: null },
    })).statusCode).toBe(200);
    const remove = async (id: string) => (await app.inject({ method: 'DELETE', url: `/proactive/items/${id}/conversation`, headers })).statusCode;

    expect(await current()).toBeNull();
    await send(a);
    const attached = await current();
    expect(attached).toMatchObject({ sessionId: '7', kind: 'finding', id: a, title: 'Renew passport' });
    expect(Date.parse(attached!.expiresAt) - Date.parse(attached!.attachedAt)).toBe(86_400_000);
    await send();
    expect(await current()).toEqual(attached);
    expect(await current('')).toEqual(attached);
    expect(await current('?sessionId=8')).toBeNull();
    expect(await current('?sessionId=6')).toBeNull();
    expect(await history('?sessionId=7&before=99')).not.toHaveProperty('currentInboxSubject');

    await send(b);
    expect(await current()).toMatchObject({ id: b, title: 'Flight check-in' });
    expect(await remove(a)).toBe(204);
    expect(await current()).toMatchObject({ id: b });

    lookupFails = true;
    expect(await history()).not.toHaveProperty('currentInboxSubject');
    lookupFails = false;

    expect(await remove(b)).toBe(204);
    app = start();
    expect(await current()).toBeNull();

    await send(a);
    ahead = 86_400_000;
    expect(await current()).toBeNull();
  });
});
