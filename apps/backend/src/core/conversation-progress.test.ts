import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ConversationAgent, ConversationAgentChunk, ConversationAgentInput } from './chat-agent.js';
import { createConversationModule } from './conversation.js';
import type { ConversationMessage, ConversationStore } from './conversation-store.js';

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

    const ref = (revision: string) => ({ kind: 'finding' as const, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: revision.repeat(64) });
    const attached = { data: { kind: 'finding', title: 'Renew passport' } };
    const other = { data: { kind: 'finding', title: 'Flight check-in' }, finding: { itemId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } };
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
    const agent: ConversationAgent = {
      stream: async function* () {
        if (cancel) await post(`/conversation/sessions/7/turns/${messages.at(-1)!.id}/cancel`);
        if (steer) {
          const payload = { text: 'And this?', ...steer };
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
    const send = (extra: object) => post('/conversation/sessions/7/turns', { text: 'Why this?', ...extra });
    const owner = config.auth.ownerObjectId;

    // An older client sends no field and keeps the earlier behaviour.
    expect((await send({})).statusCode).toBe(200);
    expect(read).toHaveBeenLastCalledWith(owner);
    expect(bindTurn).not.toHaveBeenCalled();

    expect((await send({ inboxSubject: { ...ref('a'), title: 'x' } })).statusCode).toBe(400);
    const stored = messages.length;
    const stale = await send({ inboxSubject: ref('b') });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'stale_subject' });
    const unavailable = await send({ inboxSubject: ref('e') });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({ error: 'subject_unavailable' });
    expect(messages).toHaveLength(stored);
    expect(bindTurn).not.toHaveBeenCalled();

    // Retry with the current revision.
    expect((await send({ inboxSubject: ref('a') })).statusCode).toBe(200);
    expect(read).toHaveBeenLastCalledWith(owner, { subject: attached });
    expect(bindTurn).toHaveBeenLastCalledWith(String(stored + 1), attached);
    expect(release).toHaveBeenCalledTimes(1);

    expect((await send({ inboxSubject: null })).statusCode).toBe(200);
    expect(read).toHaveBeenLastCalledWith(owner, { subject: null });
    expect(bindTurn).toHaveBeenLastCalledWith(expect.any(String), null);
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
    // A steer keeps the running turn's item unless it attaches another one.
    for (const added of [{}, { inboxSubject: null }]) {
      expect(await steered({ inboxSubject: ref('a') }, added)).toBe(202);
      expect(read.mock.calls).toEqual([[owner, { subject: attached }], [owner, { subject: attached }]]);
    }
    expect(markAsked).not.toHaveBeenCalled();
    expect(await steered({ inboxSubject: ref('a') }, { inboxSubject: ref('c') })).toBe(202);
    expect(read.mock.calls).toEqual([[owner, { subject: attached }], [owner, { subject: other }]]);
    expect(bindTurn).toHaveBeenLastCalledWith(expect.any(String), other);
    expect(markAsked).toHaveBeenCalledExactlyOnceWith(owner, other.finding.itemId);

    const before = messages.length;
    expect(await steered({ inboxSubject: ref('a') }, { inboxSubject: ref('b') })).toBe(409);
    expect(messages).toHaveLength(before + 2);
    expect(read).toHaveBeenCalledTimes(1);

    expect(await steered({}, { inboxSubject: null })).toBe(202);
    expect(read.mock.calls).toEqual([[owner], [owner, { subject: null }]]);
    expect(await steered({}, {})).toBe(202);
    expect(read.mock.calls).toEqual([[owner], [owner]]);
    expect(bindTurn).not.toHaveBeenCalled();
  });
});
