// Test of the real Windows Chat transport against the pinned backend's real /turns and /steer handlers, run by
// scripts/check-chat-draft-backend.mjs (it copies this file to apps/backend/src/pi/windows-chat-draft.test.ts in a throwaway export of the
// backend revision, next to a copy of apps/windows/electron and shared). Nothing here is part of the shipped app or the backend.
// Real: the Windows transport, the backend conversation routes, the draft acceptance rule (conversation-drafts.ts), loopback HTTP and SSE.
// Simulated: sign-in, the PI agent, the conversation store and the draft row (in memory, under a lock like the owner row lock), and
// POST /conversation/sessions (answers a fixed id). The SQL transaction and migration 0152 are not run.
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createConversationModule } from '../core/conversation.js';
import type { ConversationAgent } from '../core/chat-agent.js';
import type { ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import { ConversationDraftAlreadySentError } from '../core/conversation-store.js';
import { noStoredDraft, sendDraft } from '../core/conversation-drafts.js';
import { createChatTransport } from '../../../windows/electron/chat-transport.mjs';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map(close => close())); });

type Call = { actor: 'windows' | 'phone'; route: 'turns' | 'steer'; session: string; revision: number | null; status: number; code: string | null };
type Held = { entered: Promise<void>; finish: () => void; agent: ConversationAgent };

// The first activation waits, so a reply is running; later activations (a follow-up, another session) answer at once.
function gate(): Held {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  return {
    entered: entered.promise, finish: () => finish.resolve(),
    agent: { stream: async function* () { calls += 1; if (calls === 1) { entered.resolve(); await finish.promise; } yield 'Answer.'; } },
  };
}
const quick: ConversationAgent = { stream: async function* () { yield 'Answer.'; } };

async function harness(options: { agent: ConversationAgent; beforeSave?: (text: string) => Promise<void> }) {
  const messages: ConversationMessage[] = [];
  const draft = { current: noStoredDraft, lock: Promise.resolve() };
  const who = { id: config.auth.ownerObjectId };
  const store = {
    getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
    addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      const { sessionId, role, text, model, replyToTurnId } = input;
      const save = async () => {
        await options.beforeSave?.(text);
        const message = { id: String(messages.length + 1), sessionId, role, text, model, at: new Date(),
          ...(replyToTurnId === undefined ? {} : { replyToTurnId }) };
        if (input.draft) {
          const decision = sendDraft(draft.current, input.draft.revision, message.id);
          if ('refused' in decision) {
            const { sentRevision, messageId } = decision.refused;
            const sentSession = messages.find(saved => saved.id === messageId)?.sessionId;
            throw new ConversationDraftAlreadySentError(input.draft.revision, sentRevision,
              messageId === undefined ? undefined : { messageId, ...(sentSession === undefined ? {} : { sessionId: sentSession }) });
          }
          if (decision.next) draft.current = decision.next;
        }
        messages.push(message);
        return message;
      };
      if (!input.draft) return save();
      const previous = draft.lock;
      const released = Promise.withResolvers<void>();
      draft.lock = released.promise;
      await previous;
      try { return await save(); } finally { released.resolve(); }
    },
    getDanMessagesAfter: async ({ sessionId, after }: { sessionId: string; after: string }) =>
      messages.filter(message => message.sessionId === sessionId && message.role === 'dan' && BigInt(message.id) > BigInt(after)),
    getDanMessageIdBySourceItemId: async () => null,
    readRecentUserMessages: async () => [],
    getHistory: async () => ({
      messages: messages.map(message => ({ ...message, channel: 'chat', language: 'en', interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [] })),
      nextCursor: null,
    }),
  } as unknown as ConversationStore;
  const app = buildApp(config, undefined, {
    modules: [createConversationModule()],
    auth: async () => ({ objectId: who.id, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    conversationStore: store, conversationAgent: quick, piAgent: options.agent,
  });
  closers.push(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const calls: Call[] = [];
  const hit = async (actor: Call['actor'], method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(origin + path, {
      method, headers: { authorization: 'Bearer a.b.c', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const route = /^\/conversation\/sessions\/(\d+)\/(turns|steer)$/u.exec(path);
    if (method === 'POST' && route) {
      const said = response.status === 409 ? await response.clone().json().catch(() => null) as { code?: string } | null : null;
      calls.push({ actor, route: route[2] as Call['route'], session: route[1]!, revision: (body as { draftRevision?: number }).draftRevision ?? null,
        status: response.status, code: said?.code ?? null });
    }
    return response;
  };
  // A real browser-less phone: it posts straight to the routes, as the iPhone does.
  const phone = {
    turn: async (text: string, draftRevision?: number, session = '7') => {
      const response = await hit('phone', 'POST', `/conversation/sessions/${session}/turns`, { text, ...(draftRevision === undefined ? {} : { draftRevision }) });
      const body = response.status === 200 ? await response.text() : await response.json() as Record<string, unknown>;
      return { status: response.status, body };
    },
    steer: async (text: string, draftRevision: number, target: string, session = '7') => {
      const response = await hit('phone', 'POST', `/conversation/sessions/${session}/steer`, { text, draftRevision }, { 'x-jarvis-turn-id': target });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
  };
  // The real Windows transport. `lose` makes the answer to the first /turns POST never reach it, after the server has finished it.
  const windows = (session = '7', lose = false) => {
    const events: { name: string; turnId?: string; own?: boolean }[] = [];
    const waiting: { name: string; resolve: () => void }[] = [];
    let lost = false;
    const transport = createChatTransport(async (method: string, path: string, body: unknown, headers: Record<string, string>, allowed: number[] = []) => {
      if (method === 'POST' && path === '/conversation/sessions') return Response.json({ id: session });
      const response = await hit('windows', method, path, body, headers);
      if (lose && !lost && method === 'POST' && path.endsWith('/turns') && response.ok) {
        lost = true;
        await response.text();
        throw new Error('The server could not confirm the change. Refresh before retrying.');
      }
      if (!response.ok && !allowed.includes(response.status)) throw new Error(`Jarvis returned HTTP ${response.status}.`);
      return response;
    }, (event: { name: string; turnId?: string; own?: boolean }) => {
      events.push(event);
      for (const waiter of waiting.splice(0)) { if (waiter.name === event.name) waiter.resolve(); else waiting.push(waiter); }
    });
    const next = (name: string) => new Promise<void>(resolve => { waiting.push({ name, resolve }); });
    // The transport takes the next message once its stream is over; resume() answers false when it is.
    const idle = async () => { for (let i = 0; i < 200 && await transport.resume(); i += 1) await new Promise<void>(resolve => setImmediate(resolve)); };
    return { transport, events, next, idle };
  };
  const persisted = () => messages.filter(message => message.role === 'dan').map(message => `${message.id}@${message.sessionId}:${message.text}`);
  const saveDraft = (text: string) => {
    draft.current = { ...draft.current, text, revision: draft.current.revision + 1 };
    return draft.current.revision;
  };
  const report = (scenario: string) => console.info(`CHAT-DRAFT ${scenario} ${JSON.stringify({
    posts: calls.map(call => `${call.actor} ${call.route}@${call.session} r${call.revision}→${call.status}${call.code ? ' ' + call.code : ''}`),
    persisted: persisted(), draft: draft.current,
  })}`);
  return { phone, windows, calls, persisted, saveDraft, draft: () => draft.current, who, report };
}

describe('Windows Chat against the pinned backend: one acceptance per draft revision', () => {
  it('answers a stale Send after the phone finished the same draft with that message, and keeps newer typing', async () => {
    const rig = await harness({ agent: quick });
    const revision = rig.saveDraft('Shared draft');
    expect((await rig.phone.turn('Shared draft', revision)).status).toBe(200);
    const newer = rig.saveDraft('Typed meanwhile');
    const windows = rig.windows();
    const answer = await windows.transport.send('Shared draft', revision);
    expect(answer).toMatchObject({ draftAlreadySent: { draftRevision: revision, sentRevision: revision, exact: true, messageId: '1', sessionId: '7', inThisConversation: true } });
    expect(rig.persisted()).toEqual(['1@7:Shared draft']);
    expect(rig.draft()).toMatchObject({ text: 'Typed meanwhile', revision: newer });
    expect(rig.calls.map(call => [call.actor, call.route, call.status])).toEqual([['phone', 'turns', 200], ['windows', 'turns', 409]]);
    rig.report('stale-send-after-phone-finished');
  });

  it.each(['phone first', 'Windows first'])('keeps one copy when the phone sends and Windows explicitly steers the same draft at once (%s)', async order => {
    const running = gate();
    const writing = Promise.withResolvers<void>();
    const rig = await harness({ agent: running.agent, beforeSave: async text => { if (text === 'Shared draft') await writing.promise; } });
    const windows = rig.windows();
    const sawUser = windows.next('user');
    const first = windows.transport.send('First request');
    await running.entered;
    await first;
    await sawUser;
    const own = windows.events.find(event => event.name === 'user')!.turnId!;
    const revision = rig.saveDraft('Shared draft');
    const launch = {
      phone: () => rig.phone.turn('Shared draft', revision),
      windows: () => windows.transport.steer('Shared draft', revision, own, own),
    };
    const order2 = order === 'phone first' ? ['phone', 'windows'] as const : ['windows', 'phone'] as const;
    const started = Object.fromEntries(order2.map(name => [name, launch[name]()])) as { phone: ReturnType<typeof launch.phone>; windows: ReturnType<typeof launch.windows> };
    const busy = await started.phone;
    expect([busy.status, (busy.body as { code?: string }).code]).toEqual([409, 'chat_turn_active']);
    writing.resolve();
    expect(await started.windows).toMatchObject({ id: '2', text: 'Shared draft' });
    // The answer to the steer is lost and Windows asks again with the same revision: the server names the message it already has.
    const again = await windows.transport.steer('Shared draft', revision, own, own);
    expect(again).toEqual({ draftAlreadySent: expect.objectContaining({ exact: true, messageId: '2', sessionId: '7' }) });
    expect((again as { draftAlreadySent: Record<string, unknown> }).draftAlreadySent).not.toHaveProperty('turnId');
    const finished = windows.next('done');
    running.finish();
    await finished;
    const retry = await rig.phone.turn('Shared draft', revision);
    expect([retry.status, (retry.body as { code?: string }).code]).toEqual([409, 'draft_already_sent']);
    expect(rig.persisted()).toEqual(['1@7:First request', '2@7:Shared draft']);
    rig.report(`phone-send-vs-windows-steer-${order.replace(' ', '-')}`);
  });

  it.each(['phone first', 'Windows first'])('accepts exactly one of a phone steer and a Windows Send of the same draft in another conversation (%s)', async order => {
    const running = gate();
    const writing = Promise.withResolvers<void>();
    const rig = await harness({ agent: running.agent, beforeSave: async text => { if (text === 'Shared draft') await writing.promise; } });
    const phoneTurn = rig.phone.turn('First request');
    await running.entered;
    const revision = rig.saveDraft('Shared draft');
    const windows = rig.windows('8');
    const launch = {
      phone: () => rig.phone.steer('Shared draft', revision, '1'),
      windows: () => windows.transport.send('Shared draft', revision),
    };
    const order2 = order === 'phone first' ? ['phone', 'windows'] as const : ['windows', 'phone'] as const;
    const started = Object.fromEntries(order2.map(name => [name, launch[name]()])) as { phone: ReturnType<typeof launch.phone>; windows: ReturnType<typeof launch.windows> };
    await new Promise<void>(resolve => setImmediate(resolve));
    writing.resolve();
    const [phone, win] = await Promise.all([started.phone, started.windows]);
    const accepted = [phone.status === 202 ? 'phone' : null, win === undefined ? 'windows' : null].filter(Boolean);
    expect(accepted).toHaveLength(1);
    if (accepted[0] === 'phone') {
      expect(win).toMatchObject({ draftAlreadySent: { exact: true, messageId: '2', sessionId: '7', inThisConversation: false } });
    } else {
      expect([phone.status, (phone.body as { code?: string }).code]).toEqual([409, 'draft_already_sent']);
    }
    running.finish();
    await phoneTurn;
    expect(rig.persisted().filter(line => line.endsWith(':Shared draft'))).toHaveLength(1);
    expect(rig.draft()).toMatchObject({ text: '', sentRevision: revision });
    rig.report(`phone-steer-vs-windows-send-${order.replace(' ', '-')}-winner-${accepted[0]}`);
  });

  it('answers a Windows steer of the phone\'s running turn, naming that turn, and never adds a second copy', async () => {
    const running = gate();
    const rig = await harness({ agent: running.agent });
    const revision = rig.saveDraft('Shared draft');
    const phoneTurn = rig.phone.turn('Shared draft', revision);
    await running.entered;
    const windows = rig.windows();
    expect(await windows.transport.resume()).toBe(true);
    const answer = await windows.transport.steer('Shared draft', revision, '1', '1');
    expect(answer).toEqual({ draftAlreadySent: { draftRevision: revision, sentRevision: revision, exact: true, messageId: '1', sessionId: '7', turnId: '1', inThisConversation: true } });
    running.finish();
    await phoneTurn;
    expect(rig.persisted()).toEqual(['1@7:Shared draft']);
    rig.report('windows-steer-of-phone-turn-same-revision');
  });

  it('answers a retry after a lost response with the message already accepted, and posts once more only because Dan sent again', async () => {
    const rig = await harness({ agent: quick });
    const revision = rig.saveDraft('Book the table');
    const windows = rig.windows('7', true);
    await expect(windows.transport.send('Book the table', revision)).rejects.toThrow(/could not confirm/);
    const retry = await windows.transport.send('Book the table', revision);
    expect(retry).toMatchObject({ draftAlreadySent: { exact: true, messageId: '1', sessionId: '7' } });
    expect(rig.persisted()).toEqual(['1@7:Book the table']);
    expect(rig.calls.map(call => [call.route, call.status])).toEqual([['turns', 200], ['turns', 409]]);
    rig.report('lost-response-then-retry');
  });

  it('keeps distinct edits and an intentional identical repeat, and refuses an older revision without touching newer typing', async () => {
    const rig = await harness({ agent: quick });
    const windows = rig.windows();
    const sendDone = async (text: string, revision: number) => {
      const settled = windows.next('done');
      const answer = await windows.transport.send(text, revision);
      if (answer === undefined) { await settled; await windows.idle(); }
      return answer;
    };
    expect(await sendDone('Yes', rig.saveDraft('Yes'))).toBeUndefined();
    const repeat = rig.saveDraft('Yes');
    expect(await sendDone('Yes', repeat)).toBeUndefined();
    const third = rig.saveDraft('Yes, and book it');
    expect(await sendDone('Yes, and book it', third)).toBeUndefined();
    const newer = rig.saveDraft('Typed after');
    const first = 1;
    const old = await windows.transport.send('Yes', first);
    expect(old).toMatchObject({ draftAlreadySent: { draftRevision: first, sentRevision: third, exact: false } });
    expect((old as { draftAlreadySent: Record<string, unknown> }).draftAlreadySent).not.toHaveProperty('messageId');
    expect(rig.persisted().map(line => line.split(':')[1])).toEqual(['Yes', 'Yes', 'Yes, and book it']);
    expect(rig.draft()).toMatchObject({ text: 'Typed after', revision: newer });
    rig.report('distinct-edits-repeat-and-older-revision');
  });

  it('has no once-guarantee for a send without a revision, so Windows only omits it when the draft was not saved', async () => {
    const rig = await harness({ agent: quick });
    const windows = rig.windows();
    for (const text of ['Same words', 'Same words']) {
      const settled = windows.next('done');
      expect(await windows.transport.send(text)).toBeUndefined();
      await settled;
      await windows.idle();
    }
    expect(rig.persisted()).toHaveLength(2);
    rig.report('send-without-revision-characterisation');
  });

  it('refuses a draft send from another owner with nothing stored and no draftAlreadySent answer', async () => {
    const rig = await harness({ agent: quick });
    const revision = rig.saveDraft('Mine');
    rig.who.id = 'someone-else';
    const windows = rig.windows();
    await expect(windows.transport.send('Mine', revision)).rejects.toThrow(/HTTP 4\d\d/);
    expect(rig.persisted()).toEqual([]);
    expect(rig.draft()).toMatchObject({ text: 'Mine', sentRevision: null });
    rig.report('another-owner');
  });
});
