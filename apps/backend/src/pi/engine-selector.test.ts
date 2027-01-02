import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { createPiAuth, piMcpPath } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { createConversationModule } from '../core/conversation.js';
import type { ConversationAgent } from '../core/chat-agent.js';
import { failureCopy, recoveryCopy, uiNavigationHeaders } from '@jarvis/contracts';
import type { ConversationChannel, ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import { ConversationDraftAlreadySentError, ConversationSubmissionConflictError, ConversationSubmissionReceivedError } from '../core/conversation-store.js';
import { noStoredDraft, sendDraft } from '../core/conversation-drafts.js';
import { decideSubmission, submissionPayloadHash, type SubmissionReceipt } from '../core/conversation-submissions.js';
import { PiGatewayError } from './errors.js';
import { createPiGateway, createUnconfiguredPiAgent } from './gateway.js';
import { azureToolPrefix, createRemoteMcpBridge } from './remote-mcp.js';
import { createPiRoutes, type PiModuleOptions } from './routes.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry, piTurnPattern } from './turns.js';
import type { PiActivationService } from './activation.js';
import sharp from 'sharp';
import { FrameStore } from '../vision/frame-store.js';
import { ScreenVisionService, type ScreenFrameUsageStore, type ScreenVisionModel } from '../vision/screen.js';
import { createVoiceFrameCaptioner, type VoiceFrameCaptioner } from '../voice/iphone-vision.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

function setup(options: {
  piAgent?: ConversationAgent;
  beforeSave?: (text: string) => Promise<void>;
  pi?: PiModuleOptions;
  runtimeTest?: string;
  notifyReply?: NonNullable<Parameters<typeof buildApp>[2]>['notifyReply'];
  // Models the shared draft row with the real acceptance rule: one owner, saved under a lock like the transaction that stores the message.
  drafts?: boolean;
  // Models the receipt of a client submission ID: claimed first and recorded last, under the same lock as the message it names.
  submissions?: boolean;
  // Holds a receipt lookup, so a test can change the running turn while a request waits for it.
  beforeRead?: () => Promise<void>;
  // The private frame store and the vision captioner the Chat route uses for a frame the client uploaded as a handle.
  frames?: FrameStore;
  frameCaptioner?: VoiceFrameCaptioner;
} = {}) {
  const messages: ConversationMessage[] = [];
  const draft = { current: noStoredDraft, lock: Promise.resolve() };
  const receipts = new Map<string, SubmissionReceipt>();
  const channels = new Map<string, ConversationChannel>();
  const piAgent = options.pi?.gateway ?? options.piAgent;
  const store = {
    getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null, ...(options.runtimeTest ? { runtimeTest: options.runtimeTest } : {}) }),
    ...(options.submissions ? {
      readSubmission: async (owner: string, id: string) => {
        await options.beforeRead?.();
        return receipts.get(`${owner}:${id}`) ?? null;
      },
      // Like the SQL read: the owner's own receipt with its conversation's channel and the answer stored for its turn, nothing for a test.
      readSubmissionEvidence: async (owner: string, id: string) => {
        const receipt = receipts.get(`${owner}:${id}`);
        if (!receipt || options.runtimeTest) return null;
        const answer = receipt.kind === 'voice' && receipt.turnId !== receipt.messageId ? undefined : messages.find(message =>
          message.role === 'jarvis' && message.sessionId === receipt.sessionId && message.replyToTurnId === receipt.turnId);
        return { kind: receipt.kind, sessionId: receipt.sessionId, channel: channels.get(receipt.sessionId) ?? 'chat', messageId: receipt.messageId,
          turnId: receipt.turnId, ...(receipt.undispatched ? { undispatched: true } : {}), ...(answer ? { answerMessageId: answer.id } : {}) };
      },
    } : {}),
    addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      const { sessionId, role, text, model, replyToTurnId, submission } = input;
      const save = async () => {
        if (submission) {
          const decision = decideSubmission(receipts.get(`${submission.owner}:${submission.id}`), submission.payloadHash,
            submission.kind === 'voice' ? { sessionId } : undefined);
          if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
          if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
        }
        await options.beforeSave?.(text);
        const message = { id: String(messages.length + 1), sessionId, role, text, model, at: new Date(),
          ...(replyToTurnId === undefined ? {} : { replyToTurnId }) };
        if (options.drafts && input.draft) {
          const decision = sendDraft(draft.current, input.draft.revision, message.id, input.draft.remainder);
          if ('refused' in decision) {
            const { sentRevision, messageId } = decision.refused;
            const sentSession = messages.find(saved => saved.id === messageId)?.sessionId;
            throw new ConversationDraftAlreadySentError(input.draft.revision, sentRevision,
              messageId === undefined ? undefined : { messageId, ...(sentSession === undefined ? {} : { sessionId: sentSession }) });
          }
          if (decision.next) draft.current = decision.next;
        }
        messages.push(message);
        if (submission) {
          receipts.set(`${submission.owner}:${submission.id}`, {
            kind: submission.kind, payloadHash: submission.payloadHash, sessionId, messageId: message.id, turnId: submission.turnId ?? message.id,
          });
        }
        return message;
      };
      if (!(options.drafts && input.draft) && !submission) return save();
      const turnToLock = draft.lock;
      const released = Promise.withResolvers<void>();
      draft.lock = released.promise;
      await turnToLock;
      try { return await save(); } finally { released.resolve(); }
    },
    getDanMessagesAfter: async ({ sessionId, after }: { sessionId: string; after: string }) =>
      messages.filter(message => message.sessionId === sessionId && message.role === 'dan' && BigInt(message.id) > BigInt(after)),
    getDanMessageIdBySourceItemId: async () => null,
    readRecentUserMessages: async () => [],
    getHistory: async ({ submissionOwner }: { submissionOwner?: string } = {}) => ({
      messages: messages.map(message => {
        // Like the SQL store: the receipt joins by message id and shows only to the owner whose receipt it is.
        const [key, receipt] = [...receipts].find(([, saved]) => saved.messageId === message.id) ?? [];
        const proof = key !== undefined && receipt !== undefined && submissionOwner !== undefined && key.startsWith(`${submissionOwner}:`)
          ? { submissionId: key.slice(submissionOwner.length + 1), submissionKind: receipt.kind, sourceTurnId: receipt.turnId,
            ...(receipt.kind === 'voice' && receipt.undispatched ? { submissionDispatch: 'undispatched' } : {}) } : {};
        return { ...message, channel: 'chat', language: 'en', interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [], ...proof };
      }),
      nextCursor: null,
    }),
  } as unknown as ConversationStore;
  const current: ConversationAgent = { stream: async function* () { yield 'from the current engine'; } };
  const app = buildApp(config, undefined, {
    modules: [createConversationModule(options.frames, options.frameCaptioner ? { frameCaptioner: options.frameCaptioner } : {}), ...(options.pi
      ? [{ id: 'pi', tools: [], registerRoutes: createPiRoutes(options.pi) }] : [])],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    conversationStore: store, conversationAgent: current,
    ...(piAgent ? { piAgent } : {}),
    ...(options.pi ? { piAuth: options.pi.auth } : {}),
    ...(options.notifyReply ? { notifyReply: options.notifyReply } : {}),
  });
  apps.push(app);
  const turn = async (payload: Record<string, unknown>) => {
    const response = await app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns', payload,
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
    });
    const events = response.statusCode !== 200 ? [] : response.body.split('\n\n').filter(Boolean).map((frame) => ({
      name: /^event: (.*)$/mu.exec(frame)![1]!, data: JSON.parse(/^data: (.*)$/mu.exec(frame)![1]!) as Record<string, unknown>,
    }));
    return { status: response.statusCode, events };
  };
  // Like the draft PUT: every save is a new revision and the sent record stays.
  const saveDraft = (text: string) => {
    draft.current = { ...draft.current, text, revision: draft.current.revision + 1 };
    return draft.current.revision;
  };
  return { app, turn, messages, saveDraft, draft: () => draft.current, receipts, channels };
}

// A PI activation that only opens the turn's tool grant, so a test can run the real gateway without the situation service.
function fixtureActivations(registry: ReturnType<typeof createPiTurnRegistry>): PiActivationService {
  let activationSequence = 0;
  return {
    situation: { context: async () => ({ text: '', view: {} as never }) } as never,
    async begin(input) {
      activationSequence += 1;
      const id = `00000000-0000-4000-8000-${String(activationSequence).padStart(12, '0')}`;
      const grant = registry.open({
        ownerObjectId: input.ownerObjectId, sessionId: input.sessionId, messageId: input.messageId,
        ...(input.brain ? { brain: input.brain } : {}), signal: input.signal,
        activation: {
          id, type: input.type, source: input.source, slotKey: input.slotKey ?? null,
          stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [],
        },
      });
      return {
        grant, context: '', situation: {
          state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64),
          staleSources: [], missingSources: [], disabledSources: [], freshSources: [], asOf: null, updatedAt: null, lastActivation: null,
        },
      };
    },
    async failed() {},
  };
}

it('answers the iPhone Azure question through PI MCP in a reused owner conversation when its context changes', async () => {
  const registry = createPiTurnRegistry();
  const store = createMemoryPiStore();
  const activations = fixtureActivations(registry);
  const owner = config.auth.ownerObjectId;
  await store.bindConversation(owner, 'jarvis-pi', 'existing-pi-conversation', AbortSignal.timeout(1_000));
  const secret = 'A'.repeat(43);
  const auth = createPiAuth(config.auth.tenantId, secret);
  const catalogue = { name: 'group_resource_list', description: 'List resources in an Azure resource group', inputSchema: { type: 'object' } };
  const remoteCalls: unknown[] = [];
  const bridge = createRemoteMcpBridge({
    url: 'https://azure.example/mcp', prefix: azureToolPrefix, label: 'Azure', token: async () => 'fixture',
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { id: number; method: string; params?: unknown };
      if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (request.method === 'tools/call') remoteCalls.push(request.params);
      const result = request.method === 'tools/list' ? { tools: [catalogue] }
        : request.method === 'tools/call' ? { content: [{ type: 'text', text: 'fixture-storage, fixture-app' }] }
          : { protocolVersion: '2025-06-18', capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id: request.id, result });
    },
  });
  let context = 'Old environment context';
  const logs: Array<Record<string, unknown>> = [];
  const sse = (delta: string) => new Response(
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta })}\n\ndata: {"type":"response.completed","response":{}}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
  const gateway = createPiGateway({
    agentName: 'jarvis-pi', projectEndpoint: 'https://foundry.example/api/projects/jarvis',
    owner, store, registry, activations, monthlyCapDkk: 250, timeZone: 'Europe/Copenhagen',
    getToken: async () => 'fixture', context: async () => context,
    log: (event, fields) => { if (event === 'pi.turn') logs.push(fields); },
    fetcher: async (url, init) => {
      expect(String(url)).toContain('/agents/jarvis-pi/endpoint/protocols/openai/responses');
      const request = JSON.parse(String(init?.body)) as { conversation: string; input: Array<{ content: string }> };
      expect(request.conversation).toBe('existing-pi-conversation');
      const text = request.input[0]!.content;
      if (text.endsWith('\nhello')) return sse('Hello.');
      expect(text).toContain(context);
      expect(text).toMatch(/\nwhat's in my Jarvis resource group\?$/u);
      // The managed instructions take the reference from the first line, not from context or the history.
      const turn = /^\[Turn (\S+) \| /u.exec(text)?.[1];
      if (!turn || !piTurnPattern.test(turn)) return sse('I do not have a valid tool reference.');
      expect(registry.resolve(turn)).toMatchObject({ messageId: '3', sessionId: '7' });
      expect(registry.resolve(turn)?.smoke).toBeUndefined();
      const find = await mcp('find_tools', { turn, query: 'azure resource group' });
      expect(find.result.tools).toContainEqual(expect.objectContaining({ name: 'az_group_resource_list' }));
      const call = await mcp('call_tool', {
        turn, name: 'az_group_resource_list', arguments: { subscription: 'fixture-subscription', resource_group: 'fixture-rg' },
      });
      expect(call.outcome).toBe('ok');
      return sse(call.result);
    },
  });
  const { app, messages, turn } = setup({ pi: { gateway, registry, auth, monthlyCapDkk: 250, bridges: [bridge] } });
  async function mcp(name: string, args: Record<string, unknown>) {
    const response = await app.inject({
      method: 'POST', url: piMcpPath,
      headers: { authorization: `Bearer jp.${secret}`, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    expect(response.statusCode).toBe(200);
    const body = response.body.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? response.body;
    return JSON.parse(JSON.parse(body).result.content[0].text);
  }
  await turn({ engine: 'pi', text: 'hello' });
  context = 'Updated environment note: subscription fixture-subscription, resource group fixture-rg';
  const answer = await turn({ engine: 'pi', text: "what's in my Jarvis resource group?" });
  expect(answer.events.map(event => event.name)).toEqual(['user', 'delta', 'done']);
  expect(answer.events[1]?.data.text).toBe('fixture-storage, fixture-app');
  expect(messages.at(-1)).toMatchObject({ role: 'jarvis', model: 'pi', text: 'fixture-storage, fixture-app' });
  expect(remoteCalls).toEqual([{ name: 'group_resource_list', arguments: { subscription: 'fixture-subscription', resource_group: 'fixture-rg' } }]);
  expect(logs[0]).toMatchObject({ azureCatalogue: 'not_searched', azureToolsOffered: 0, azureCalls: { attempts: 0, ok: 0, refused: 0, error: 0 } });
  expect(logs[1]).toMatchObject({ azureCatalogue: 'ready', azureToolsOffered: 1, azureCalls: { attempts: 1, ok: 1, refused: 0, error: 0 } });
  expect(JSON.stringify(logs)).not.toMatch(/jt-|fixture-|resource group/iu);
});

describe('PI is the default engine on the chat turn', () => {
  it('runs a turn without an engine on PI', async () => {
    const { turn, messages } = setup({ piAgent: { stream: async function* () { yield 'from PI'; } } });
    const result = await turn({ text: 'hi' });
    expect(result.events.map((event) => event.name)).toEqual(['user', 'delta', 'done']);
    expect(result.events[1]!.data.text).toBe('from PI');
    expect(messages.at(-1)).toMatchObject({ role: 'jarvis', model: 'pi' });
  });

  it('still delivers a saved reply when its notification fails', async () => {
    const { app, turn, messages } = setup({
      piAgent: { stream: async function* () { yield 'Saved answer'; } },
      notifyReply: () => { throw new Error('fixture notification failed'); },
    });
    const result = await turn({ text: 'hi' });
    expect(result.events.map(event => event.name)).toEqual(['user', 'delta', 'done']);
    expect(messages.at(-1)).toMatchObject({ role: 'jarvis', text: 'Saved answer', replyToTurnId: '1' });
    const cancel = await app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns/1/cancel',
      headers: { authorization: 'Bearer a.b.c' }, payload: {},
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toEqual({ cancelled: false });
    const history = await app.inject({
      method: 'GET', url: '/conversation/history', headers: { authorization: 'Bearer a.b.c' },
    });
    expect(history.statusCode).toBe(200);
    expect(history.json().messages.at(-1)).toMatchObject({ replyToTurnId: '1', text: 'Saved answer' });
  });

  it('confirms an owner stop without activating an already queued follow-up', async () => {
    const entered = Promise.withResolvers<void>();
    const activated: string[] = [];
    const { app, turn, messages } = setup({
      piAgent: { stream: async function* (input, _authorization, signal) {
        activated.push(input.text);
        entered.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        if (!signal.aborted) yield 'Uncancelled fixture reply';
      } },
    });
    const saved = vi.spyOn(app.conversationStore!, 'addMessage');
    const result = turn({ text: 'hi', draftRevision: 2 });
    await entered.promise;
    expect((await app.inject({
      method: 'POST', url: '/conversation/sessions/7/steer',
      headers: { authorization: 'Bearer a.b.c', 'x-jarvis-turn-id': '1' }, payload: { text: 'One more request', draftRevision: 5 },
    })).statusCode).toBe(202);
    expect((await app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns/1/cancel',
      headers: { authorization: 'Bearer a.b.c' }, payload: {},
    })).statusCode).toBe(200);
    expect((await result).events.at(-1)).toEqual({
      name: 'error', data: { code: 'stopped', error: failureCopy.stopped.chat },
    });
    expect(activated).toEqual(['hi']);
    expect(messages.map(message => message.text)).toEqual(['hi', 'One more request']);
    expect(saved.mock.calls.map(([input]) => input.draft)).toEqual([2, 5].map(revision => ({ owner: config.auth.ownerObjectId, revision, remainder: expect.any(Function) })));
  });

  it.each([
    ['nothing ran', undefined, recoveryCopy.generic.en],
    ['only reads ran', false, recoveryCopy.generic.en],
    ['an action could have run', true, recoveryCopy.unsure.en],
  ] as const)('does not report a service shutdown as a user stop, and warns about a half-done request only when %s', async (_name, possible, wording) => {
    const entered = Promise.withResolvers<void>();
    const { app, turn, messages } = setup({
      piAgent: { stream: async function* (input, _authorization, signal) {
        if (possible !== undefined) {
          input.onToolActivity?.({ state: 'started', id: 'run:1' });
          input.onEffects?.(possible);
        }
        entered.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        if (!signal.aborted) yield 'Uncancelled fixture reply';
      } },
    });
    const replayStarted = Promise.withResolvers<void>();
    const replayPath = '/conversation/sessions/7/turns/1/events';
    app.addHook('onSend', async (request) => {
      if (request.url === replayPath) replayStarted.resolve();
    });
    const result = turn({ text: 'hi' });
    await entered.promise;
    const active = await app.inject({ method: 'GET', url: '/conversation/turns/active', headers: { authorization: 'Bearer a.b.c' } });
    const replay = app.inject({ method: 'GET', url: replayPath, headers: { authorization: 'Bearer a.b.c' } }).then(response => response);
    await replayStarted.promise;
    const [ended, reattached] = await Promise.all([result, replay, app.close()]);
    expect(active.json()).toEqual({ turns: [{ sessionId: '7', messageId: '1', language: 'en' }] });
    expect(ended.events.at(-1)).toEqual({ name: 'reconnect', data: {} });
    expect(reattached.statusCode).toBe(200);
    expect(reattached.body).toContain(`event: error\ndata: ${JSON.stringify({ error: wording })}\n\n`);
    expect(reattached.body).not.toContain(failureCopy.stopped.chat);
    expect(messages.map(message => message.role)).toEqual(['dan']);
  });

  it('keeps the original result and delivers both follow-ups in order on the original turn', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const inputs: { messageId: string; text: string }[] = [];
    const { app, turn, messages } = setup({
      piAgent: { stream: async function* (input, _authorization, signal) {
        inputs.push({ messageId: input.messageId, text: input.text });
        if (!input.steering) {
          entered.resolve();
          await finish.promise;
          expect(signal.aborted).toBe(false);
          yield 'I checked the map.';
        } else {
          expect(input.turnId).toBe('1');
          yield 'Answer to ' + input.text;
        }
      } },
    });
    const result = turn({ text: 'Find the Maps problem' });
    await entered.promise;
    for (const text of ['Find out', 'Include the iPhone result']) {
      const response = await app.inject({
        method: 'POST', url: '/conversation/sessions/7/steer', headers: { authorization: 'Bearer a.b.c' }, payload: { text },
      });
      expect(response.statusCode).toBe(202);
    }
    finish.resolve();
    const { events } = await result;
    expect(inputs).toEqual(messages.filter(m => m.role === 'dan').map(m => ({ messageId: m.id, text: m.text })));
    expect(inputs.map(m => m.text)).toEqual(['Find the Maps problem', 'Find out', 'Include the iPhone result']);
    expect(events.map(event => event.name)).toEqual(['user', 'delta', 'continued', 'delta', 'continued', 'delta', 'done']);
    expect(events.at(-1)?.data).toMatchObject({ text: 'Answer to Include the iPhone result', replyToTurnId: '1' });
    expect(messages.filter(m => m.role === 'jarvis').map(m => m.text)).toEqual([
      'I checked the map.', 'Answer to Find out', 'Answer to Include the iPhone result',
    ]);
  });

  it('names the busy turn on a refused new turn, stores nothing for it and never steers it', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const inputs: { text: string; steering: boolean | undefined }[] = [];
    const { app, turn, messages } = setup({
      piAgent: { stream: async function* (input) {
        inputs.push({ text: input.text, steering: input.steering });
        entered.resolve();
        await finish.promise;
        yield 'Running answer.';
      } },
    });
    const post = (payload: Record<string, unknown>, headers: Record<string, string> = {}) => app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns', payload,
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json', ...headers },
    });
    const running = turn({ text: 'First request' });
    await entered.promise;
    const refused = await post({ text: 'Independent request', draftRevision: 3 });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({
      error: failureCopy.still_answering.chat, code: 'chat_turn_active', sessionId: '7', turnId: '1', draftRevision: 3,
    });
    expect((await app.inject({ method: 'GET', url: '/conversation/turns/active', headers: { authorization: 'Bearer a.b.c' } }))
      .json().turns).toEqual([{ sessionId: '7', messageId: '1', language: 'en' }]);
    // The refused request has no id of its own: a client's explicit steer must name the running turn, never the refused text.
    const mismatch = await app.inject({
      method: 'POST', url: '/conversation/sessions/7/steer', headers: { authorization: 'Bearer a.b.c', 'x-jarvis-turn-id': '2' },
      payload: { text: 'Independent request', draftRevision: 4 },
    });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json()).toEqual({
      error: 'No active chat turn to steer', code: 'turn_mismatch', sessionId: '7', turnId: '1', draftRevision: 4,
    });
    expect((await post({ text: 'No draft here' })).json()).not.toHaveProperty('draftRevision');
    // A bare 409 never proves busy: every other refusal has its own code, and only chat_turn_active means busy.
    const otherConflict = await post({ text: 'Mail', mailSelection: { accountId: 'a', threadId: 't', messageId: 'm', revision: 'r' } });
    expect(otherConflict.statusCode).toBe(409);
    expect(otherConflict.json()).toEqual({ error: 'Mail selection unavailable', code: 'mail_selection_unavailable' });
    finish.resolve();
    await running;
    expect(messages.filter(message => message.role === 'dan').map(message => message.text)).toEqual(['First request']);
    expect(inputs).toEqual([{ text: 'First request', steering: undefined }]);
    // Once the turn has ended the same request is accepted as its own turn.
    expect((await post({ text: 'Independent request' })).statusCode).toBe(200);
    expect(inputs.at(-1)).toEqual({ text: 'Independent request', steering: undefined });
  });

  it('tells each caller whether its own owner session started the running turn, and never sends a session id', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { app } = setup({
      piAgent: { stream: async function* () { entered.resolve(); await finish.promise; yield 'Running answer.'; } },
    });
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-session'];
      if (typeof id === 'string') request.ownerSession = { id, prefix: id.slice(0, 8) };
    });
    const as = (session?: string) => ({
      authorization: 'Bearer a.b.c', 'content-type': 'application/json', ...(session ? { 'x-test-session': session } : {}),
    });
    const running = app.inject({ method: 'POST', url: '/conversation/sessions/7/turns', payload: { text: 'First request' }, headers: as('windows-session') });
    await entered.promise;
    const bodies: string[] = [];
    const seen = async (request: Parameters<typeof app.inject>[0]) => {
      const response = await app.inject(request);
      bodies.push(response.body);
      return response.json();
    };
    const own = (session?: string) => Promise.all([
      seen({ method: 'GET', url: '/conversation/turns/active', headers: as(session) }).then(body => body.turns[0].own),
      seen({ method: 'POST', url: '/conversation/sessions/7/turns', payload: { text: 'Second request' }, headers: as(session) }).then(body => body.own),
      seen({ method: 'POST', url: '/conversation/sessions/7/steer', payload: { text: 'Steer' }, headers: { ...as(session), 'x-jarvis-turn-id': '99' } })
        .then(body => body.own),
    ]);
    expect(await own('windows-session')).toEqual([true, true, true]);
    expect(await own('iphone-session')).toEqual([false, false, false]);
    expect(await own()).toEqual([undefined, undefined, undefined]);
    expect(bodies.join('')).not.toMatch(/windows-session|iphone-session|x-test-session/u);
    finish.resolve();
    await running;
  });

  describe('shared draft acceptance', () => {
    // One saved draft revision names one version of what Dan wrote, and the first message accepted for it is the only one.
    const gate = () => {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      let calls = 0;
      // Only the first activation waits, so a follow-up or another session's turn answers at once.
      const agent: ConversationAgent = {
        stream: async function* () {
          calls += 1;
          if (calls === 1) { entered.resolve(); await finish.promise; }
          yield 'Answer.';
        },
      };
      return { entered: entered.promise, finish: () => finish.resolve(), agent };
    };
    const headers = { authorization: 'Bearer a.b.c', 'content-type': 'application/json' };
    // Activation n waits until release(n); later ones answer at once. reached(n) is when activation n starts.
    const sequence = (held: number) => {
      const holds = Array.from({ length: held }, () => Promise.withResolvers<void>());
      const starts = Array.from({ length: held }, () => Promise.withResolvers<void>());
      let calls = 0;
      const agent: ConversationAgent = {
        stream: async function* () {
          const index = calls++;
          starts[index]?.resolve();
          await holds[index]?.promise;
          yield 'Answer.';
        },
      };
      return { agent, reached: (index: number) => starts[index]!.promise, release: (index: number) => holds[index]!.resolve() };
    };
    const post = (app: ReturnType<typeof setup>['app'], payload: Record<string, unknown>, session = '7') => app.inject({
      method: 'POST', url: `/conversation/sessions/${session}/turns`, payload, headers,
    });
    const steer = (app: ReturnType<typeof setup>['app'], payload: Record<string, unknown>, target = '1', session = '7') => app.inject({
      method: 'POST', url: `/conversation/sessions/${session}/steer`, payload, headers: { ...headers, 'x-jarvis-turn-id': target },
    });
    const sent = (messages: ConversationMessage[]) => messages.filter(message => message.role === 'dan').map(message => message.text);

    it('refuses the phone retry that was queued behind a busy turn once Windows steered the same draft', async () => {
      const running = gate();
      const { app, turn, messages, saveDraft, draft } = setup({ piAgent: running.agent, drafts: true });
      const first = turn({ text: 'First request' });
      await running.entered;
      const revision = saveDraft('Independent request');
      const busy = await post(app, { text: 'Independent request', draftRevision: revision });
      expect([busy.statusCode, busy.json().code]).toEqual([409, 'chat_turn_active']);
      expect(draft()).toMatchObject({ text: 'Independent request', revision: 1, sentRevision: null });
      const windows = await steer(app, { text: 'Independent request', draftRevision: revision });
      expect(windows.statusCode).toBe(202);
      expect(draft()).toEqual({ text: '', revision: 2, sentRevision: 1, sentMessageId: '2' });
      running.finish();
      await first;
      const retry = await post(app, { text: 'Independent request', draftRevision: revision });
      expect(retry.statusCode).toBe(409);
      expect(retry.json()).toEqual({
        error: 'This draft was already sent. Nothing new was sent.', code: 'draft_already_sent',
        draftRevision: 1, sentRevision: 1, messageId: '2', sessionId: '7',
      });
      expect(sent(messages)).toEqual(['First request', 'Independent request']);
      // The refusal left nothing running: the next draft is its own turn.
      expect((await post(app, { text: 'Next request', draftRevision: saveDraft('Next request') })).statusCode).toBe(200);
    });

    it.each(['phone first', 'Windows first'])('keeps one copy when an explicit Windows steer races an unseen phone submission (%s)', async order => {
      const running = gate();
      const writing = Promise.withResolvers<void>();
      const { app, turn, messages, saveDraft, draft } = setup({
        piAgent: running.agent, drafts: true,
        beforeSave: async text => { if (text === 'Shared draft') await writing.promise; },
      });
      const first = turn({ text: 'First request' });
      await running.entered;
      const revision = saveDraft('Shared draft');
      const phone = () => post(app, { text: 'Shared draft', draftRevision: revision });
      const windows = () => steer(app, { text: 'Shared draft', draftRevision: revision });
      const calls: Record<string, () => ReturnType<typeof phone>> = { phone, windows };
      const launchOrder = order === 'phone first' ? ['phone', 'windows'] : ['windows', 'phone'];
      const started = Object.fromEntries(launchOrder.map(name => [name, calls[name]!()]));
      const phoneResponse = started.phone!, windowsResponse = started.windows!;
      // The phone is refused as busy while the steer is still being stored, and that refusal claims nothing.
      const busy = await phoneResponse;
      expect([busy.statusCode, busy.json().code]).toEqual([409, 'chat_turn_active']);
      expect(draft()).toMatchObject({ text: 'Shared draft', revision: 1, sentRevision: null });
      writing.resolve();
      expect((await windowsResponse).statusCode).toBe(202);
      running.finish();
      await first;
      const retry = await phone();
      expect([retry.statusCode, retry.json()]).toEqual([409, expect.objectContaining({ code: 'draft_already_sent', messageId: '2', sessionId: '7' })]);
      expect(sent(messages)).toEqual(['First request', 'Shared draft']);
    });

    it('refuses an explicit Windows steer that still shows an older turn or an unseen phone submission, and a stale Send after it', async () => {
      const turns = sequence(2);
      const { app, turn, messages, saveDraft, draft } = setup({ piAgent: turns.agent, drafts: true });
      const first = turn({ text: 'First request' });
      await turns.reached(0);
      const revision = saveDraft('Shared draft');
      turns.release(0);
      await first;
      // The phone has not told Windows: it submits the draft as its own turn while Windows still shows the first reply.
      const phone = post(app, { text: 'Shared draft', draftRevision: revision });
      await turns.reached(1);
      const olderTurn = await steer(app, { text: 'Shared draft', draftRevision: revision }, '1');
      // Ids: 1 is the first request, 2 its answer, 3 the phone's submission, which is the turn now running.
      expect([olderTurn.statusCode, olderTurn.json().code, olderTurn.json().turnId]).toEqual([409, 'turn_mismatch', '3']);
      // After a refresh Windows names the phone's turn, but its draft revision is the one that turn already took.
      const named = await steer(app, { text: 'Shared draft', draftRevision: revision }, '3');
      expect([named.statusCode, named.json()]).toEqual([409, {
        error: 'This draft was already sent. Nothing new was sent.', code: 'draft_already_sent',
        draftRevision: 1, sentRevision: 1, messageId: '3', sessionId: '7', turnId: '3',
      }]);
      turns.release(1);
      expect((await phone).statusCode).toBe(200);
      const staleSend = await post(app, { text: 'Shared draft', draftRevision: revision });
      expect([staleSend.statusCode, staleSend.json()]).toEqual([409, expect.objectContaining({
        code: 'draft_already_sent', messageId: '3', sessionId: '7', turnId: '3',
      })]);
      expect(sent(messages)).toEqual(['First request', 'Shared draft']);
      expect(draft()).toEqual({ text: '', revision: 2, sentRevision: 1, sentMessageId: '3' });
    });

    it('acknowledges a stop at once, keeps the session unavailable until the stopped work settles, and never stores its late answer', async () => {
      const entered = Promise.withResolvers<void>();
      const lateWork = Promise.withResolvers<void>();
      const activated: string[] = [];
      // A lookup that ignores the abort and only ends when its own answer arrives.
      const agent: ConversationAgent = {
        stream: async function* (input) {
          activated.push(input.text);
          if (input.text === 'Slow lookup') {
            entered.resolve();
            await lateWork.promise;
            yield 'Late answer to the lookup';
            return;
          }
          yield `Answer to ${input.text}`;
        },
      };
      const { app, turn, messages, saveDraft, draft } = setup({ piAgent: agent, drafts: true });
      const turnsActive = async () => (await app.inject({ method: 'GET', url: '/conversation/turns/active', headers })).json().turns;
      const cancel = (session: string, turnId: string) => app.inject({
        method: 'POST', url: `/conversation/sessions/${session}/turns/${turnId}/cancel`, headers, payload: {},
      });
      const slow = turn({ text: 'Slow lookup' });
      await entered.promise;

      // An independent question from the other device does not wait for the lookup and does not replace it.
      const other = await post(app, { text: 'Independent question' }, '8');
      expect([other.statusCode, other.body]).toEqual([200, expect.stringContaining('Answer to Independent question')]);
      expect(await turnsActive()).toEqual([{ sessionId: '7', messageId: '1', language: 'en' }]);

      // A stop names exactly one turn: another session's turn id, or an unknown one, stops nothing.
      expect([(await cancel('8', '1')).statusCode, (await cancel('7', '999')).statusCode]).toEqual([404, 404]);
      expect(await turnsActive()).toEqual([{ sessionId: '7', messageId: '1', language: 'en' }]);

      expect((await cancel('7', '1')).json()).toEqual({ cancelled: true });
      // Acknowledged is not reusable: the lookup is still unwinding, so the turn is named as stopping everywhere.
      expect(await turnsActive()).toEqual([{ sessionId: '7', messageId: '1', language: 'en', stopping: true }]);
      const draftRevision = saveDraft('Next request');
      const refusedTurn = await post(app, { text: 'Next request', draftRevision });
      expect([refusedTurn.statusCode, refusedTurn.json()]).toEqual([409, {
        error: failureCopy.still_answering.chat, code: 'chat_turn_active', sessionId: '7', turnId: '1', stopping: true, draftRevision,
      }]);
      const refusedSteer = await steer(app, { text: 'Next request', draftRevision });
      expect([refusedSteer.statusCode, refusedSteer.json()]).toEqual([409, {
        error: 'No active chat turn to steer', code: 'turn_stopping', sessionId: '7', turnId: '1', draftRevision,
      }]);
      // Neither refusal stored the text or claimed the draft, so Dan's draft is still his.
      expect(sent(messages)).toEqual(['Slow lookup', 'Independent question']);
      expect(draft()).toMatchObject({ text: 'Next request', sentRevision: null });

      // The late answer arrives: it is not stored, and only now is the session free.
      lateWork.resolve();
      const stopped = (await slow).events;
      expect(stopped.at(-1)).toEqual({ name: 'error', data: { code: 'stopped', error: failureCopy.stopped.chat } });
      expect(JSON.stringify(stopped)).not.toContain('Late answer');
      expect(messages.map(message => message.text)).toEqual(['Slow lookup', 'Independent question', 'Answer to Independent question']);
      expect(await turnsActive()).toEqual([]);

      // Reusing the session now is a plain turn: the draft is accepted once, and the stopped lookup is not run again.
      const reused = await post(app, { text: 'Next request', draftRevision });
      expect([reused.statusCode, reused.body]).toEqual([200, expect.stringContaining('Answer to Next request')]);
      expect((await post(app, { text: 'Next request', draftRevision })).json().code).toBe('draft_already_sent');
      expect(activated).toEqual(['Slow lookup', 'Independent question', 'Next request']);
      expect(sent(messages)).toEqual(['Slow lookup', 'Independent question', 'Next request']);
    });

    it('refuses a stale Send from a device that missed the other device finishing the same draft', async () => {
      const { app, messages, saveDraft } = setup({ piAgent: { stream: async function* () { yield 'Answer.'; } }, drafts: true });
      const revision = saveDraft('Hello from the phone');
      expect((await post(app, { text: 'Hello from the phone', draftRevision: revision })).statusCode).toBe(200);
      const stale = await post(app, { text: 'Hello from the phone', draftRevision: revision });
      expect([stale.statusCode, stale.json()]).toEqual([409, expect.objectContaining({
        code: 'draft_already_sent', messageId: '1', sessionId: '7', turnId: '1', sentRevision: 1, draftRevision: 1,
      })]);
      expect(sent(messages)).toEqual(['Hello from the phone']);
      // Steering takes the same path: a stale steer of a sent draft is refused too.
      const running = gate();
      const second = setup({ piAgent: running.agent, drafts: true });
      const turn = second.turn({ text: 'First request' });
      await running.entered;
      const draftRevision = second.saveDraft('One more thing');
      expect((await steer(second.app, { text: 'One more thing', draftRevision })).statusCode).toBe(202);
      const again = await steer(second.app, { text: 'One more thing', draftRevision });
      expect([again.statusCode, again.json().code, again.json().messageId, again.json().sessionId]).toEqual([409, 'draft_already_sent', '2', '7']);
      expect(again.json()).not.toHaveProperty('turnId');
      running.finish();
      await turn;
      expect(sent(second.messages)).toEqual(['First request', 'One more thing']);
    });

    it('accepts exactly one of two simultaneous sends of the same draft across routes and sessions', async () => {
      const running = gate();
      const writing = Promise.withResolvers<void>();
      const { app, turn, messages, saveDraft, draft } = setup({
        piAgent: running.agent, drafts: true,
        beforeSave: async text => { if (text === 'Same draft') await writing.promise; },
      });
      const first = turn({ text: 'First request' });
      await running.entered;
      const revision = saveDraft('Same draft');
      const race = Promise.all([
        steer(app, { text: 'Same draft', draftRevision: revision }),
        post(app, { text: 'Same draft', draftRevision: revision }, '8'),
        steer(app, { text: 'Same draft', draftRevision: revision }),
      ]);
      await new Promise<void>(resolve => setImmediate(resolve));
      writing.resolve();
      const results = await race;
      const accepted = results.filter(result => result.statusCode !== 409);
      expect(accepted).toHaveLength(1);
      expect(results.filter(result => result.statusCode === 409).map(result => result.json().code)).toEqual(['draft_already_sent', 'draft_already_sent']);
      expect(sent(messages).filter(text => text === 'Same draft')).toHaveLength(1);
      expect(draft()).toMatchObject({ text: '', revision: 2, sentRevision: 1 });
      running.finish();
      await first;
      // Neither the refused steers nor the refused turn left a session marked busy.
      expect((await post(app, { text: 'Later', draftRevision: saveDraft('Later') }, '8')).statusCode).toBe(200);
    });

    it('keeps distinct edits and intentional repeats, and does not clear a newer edit when an older revision is sent', async () => {
      const { app, messages, saveDraft, draft } = setup({ piAgent: { stream: async function* () { yield 'Answer.'; } }, drafts: true });
      const first = saveDraft('Yes');
      expect((await post(app, { text: 'Yes', draftRevision: first })).statusCode).toBe(200);
      // Typing the same words again is a new saved revision, so it is a new request.
      expect((await post(app, { text: 'Yes', draftRevision: saveDraft('Yes') })).statusCode).toBe(200);
      // Another device edited after this revision was saved: the older text is accepted, the newer edit stays.
      const older = saveDraft('Older text');
      saveDraft('Newer edit in progress');
      expect((await post(app, { text: 'Older text', draftRevision: older })).statusCode).toBe(200);
      expect(draft()).toMatchObject({ text: 'Newer edit in progress', revision: older + 1, sentRevision: older });
      expect((await post(app, { text: 'Newer edit in progress', draftRevision: older + 1 })).statusCode).toBe(200);
      expect(sent(messages)).toEqual(['Yes', 'Yes', 'Older text', 'Newer edit in progress']);
      // A version older than the newest sent one is refused, with the client's own draft untouched.
      const stale = await post(app, { text: 'Older text', draftRevision: older - 1 });
      expect(stale.json()).toMatchObject({ code: 'draft_already_sent', sentRevision: older + 1 });
      expect(stale.json()).not.toHaveProperty('messageId');
    });

    it('treats a send without a saved draft as it always did', async () => {
      const { app, messages } = setup({ piAgent: { stream: async function* () { yield 'Answer.'; } }, drafts: true });
      expect((await post(app, { text: 'No draft' })).statusCode).toBe(200);
      expect((await post(app, { text: 'No draft' })).statusCode).toBe(200);
      expect((await post(app, { text: 'Revision zero', draftRevision: 0 })).statusCode).toBe(200);
      expect((await post(app, { text: 'Revision zero', draftRevision: 0 })).statusCode).toBe(200);
      expect(sent(messages)).toEqual(['No draft', 'No draft', 'Revision zero', 'Revision zero']);
    });

    // One press of Send or Steer is one UUID the client keeps for an explicit retry of that press. The server never compares the words
    // with earlier messages, so a deliberate repeat is a new press with a new ID.
    describe('client submission identity', () => {
      const id = '0F8FAD5B-D9CB-469F-A165-70867728950E';
      const another = '6B29FC40-CA47-1067-B31D-00DD010662DA';
      const answers: ConversationAgent = { stream: async function* () { yield 'Answer.'; } };
      it('answers a notification once in the original conversation without consuming an unrelated draft', async () => {
        const { app, messages, saveDraft, draft } = setup({ piAgent: answers, submissions: true, drafts: true });
        const questionId = id.toLowerCase();
        const submission = { submissionId: questionId, notificationQuestionId: questionId, text: 'An hour earlier' };
        const read = vi.fn(async () => 'Question about the departure reminder');
        app.proactiveConversationContext = { read, select: async () => false, subscribe: () => () => {} };
        app.conversationStore!.notificationQuestions = async () => [{ id: questionId, sessionId: '7', messageId: '31',
          summary: 'When?', options: [], sentAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }];
        saveDraft('Unsent words');
        const original = draft();
        expect((await post(app, submission, '8')).statusCode).toBe(409);
        expect((await post(app, { ...submission, submissionId: another })).statusCode).toBe(400);
        expect((await post(app, { ...submission, draftRevision: 0 })).statusCode).toBe(400);
        expect(read).not.toHaveBeenCalled();
        const accepted = await post(app, submission);
        expect(accepted.statusCode).toBe(200);
        expect(accepted.body).toContain(questionId);
        expect(read).toHaveBeenCalledExactlyOnceWith(config.auth.ownerObjectId, { sessionId: '7', messageId: '31' });
        expect((await post(app, submission)).json()).toMatchObject({ code: 'submission_received', sessionId: '7', submissionId: questionId });
        expect((await post(app, { ...submission, text: 'Later instead' })).statusCode).toBe(409);
        expect(sent(messages)).toEqual(['An hour earlier']);
        expect(draft()).toEqual(original);
        await app.close();
      });
      const received = (extra: Record<string, unknown>, submissionId = id) => ({
        error: 'This message was already received. Nothing new was sent.', code: 'submission_received', submissionId, sessionId: '7', ...extra,
      });
      const cancel = (app: ReturnType<typeof setup>['app'], turnId: string) => app.inject({
        method: 'POST', url: `/conversation/sessions/7/turns/${turnId}/cancel`, headers, payload: {},
      });

      it('answers a retry of a Steer whose 202 was lost with the stored message, also after the target turn finished', async () => {
        const running = gate();
        const { app, turn, messages } = setup({ piAgent: running.agent, submissions: true });
        const first = turn({ text: 'First request' });
        await running.entered;
        const accepted = await steer(app, { text: 'Add oat milk', submissionId: id });
        expect([accepted.statusCode, accepted.json()]).toEqual([202, expect.objectContaining({ id: '2', sourceTurnId: '1', submissionId: id })]);
        // The client never read that 202. The retry is the same press, so it is identified, not stored again.
        const retry = await steer(app, { text: 'Add oat milk', submissionId: id.toLowerCase() });
        expect([retry.statusCode, retry.json()]).toEqual([409, received(
          { kind: 'steer', messageId: '2', sourceTurnId: '1', turnId: '1' }, id.toLowerCase())]);
        running.finish();
        await first;
        // The target turn has finished: the retry still finds its message, while a new press learns the turn is over.
        const late = await steer(app, { text: 'Add oat milk', submissionId: id });
        expect(late.json()).toEqual(received({ kind: 'steer', messageId: '2', sourceTurnId: '1', turnId: '1' }));
        expect((await steer(app, { text: 'Add oat milk', submissionId: another })).json().code).toBe('no_active_turn');
        expect(sent(messages)).toEqual(['First request', 'Add oat milk']);
      });

      it('refuses a Steer whose receipt lookup outlived its turn against the turn running now and stores nothing', async () => {
        const turns = sequence(2);
        const looking = Promise.withResolvers<void>();
        const lookup = Promise.withResolvers<void>();
        const { app, turn, messages } = setup({ piAgent: turns.agent, submissions: true, beforeRead: async () => { looking.resolve(); await lookup.promise; } });
        const first = turn({ text: 'First request' });
        await turns.reached(0);
        const late = steer(app, { text: 'Add oat milk', submissionId: id });
        await looking.promise;
        // The turn it was aimed at finishes and another starts while the lookup waits: the steer is judged against the turn running now.
        turns.release(0);
        await first;
        const second = turn({ text: 'Second request' });
        await turns.reached(1);
        lookup.resolve();
        const refused = await late;
        expect([refused.statusCode, refused.json().code, refused.json().turnId]).toEqual([409, 'turn_mismatch', '3']);
        turns.release(1);
        await second;
        expect(sent(messages)).toEqual(['First request', 'Second request']);
      });

      it('refuses a Steer whose receipt lookup outlived its turn when no turn is running any more, and stores nothing', async () => {
        const running = gate();
        const looking = Promise.withResolvers<void>();
        const lookup = Promise.withResolvers<void>();
        const { app, turn, messages } = setup({ piAgent: running.agent, submissions: true, beforeRead: async () => { looking.resolve(); await lookup.promise; } });
        const first = turn({ text: 'First request' });
        await running.entered;
        const late = steer(app, { text: 'Add oat milk', submissionId: id });
        await looking.promise;
        running.finish();
        await first;
        lookup.resolve();
        const refused = await late;
        expect([refused.statusCode, refused.json().code]).toEqual([409, 'no_active_turn']);
        expect(sent(messages)).toEqual(['First request']);
      });

      it('notes the stop in view once per stored message, so a retry of a lost Send or Steer can never pin a later stop for it', async () => {
        const running = gate();
        const { app, turn } = setup({ piAgent: running.agent, submissions: true });
        const noted = vi.spyOn(app.workContext, 'noteRequest');
        const first = turn({ text: 'First request', submissionId: id });
        await running.entered;
        expect((await steer(app, { text: 'Add oat milk', submissionId: another })).statusCode).toBe(202);
        expect(noted.mock.calls.map(([, messageId]) => messageId)).toEqual(['1', '2']);
        // The responses were lost and Dan retries after another stop landed: both are identified from their receipts and stored nothing.
        expect((await steer(app, { text: 'Add oat milk', submissionId: another })).json().code).toBe('submission_received');
        running.finish();
        await first;
        expect((await turn({ text: 'First request', submissionId: id })).status).toBe(409);
        expect(noted).toHaveBeenCalledTimes(2);
      });

      // The server's own view of Dan's stops is taken the moment a request arrives, before it waits for an earlier write or its own save.
      describe('the stop in view when the request was accepted', () => {
        const owner = config.auth.ownerObjectId;
        const stopOn = (app: ReturnType<typeof setup>['app'], motionId: string) => app.workContext.recordScrollStop(owner, {
          motion: { workspaceSessionId: 'ws-1', tabId: 'web-1', motionId }, stopId: `stop-${motionId}`,
        });
        const meant = (app: ReturnType<typeof setup>['app'], messageId: string, mayStopItself = false) => {
          const requested = app.workContext.stopForRequest(owner, messageId, { mayStopItself });
          return requested.kind === 'stop' ? requested.entry.stopId : requested.kind;
        };
        const dan = (messages: ConversationMessage[]) => messages.filter(message => message.role === 'dan');
        // Holds the save of one text until released, so another tab can stop while that message is being stored.
        const held = (text: string) => {
          const saving = Promise.withResolvers<void>();
          const released = Promise.withResolvers<void>();
          return {
            saving: saving.promise, release: () => released.resolve(),
            beforeSave: async (saved: string) => { if (saved === text) { saving.resolve(); await released.promise; } },
          };
        };

        it.each([true, false])('keeps it for a Send whose write is held while another tab stops (a stop was in view: %s)', async (inView) => {
          const hold = held('Take that passage');
          const { app, messages } = setup({ piAgent: answers, submissions: true, beforeSave: hold.beforeSave });
          if (inView) stopOn(app, 'm1');
          const sending = post(app, { text: 'Take that passage', submissionId: id });
          await hold.saving;
          stopOn(app, 'm2');
          hold.release();
          expect((await sending).statusCode).toBe(200);
          const [asked] = dan(messages);
          // The stop that was there, or that there was none, never the one that landed while the message was being saved.
          expect(meant(app, asked!.id)).toBe(inView ? 'stop-m1' : 'none');
          expect(meant(app, asked!.id, true)).toBe(inView ? 'moved' : 'none');
          // A Send accepted after that stop is a new request and sees it.
          expect((await post(app, { text: 'And again', submissionId: another })).statusCode).toBe(200);
          expect(meant(app, dan(messages).at(-1)!.id)).toBe('stop-m2');
        });

        it.each([true, false])('keeps it for an addressed Steer and the Steer queued behind it (a stop was in view: %s)', async (inView) => {
          const running = gate();
          const hold = held('Add oat milk');
          const { app, turn, messages } = setup({ piAgent: running.agent, submissions: true, beforeSave: hold.beforeSave });
          // A request is accepted when this runs; the held write cannot tell the second Steer has arrived, so the spy does.
          const accepted = vi.spyOn(app.workContext, 'acceptRequest');
          if (inView) stopOn(app, 'm1');
          const first = turn({ text: 'First request' });
          await running.entered;
          const steering = steer(app, { text: 'Add oat milk', submissionId: id });
          await hold.saving;
          const queued = steer(app, { text: 'Add soy milk', submissionId: another });
          await vi.waitFor(() => expect(accepted).toHaveBeenCalledTimes(3));
          stopOn(app, 'm2');
          hold.release();
          expect((await Promise.all([steering, queued])).map(result => result.statusCode)).toEqual([202, 202]);
          const [root, oat, soy] = dan(messages);
          expect([root, oat, soy].map(message => meant(app, message!.id))).toEqual(Array(3).fill(inView ? 'stop-m1' : 'none'));
          expect(meant(app, soy!.id, true)).toBe(inView ? 'moved' : 'none');
          // A Steer accepted after that stop is its own request and sees it.
          expect((await steer(app, { text: 'Add almonds', submissionId: '00000000-0000-4000-8000-000000000003' })).statusCode).toBe(202);
          expect(meant(app, dan(messages).at(-1)!.id)).toBe('stop-m2');
          running.finish();
          await first;
        });

        it('anchors nothing for a failed save or a duplicate of the press being stored, and a retry of the stored press keeps its stop', async () => {
          const hold = held('Take that passage');
          const { app, messages } = setup({
            piAgent: answers, submissions: true,
            beforeSave: async text => { if (text === 'Broken') throw new Error('storage unavailable'); await hold.beforeSave(text); },
          });
          const noted = vi.spyOn(app.workContext, 'noteRequest');
          stopOn(app, 'm1');
          // A failed save stores no message, so there is nothing for a stop to be bound to.
          expect((await post(app, { text: 'Broken', submissionId: another })).statusCode).not.toBe(200);
          expect([noted.mock.calls.length, messages.length]).toEqual([0, 0]);

          const sending = post(app, { text: 'Take that passage', submissionId: id });
          await hold.saving;
          stopOn(app, 'm2');
          const duplicate = await post(app, { text: 'Take that passage', submissionId: id });
          expect([duplicate.statusCode, duplicate.json().code]).toEqual([409, 'chat_turn_active']);
          expect(noted).not.toHaveBeenCalled();
          hold.release();
          expect((await sending).statusCode).toBe(200);
          const [asked] = dan(messages);
          expect(noted.mock.calls.map(([, messageId]) => messageId)).toEqual([asked!.id]);
          // The response was lost and the press is retried after yet another stop: identified from its receipt, nothing pinned again.
          stopOn(app, 'm3');
          expect((await post(app, { text: 'Take that passage', submissionId: id })).json().code).toBe('submission_received');
          expect(noted).toHaveBeenCalledTimes(1);
          expect(meant(app, asked!.id)).toBe('stop-m1');
        });
      });

      it('answers a retry of a Send whose response was lost, on either route and even though its draft was consumed', async () => {
        const { app, turn, messages, saveDraft } = setup({ piAgent: answers, drafts: true, submissions: true });
        const revision = saveDraft('Book the table');
        const original = await turn({ text: 'Book the table', draftRevision: revision, submissionId: id });
        expect(original.events[0]).toEqual({ name: 'user', data: expect.objectContaining({ id: '1', submissionId: id }) });
        // The response was lost. The draft alone says "sent"; the ID says which message that was.
        const identified = received({ kind: 'turn', messageId: '1', sourceTurnId: '1', turnId: '1' });
        const retry = await post(app, { text: 'Book the table', draftRevision: revision, submissionId: id });
        expect([retry.statusCode, retry.json()]).toEqual([409, identified]);
        // A Steer that was refused and then retried as the Send it came from, or the reverse, carries the same ID.
        expect((await steer(app, { text: 'Book the table', submissionId: id }, '1')).json()).toEqual(identified);
        // Another press of that draft revision has its own ID and stays refused by the draft.
        const other = await post(app, { text: 'Book the table', draftRevision: revision, submissionId: another });
        expect(other.json()).toMatchObject({ code: 'draft_already_sent', messageId: '1' });
        expect(sent(messages)).toEqual(['Book the table']);
      });

      it('stores one message when the same press arrives twice at once', async () => {
        const running = gate();
        const writing = Promise.withResolvers<void>();
        const { app, turn, messages } = setup({
          piAgent: running.agent, submissions: true,
          beforeSave: async text => { if (text === 'Add oat milk') await writing.promise; },
        });
        const first = turn({ text: 'First request' });
        await running.entered;
        const race = Promise.all([
          steer(app, { text: 'Add oat milk', submissionId: id }), steer(app, { text: 'Add oat milk', submissionId: id }),
        ]);
        await new Promise<void>(resolve => setImmediate(resolve));
        writing.resolve();
        const results = await race;
        expect(results.map(result => result.statusCode).sort()).toEqual([202, 409]);
        expect(results.find(result => result.statusCode === 409)!.json())
          .toEqual(received({ kind: 'steer', messageId: '2', sourceTurnId: '1', turnId: '1' }));
        running.finish();
        await first;
        expect(sent(messages)).toEqual(['First request', 'Add oat milk']);
      });

      it('refuses a second Send of the same press while the first is still being stored, then identifies it', async () => {
        const storing = Promise.withResolvers<void>();
        const writing = Promise.withResolvers<void>();
        const { app, messages } = setup({
          piAgent: answers, submissions: true,
          beforeSave: async text => { if (text === 'Order') { storing.resolve(); await writing.promise; } },
        });
        const firstSend = post(app, { text: 'Order', submissionId: id });
        await storing.promise;
        const duplicate = await post(app, { text: 'Order', submissionId: id });
        expect([duplicate.statusCode, duplicate.json().code]).toEqual([409, 'chat_turn_active']);
        writing.resolve();
        expect((await firstSend).statusCode).toBe(200);
        const retry = await post(app, { text: 'Order', submissionId: id });
        expect(retry.json()).toEqual(received({ kind: 'turn', messageId: '1', sourceTurnId: '1', turnId: '1' }));
        expect(sent(messages)).toEqual(['Order']);
      });

      it('keeps an intentional repeat and never decides by words: only the ID or the shared draft revision can refuse', async () => {
        const running = gate();
        const { app, turn, messages, saveDraft } = setup({ piAgent: running.agent, drafts: true, submissions: true });
        const first = turn({ text: 'First request' });
        await running.entered;
        expect((await steer(app, { text: 'Add oat milk', submissionId: id })).statusCode).toBe(202);
        // A deliberate repeat is a new press with a new ID.
        expect((await steer(app, { text: 'Add oat milk', submissionId: another })).statusCode).toBe(202);
        // Another device with the same words and no shared revision looks exactly like a deliberate repeat, so it is one.
        expect((await steer(app, { text: 'Add oat milk' })).statusCode).toBe(202);
        const revision = saveDraft('Shared words');
        expect((await steer(app, { text: 'Shared words', draftRevision: revision, submissionId: '00000000-0000-4000-8000-000000000001' })).statusCode).toBe(202);
        const second = await steer(app, { text: 'Shared words', draftRevision: revision, submissionId: '00000000-0000-4000-8000-000000000002' });
        expect([second.statusCode, second.json().code, second.json().messageId]).toEqual([409, 'draft_already_sent', '5']);
        running.finish();
        await first;
        expect(sent(messages)).toEqual(['First request', 'Add oat milk', 'Add oat milk', 'Add oat milk', 'Shared words']);
      });

      it('refuses an ID used again with different words, without storing anything or repeating either text', async () => {
        const running = gate();
        const { app, turn, messages } = setup({ piAgent: running.agent, submissions: true });
        const first = turn({ text: 'First request' });
        await running.entered;
        expect((await steer(app, { text: 'Add oat milk', submissionId: id })).statusCode).toBe(202);
        const conflict = {
          error: 'This submission ID was already used for different words. Nothing new was sent.', code: 'submission_conflict', submissionId: id,
        };
        const changed = await steer(app, { text: 'Add soy milk', submissionId: id });
        expect([changed.statusCode, changed.json()]).toEqual([409, conflict]);
        running.finish();
        await first;
        const asTurn = await post(app, { text: 'Add soy milk', submissionId: id });
        expect([asTurn.statusCode, asTurn.json()]).toEqual([409, conflict]);
        expect(sent(messages)).toEqual(['First request', 'Add oat milk']);
      });

      it('never replays a typed Voice press to Chat: the same ID is a conflict on both routes, with nothing stored', async () => {
        const running = gate();
        const { app, turn, messages, receipts } = setup({ piAgent: running.agent, submissions: true });
        const first = turn({ text: 'First request' });
        await running.entered;
        // What the Realtime relay or the Live broker saved for the same ID and words, in this conversation.
        receipts.set(`${config.auth.ownerObjectId}:${id.toLowerCase()}`, {
          kind: 'voice', payloadHash: submissionPayloadHash('Add oat milk'), sessionId: '7', messageId: '9', turnId: '9',
        });
        const conflict = {
          error: 'This submission ID was already used for different words. Nothing new was sent.', code: 'submission_conflict', submissionId: id,
        };
        const asSteer = await steer(app, { text: 'Add oat milk', submissionId: id });
        expect([asSteer.statusCode, asSteer.json()]).toEqual([409, conflict]);
        running.finish();
        await first;
        const asTurn = await post(app, { text: 'Add oat milk', submissionId: id });
        expect([asTurn.statusCode, asTurn.json()]).toEqual([409, conflict]);
        expect(sent(messages)).toEqual(['First request']);
      });

      it('burns no ID on a stale target or a stopping turn, so the same press can be retried explicitly', async () => {
        const running = gate();
        const { app, turn, messages, receipts } = setup({ piAgent: running.agent, submissions: true });
        const first = turn({ text: 'First request' });
        await running.entered;
        const stale = await steer(app, { text: 'Add oat milk', submissionId: id }, '99');
        expect([stale.statusCode, stale.json().code, stale.json().turnId]).toEqual([409, 'turn_mismatch', '1']);
        expect((await cancel(app, '1')).json()).toEqual({ cancelled: true });
        const stopping = await steer(app, { text: 'Add oat milk', submissionId: id }, '1');
        expect([stopping.statusCode, stopping.json().code]).toEqual([409, 'turn_stopping']);
        expect([receipts.size, sent(messages)]).toEqual([0, ['First request']]);
        running.finish();
        await first;
        // After the target finished the same press is explicitly retried as its own turn, and a different press learns the turn is over.
        expect((await steer(app, { text: 'Add oat milk', submissionId: another })).json().code).toBe('no_active_turn');
        expect((await post(app, { text: 'Add oat milk', submissionId: id })).statusCode).toBe(200);
        expect(sent(messages)).toEqual(['First request', 'Add oat milk']);
        expect((await post(app, { text: 'Add oat milk', submissionId: id })).json()).toMatchObject({ code: 'submission_received', kind: 'turn' });
      });

      it('ignores the ID on a store without receipts, and rejects a malformed one on both routes', async () => {
        const running = gate();
        const { app, turn, messages } = setup({ piAgent: running.agent });
        const first = turn({ text: 'First request', submissionId: id });
        await running.entered;
        const accepted = await steer(app, { text: 'Add oat milk', submissionId: id });
        // No echo, so a client can tell this backend did not keep the ID and must not rely on it.
        expect([accepted.statusCode, accepted.json()]).toEqual([202, expect.not.objectContaining({ submissionId: id })]);
        for (const submissionId of ['not-a-uuid', 'urn:uuid:0f8fad5b-d9cb-469f-a165-70867728950e', 7]) {
          expect((await steer(app, { text: 'Add oat milk', submissionId })).statusCode).toBe(400);
          expect((await post(app, { text: 'Add oat milk', submissionId })).statusCode).toBe(400);
        }
        running.finish();
        expect((await first).events[0]!.data).not.toHaveProperty('submissionId');
        expect(sent(messages)).toEqual(['First request', 'Add oat milk']);
      });

      // The owner's two devices and a foreign caller, told apart the way the real middleware does: an owner session and a principal.
      const identify = (app: ReturnType<typeof setup>['app']) => app.addHook('preHandler', async (request) => {
        const device = request.headers['x-test-session'];
        if (typeof device === 'string') request.ownerSession = { id: device, prefix: device.slice(0, 8) };
        const principal = request.headers['x-test-principal'];
        if (typeof principal === 'string' && request.principal) request.principal = { ...request.principal, objectId: principal };
      });
      const read = async (app: ReturnType<typeof setup>['app'], url: string, extra: Record<string, string> = {}) =>
        (await app.inject({ method: 'GET', url, headers: { ...headers, ...extra } })).json();
      const device = (name: string) => ({ 'x-test-session': name });
      const stranger = { 'x-test-principal': '11111111-2222-4333-8444-555555555555' };

      it('names the press that opened a running turn to its owner, so another device\'s open turn does not look like a lost Send', async () => {
        const turns = sequence(2);
        const { app } = setup({ piAgent: turns.agent, submissions: true });
        identify(app);
        const post = (payload: Record<string, unknown>, extra: Record<string, string>) => app.inject({
          method: 'POST', url: '/conversation/sessions/7/turns', payload, headers: { ...headers, ...extra } });
        const windows = post({ text: 'Windows question', submissionId: id }, device('windows-session'));
        await turns.reached(0);
        const active = (extra: Record<string, string>) => read(app, '/conversation/turns/active', extra).then(body => body.turns);
        // Both devices see the owner's ID in lowercase. Their own ID is the only thing that can match, and `own` cannot say which Send it is.
        expect(await active(device('windows-session'))).toEqual([expect.objectContaining({ messageId: '1', own: true, submissionId: id.toLowerCase() })]);
        expect(await active(device('iphone-session'))).toEqual([expect.objectContaining({ messageId: '1', own: false, submissionId: id.toLowerCase() })]);
        // Nobody but the owner learns an ID.
        expect((await active({ ...device('iphone-session'), ...stranger }))[0]).not.toHaveProperty('submissionId');
        turns.release(0);
        await windows;
        // The phone's open turn carries no ID of Windows' and the phone's own is not on the list: a turn without an ID proves nothing.
        const phone = post({ text: 'Phone question' }, device('iphone-session'));
        await turns.reached(1);
        const [open] = await active(device('iphone-session'));
        expect(open).toMatchObject({ messageId: expect.any(String), own: true });
        expect(open).not.toHaveProperty('submissionId');
        turns.release(1);
        await phone;
      });

      it('proves a stored Send and Steer to the owner through history by ID, stored message and targeted turn, and to nobody else', async () => {
        const running = gate();
        const { app, turn } = setup({ piAgent: running.agent, submissions: true });
        identify(app);
        const first = turn({ text: 'First request', submissionId: id });
        await running.entered;
        expect((await steer(app, { text: 'Add oat milk', submissionId: another })).statusCode).toBe(202);
        expect((await steer(app, { text: 'No ID from an old client' })).statusCode).toBe(202);
        running.finish();
        await first;
        const proof = (body: { messages: Array<Record<string, unknown>> }) => body.messages.filter(message => message.role === 'dan')
          .map(({ id: messageId, sessionId, role, text, submissionId, submissionKind, sourceTurnId }) =>
            ({ messageId, sessionId, role, text, submissionId, submissionKind, sourceTurnId }));
        expect(proof(await read(app, '/conversation/history', device('windows-session')))).toEqual([
          { messageId: '1', sessionId: '7', role: 'dan', text: 'First request', submissionId: id.toLowerCase(), submissionKind: 'turn', sourceTurnId: '1' },
          { messageId: '2', sessionId: '7', role: 'dan', text: 'Add oat milk', submissionId: another.toLowerCase(), submissionKind: 'steer', sourceTurnId: '1' },
          { messageId: '3', sessionId: '7', role: 'dan', text: 'No ID from an old client' },
        ]);
        // Another principal reads the same history and sees no receipt at all.
        expect(proof(await read(app, '/conversation/history', stranger)).every(message => message.submissionId === undefined)).toBe(true);
      });

      it('shows an undispatched typed Voice press to its owner only, and leaves a press or a Chat message without the marker unknown', async () => {
        const { app, messages, receipts } = setup({ submissions: true });
        identify(app);
        const owner = config.auth.ownerObjectId.toLowerCase();
        const at = new Date(0);
        // Messages 1 and 2 are typed presses (one marked), 3 is a Chat message that a bad write marked, 4 is an older server's press.
        for (const [index, [kind, undispatched]] of ([['voice', true], ['voice', false], ['turn', true], ['voice', undefined]] as const).entries()) {
          const messageId = String(index + 1);
          messages.push({ id: messageId, sessionId: '7', role: 'dan', text: `Press ${messageId}`, model: null, at });
          receipts.set(`${owner}:00000000-0000-4000-8000-00000000000${messageId}`, {
            kind, payloadHash: 'h', sessionId: '7', messageId, turnId: messageId, ...(undispatched === undefined ? {} : { undispatched }),
          });
        }
        const dispatch = (body: { messages: Array<Record<string, unknown>> }) => body.messages.map(message => message.submissionDispatch);
        expect(dispatch(await read(app, '/conversation/history', device('windows-session'))))
          .toEqual(['undispatched', undefined, undefined, undefined]);
        expect(dispatch(await read(app, '/conversation/history', stranger))).toEqual([undefined, undefined, undefined, undefined]);
      });

      describe('reading one press by its ID', () => {
        const owner = config.auth.ownerObjectId.toLowerCase();
        const other = '22222222-2222-4222-8222-222222222222';
        const lookup = (app: ReturnType<typeof setup>['app'], submissionId: string, query = '', extra: Record<string, string> = {}) =>
          app.inject({ method: 'GET', url: `/conversation/submissions/${submissionId}${query}`, headers: { ...headers, ...extra } });
        const at = new Date(0);
        // A stored press for `owner` in the receipt's conversation, with a Jarvis reply that carries the link to its turn when `link` is set.
        const seed = (harness: ReturnType<typeof setup>, key: string, receipt: Partial<SubmissionReceipt> & { messageId: string },
          reply?: { id: string; link: boolean }) => {
          harness.messages.push({ id: receipt.messageId, sessionId: receipt.sessionId ?? '7', role: 'dan', text: 'Words', model: null, at });
          harness.receipts.set(key, { kind: 'turn', payloadHash: 'never-sent', sessionId: '7', turnId: receipt.messageId, ...receipt });
          if (reply) harness.messages.push({ id: reply.id, sessionId: receipt.sessionId ?? '7', role: 'jarvis', text: 'Answer', model: null, at,
            ...(reply.link ? { replyToTurnId: receipt.turnId ?? receipt.messageId } : {}) });
        };
        const unknown = (submissionId: string) => ({ error: expect.any(String), code: 'submission_unknown', submissionId });

        it('tells the owner what is stored for a Send and a Steer, then the answer, by ID alone, and the same after a restart', async () => {
          const running = gate();
          const harness = setup({ piAgent: running.agent, submissions: true });
          identify(harness.app);
          const first = harness.turn({ text: 'First request', submissionId: id });
          await running.entered;
          expect((await steer(harness.app, { text: 'Add oat milk', submissionId: another })).statusCode).toBe(202);
          // Stored, not yet answered: the press is known and nothing says more. The ID is echoed as the client sent it.
          const stored = { kind: 'turn', channel: 'chat', sessionId: '7', messageId: '1', sourceTurnId: '1' };
          const response = await lookup(harness.app, id);
          expect([response.statusCode, response.headers['cache-control'], response.json()]).toEqual([200, 'no-store', { submissionId: id, ...stored }]);
          expect((await lookup(harness.app, another)).json()).toEqual({ submissionId: another, ...stored, kind: 'steer', messageId: '2' });
          running.finish();
          await first;
          // The one reply of the turn answers its Steer too. Nothing here holds the words or the payload hash.
          const answered = { ...stored, answerMessageId: harness.messages.find(message => message.role === 'jarvis' && message.replyToTurnId === '1')!.id };
          expect((await lookup(harness.app, id)).json()).toEqual({ submissionId: id, ...answered });
          expect((await lookup(harness.app, another)).json()).toEqual({ submissionId: another, ...answered, kind: 'steer', messageId: '2' });
          // Another process on the same rows answers the same, as the lookup reads nothing but the store.
          const restarted = buildApp(config, undefined, {
            modules: [createConversationModule()], conversationStore: harness.app.conversationStore!,
            conversationAgent: { stream: async function* () { yield 'unused'; } },
            auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
          });
          apps.push(restarted);
          expect((await lookup(restarted, id)).json()).toEqual({ submissionId: id, ...answered });
        });

        it('keeps a typed Voice press in its own Voice conversation and tells a stored answer, an explicit non-dispatch and unknown apart', async () => {
          const harness = setup({ submissions: true });
          identify(harness.app);
          harness.channels.set('9', 'voice');
          const ids = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'] as const;
          const voice = { kind: 'voice', sessionId: '9' } as const;
          seed(harness, `${owner}:${ids[0]}`, { ...voice, messageId: '1' }, { id: '2', link: true });
          seed(harness, `${owner}:${ids[1]}`, { ...voice, messageId: '3', undispatched: true });
          seed(harness, `${owner}:${ids[2]}`, { ...voice, messageId: '4' });
          // A correction joined the first press, whose answer is not an answer to the correction's own words.
          seed(harness, `${owner}:${ids[3]}`, { ...voice, messageId: '5', turnId: '1' });
          const body = async (submissionId: string) => (await lookup(harness.app, submissionId)).json();
          const stored = { kind: 'voice', channel: 'voice', sessionId: '9' };
          expect(await body(ids[0])).toEqual({ submissionId: ids[0], ...stored, messageId: '1', sourceTurnId: '1', answerMessageId: '2' });
          expect(await body(ids[1])).toEqual({ submissionId: ids[1], ...stored, messageId: '3', sourceTurnId: '3', dispatch: 'undispatched' });
          // Absent is unknown, never sent, and nothing is claimed about a press that was never stored.
          expect(await body(ids[2])).toEqual({ submissionId: ids[2], ...stored, messageId: '4', sourceTurnId: '4' });
          expect(await body(ids[3])).toEqual({ submissionId: ids[3], ...stored, messageId: '5', sourceTurnId: '1' });
          const missing = await lookup(harness.app, '00000000-0000-4000-8000-0000000000ff');
          expect([missing.statusCode, missing.json()]).toEqual([404, unknown('00000000-0000-4000-8000-0000000000ff')]);
          // The conversation named by a Voice press is never a Chat destination: it is only ever read.
          expect((await lookup(harness.app, ids[0], '?channel=chat')).statusCode).toBe(409);
        });

        it('gives another principal, another owner\'s ID, a test conversation and an unknown ID one and the same answer', async () => {
          const harness = setup({ submissions: true });
          identify(harness.app);
          seed(harness, `${owner}:${id.toLowerCase()}`, { messageId: '1' }, { id: '2', link: true });
          seed(harness, `${other}:${another.toLowerCase()}`, { messageId: '3' });
          expect((await lookup(harness.app, id)).statusCode).toBe(200);
          const none = '00000000-0000-4000-8000-0000000000fe';
          const answers = await Promise.all([
            lookup(harness.app, none), lookup(harness.app, another), lookup(harness.app, id, '', stranger),
            lookup(harness.app, id, '?sessionId=7&channel=chat&kind=turn&sourceTurnId=1', stranger),
          ]);
          expect(answers.map(answer => answer.statusCode)).toEqual([404, 404, 404, 404]);
          expect(answers.map(answer => answer.json())).toEqual([unknown(none), unknown(another), unknown(id), unknown(id)]);
          expect(new Set(answers.map(answer => answer.json().error)).size).toBe(1);
          // The owner's own answer is unchanged by the stranger's asking, so switching account loses nothing.
          expect((await lookup(harness.app, id)).statusCode).toBe(200);

          const test = setup({ submissions: true, runtimeTest: 'current' });
          seed(test, `${owner}:${id.toLowerCase()}`, { messageId: '1' });
          expect((await lookup(test.app, id)).json()).toEqual(unknown(id));
        });

        it('finds a late receipt and its answer far beyond what history returns, and refuses a description that does not match', async () => {
          const harness = setup({ submissions: true });
          identify(harness.app);
          seed(harness, `${owner}:${id.toLowerCase()}`, { messageId: '1' }, { id: '2', link: true });
          for (let index = 3; index < 260; index += 1) {
            harness.messages.push({ id: String(index), sessionId: '7', role: index % 2 ? 'dan' : 'jarvis', text: 'Later', model: null, at });
          }
          const found = { submissionId: id, kind: 'turn', channel: 'chat', sessionId: '7', messageId: '1', sourceTurnId: '1', answerMessageId: '2' };
          expect((await lookup(harness.app, id)).json()).toEqual(found);
          // A caller that names what it knows gets the press only when every part of it matches.
          expect((await lookup(harness.app, id, '?sessionId=7&channel=chat&kind=turn&sourceTurnId=1')).json()).toEqual(found);
          for (const query of ['?sessionId=8', '?channel=voice', '?kind=steer', '?sourceTurnId=2']) {
            const refused = await lookup(harness.app, id, query);
            expect([refused.statusCode, refused.json()]).toEqual([409, { error: expect.any(String), code: 'submission_conflict', submissionId: id }]);
          }
          for (const bad of ['/not-a-uuid', `/${id}?sessionId=abc`, `/${id}?channel=sms`, `/${id}?sourceTurnId=0`]) {
            expect((await harness.app.inject({ method: 'GET', url: `/conversation/submissions${bad}`, headers })).statusCode).toBe(400);
          }
        });

        it('keeps a migrated old entry stored and unknown, and says so plainly when the store cannot look it up', async () => {
          const harness = setup({ submissions: true });
          identify(harness.app);
          // An older reply has no link to its turn and an older press no marker: both stay unknown, and nothing is guessed from the words.
          seed(harness, `${owner}:${id.toLowerCase()}`, { messageId: '1' }, { id: '2', link: false });
          expect((await lookup(harness.app, id)).json()).toEqual({
            submissionId: id, kind: 'turn', channel: 'chat', sessionId: '7', messageId: '1', sourceTurnId: '1',
          });
          const plain = setup();
          identify(plain.app);
          const unavailable = await lookup(plain.app, id);
          expect([unavailable.statusCode, unavailable.json()]).toEqual([503, expect.objectContaining({ code: 'submission_lookup_unavailable', submissionId: id })]);
          expect((await lookup(plain.app, id, '', stranger)).statusCode).toBe(404);
        });
      });

      it('keeps a retry on its own turn: a Steer while one root runs, a later root, and a deliberate repeat are each their own message', async () => {
        // Only the roots wait; the follow-up rounds a Steer causes answer at once.
        const holds = new Map(['Morning plan', 'Evening plan'].map(text => [text, { start: Promise.withResolvers<void>(), hold: Promise.withResolvers<void>() }]));
        const agent: ConversationAgent = { stream: async function* (input) {
          if (!input.steering) { holds.get(input.text)?.start.resolve(); await holds.get(input.text)?.hold.promise; }
          yield 'Answer.';
        } };
        const { app, messages } = setup({ piAgent: agent, submissions: true });
        const second = '00000000-0000-4000-8000-0000000000a2';
        const third = '00000000-0000-4000-8000-0000000000a3';
        const first = post(app, { text: 'Morning plan', submissionId: id });
        await holds.get('Morning plan')!.start.promise;
        // The Steer is stored against the root that was running, and a deliberate repeat of its words is a second message.
        expect((await steer(app, { text: 'Add oat milk', submissionId: another }, '1')).json()).toMatchObject({ id: '2', sourceTurnId: '1' });
        expect((await steer(app, { text: 'Add oat milk', submissionId: second }, '1')).json()).toMatchObject({ id: '3', sourceTurnId: '1' });
        holds.get('Morning plan')!.hold.resolve();
        await first;
        // A later root opens. The lost 202 of the first Steer is retried, even aimed at the new root: it is still the first root's message.
        const later = post(app, { text: 'Evening plan', submissionId: third });
        await holds.get('Evening plan')!.start.promise;
        const [open] = (await read(app, '/conversation/turns/active')).turns;
        expect(open).toMatchObject({ submissionId: third });
        for (const target of ['1', open.messageId]) {
          const retried = await steer(app, { text: 'Add oat milk', submissionId: another }, target);
          expect([retried.statusCode, retried.json()]).toEqual([409, received(
            { kind: 'steer', messageId: '2', sourceTurnId: '1', turnId: '1' }, another)]);
        }
        // Only a new press steers the later root, and it names that root.
        expect((await steer(app, { text: 'Add oat milk', submissionId: '00000000-0000-4000-8000-0000000000a4' }, open.messageId)).json())
          .toMatchObject({ sourceTurnId: open.messageId });
        holds.get('Evening plan')!.hold.resolve();
        await later;
        expect(sent(messages)).toEqual(['Morning plan', 'Add oat milk', 'Add oat milk', 'Evening plan', 'Add oat milk']);
      });
    });
  });

  it.each(['completes', 'fails'])('waits for an admitted follow-up write when the original activation %s', async outcome => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    const { app, turn, messages } = setup({
      async beforeSave(text) {
        if (text === 'Find out') { writing.resolve(); await save.promise; }
      },
      piAgent: { stream: async function* (input) {
        if (!input.steering) {
          entered.resolve();
          await finish.promise;
          if (outcome === 'fails') throw new PiGatewayError('pi_unavailable', 'unreachable', { detail: 'http_503' });
        } else {
          expect(input.messageId).toBe('2');
        }
        yield input.steering ? 'I followed up.' : 'First answer.';
      } },
    });
    const answer = turn({ text: 'Original request' });
    await entered.promise;
    const steer = (target: string) => app.inject({
      method: 'POST', url: '/conversation/sessions/7/steer',
      headers: { authorization: 'Bearer a.b.c', 'x-jarvis-turn-id': target }, payload: { text: 'Find out' },
    });
    expect((await steer('99')).statusCode).toBe(409);
    const followUp = steer('1').then(response => response.statusCode);
    await writing.promise;
    finish.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    // The turn is only waiting for the admitted write: no new steer is taken, and the refusal says so.
    const late = await steer('1');
    expect([late.statusCode, late.json().code, late.json().turnId]).toEqual([409, 'turn_finishing', '1']);
    save.resolve();
    expect(await followUp).toBe(202);
    const { events } = await answer;
    const firstReply = outcome === 'fails' ? failureCopy.unreachable.chat : 'First answer.';
    expect(events).toContainEqual({ name: outcome === 'fails' ? 'interrupted' : 'continued', data: expect.objectContaining({ text: firstReply }) });
    expect(events.at(-1)).toMatchObject({ name: 'done', data: { text: 'I followed up.' } });
    expect(messages.map(message => message.text)).toEqual(['Original request', 'Find out', firstReply, 'I followed up.']);
  });

  it('refuses the obsolete Current engine selection', async () => {
    const { turn, messages } = setup({ piAgent: { stream: async function* () { yield 'from PI'; } } });
    const result = await turn({ text: 'hi', engine: 'current' });
    expect(result.status).toBe(400);
    expect(messages).toEqual([]);
  });

  it('keeps an isolated runtime-test session on its selected runtime and rejects explicit PI', async () => {
    let piCalls = 0;
    const { turn } = setup({ piAgent: { stream: async function* () { piCalls += 1; yield 'from PI'; } }, runtimeTest: 'current' });
    const result = await turn({ text: 'hi' });
    expect(result.status).toBe(200);
    expect(result.events[1]!.data.text).toBe('from the current engine');
    expect((await turn({ text: 'hi', engine: 'pi' })).status).toBe(400);
    expect(piCalls).toBe(0);
  });

  it('accepts an older client that explicitly names PI and labels the saved reply', async () => {
    const seen: Array<{ messageId: string; sessionId?: string }> = [];
    const { turn, messages } = setup({
      piAgent: { stream: async function* (input) { seen.push({ messageId: input.messageId, ...(input.sessionId ? { sessionId: input.sessionId } : {}) }); yield 'from PI'; } },
    });
    const result = await turn({ text: 'hi', engine: 'pi' });
    expect(result.events.map((event) => event.name)).toEqual(['user', 'delta', 'done']);
    expect(result.events[1]!.data.text).toBe('from PI');
    expect(seen).toEqual([{ messageId: '1', sessionId: '7' }]);
    expect(messages.at(-1)).toMatchObject({ role: 'jarvis', text: 'from PI', model: 'pi' });
  });

  it('does not fall back when PI is the default and is not set up', async () => {
    const { turn, messages } = setup();
    const result = await turn({ text: 'hi' });
    expect(result.events.map((event) => event.name)).toEqual(['user', 'error']);
    expect(result.events[1]!.data).toMatchObject({ code: 'pi_not_configured', error: failureCopy.not_set_up.chat });
    expect(messages.filter((message) => message.role === 'jarvis')).toEqual([]);
  });

  it('passes a PI budget stop to the app as a coded, plain error', async () => {
    const { turn } = setup({
      // eslint-disable-next-line require-yield
      piAgent: { stream: async function* () { throw new PiGatewayError('pi_budget_exhausted', 'allowance_used', { detail: 'spent_250.00_of_250_dkk' }); } },
    });
    const result = await turn({ text: 'hi', engine: 'pi' });
    expect(result.events.at(-1)).toEqual({ name: 'error', data: { error: failureCopy.allowance_used.chat, code: 'pi_budget_exhausted' } });
  });

  it('rejects Current and every engine other than PI', async () => {
    const { turn } = setup();
    expect((await turn({ text: 'hi', engine: 'copilot' })).status).toBe(400);
    expect((await turn({ text: 'hi', engine: 'current' })).status).toBe(400);
  });

  it('ends an unexpected failure with one plain sentence and no technical text or code', async () => {
    const { turn, messages } = setup({
      // eslint-disable-next-line require-yield
      piAgent: { stream: async function* () { throw new Error('select * from secrets where token = abc'); } },
    });
    const result = await turn({ text: 'hi' });
    expect(result.events.map((event) => event.name)).toEqual(['user', 'error']);
    expect(result.events[1]!.data).toEqual({ error: recoveryCopy.generic.en });
    expect(messages.filter((message) => message.role === 'jarvis')).toEqual([]);
  });

  it('says plainly that it could not confirm the outcome when a tool started and the engine sent no answer or report', async () => {
    const { turn, messages } = setup({ piAgent: { stream: async function* (input) { input.onToolActivity?.({ state: 'started', id: 'run:1' }); yield '   '; } } });
    const result = await turn({ text: 'hi' });
    expect(result.events.at(-1)).toEqual({ name: 'error', data: { error: recoveryCopy.unsure.en } });
    expect(messages.filter((message) => message.role === 'jarvis')).toEqual([]);
  });

  it('says it in Danish when Dan wrote in Danish', async () => {
    const { turn } = setup({
      // eslint-disable-next-line require-yield
      piAgent: { stream: async function* () { throw new Error('select * from secrets where token = abc'); } },
    });
    const result = await turn({ text: 'Hvad har jeg på programmet i dag, og hvad skal jeg huske?' });
    expect(result.events.at(-1)).toEqual({ name: 'error', data: { error: recoveryCopy.generic.da } });
  });

  it('does not warn that part of the request may be done when no tool started', async () => {
    const { turn } = setup({ piAgent: { stream: async function* () { yield '   '; } } });
    const result = await turn({ text: 'hi' });
    expect(result.events.at(-1)).toEqual({ name: 'error', data: { error: failureCopy.no_reply_stream.chat } });
  });

  it.each([
    ['only reads ran', false, failureCopy.no_reply_stream.chat, recoveryCopy.generic.en],
    ['an action could have run', true, recoveryCopy.unsure.en, recoveryCopy.unsure.en],
  ] as const)('warns about a half-done request only when the engine says %s, for an empty reply and for an unexpected error', async (_name, possible, empty, raw) => {
    const emptyReply = setup({ piAgent: { stream: async function* (input) {
      input.onToolActivity?.({ state: 'started', id: 'run:1' });
      input.onEffects?.(possible);
      yield '   ';
    } } });
    expect((await emptyReply.turn({ text: 'hi' })).events.at(-1)).toEqual({ name: 'error', data: { error: empty } });
    const failing = setup({ piAgent: { stream: async function* (input) {
      input.onToolActivity?.({ state: 'started', id: 'run:1' });
      input.onEffects?.(possible);
      yield '';
      throw new Error('select * from secrets where token = abc');
    } } });
    const failed = await failing.turn({ text: 'hi' });
    expect(failed.events.at(-1)).toEqual({ name: 'error', data: { error: raw } });
    expect(JSON.stringify(failed.events)).not.toContain('secrets');
  });

  it('keeps the uncertain warning when the engine never reported what could have run', async () => {
    const { turn } = setup({ piAgent: { stream: async function* (input) {
      input.onToolActivity?.({ state: 'started', id: 'run:1' });
      yield '';
      throw new Error('boom');
    } } });
    expect((await turn({ text: 'hi' })).events.at(-1)).toEqual({ name: 'error', data: { error: recoveryCopy.unsure.en } });
  });

  it('sends the plain sentence of every kind of PI failure with its stable code and nothing technical', async () => {
    for (const [code, kind] of [
      ['pi_unavailable', 'unreachable'], ['pi_timeout', 'took_too_long_clean'], ['pi_failed', 'cut_off'], ['pi_unsupported', 'cannot_see_frame'],
    ] as const) {
      const { turn } = setup({
        // eslint-disable-next-line require-yield
        piAgent: { stream: async function* () { throw new PiGatewayError(code, kind, { detail: 'http_503' }); } },
      });
      const result = await turn({ text: 'hi' });
      expect(result.events.at(-1)).toEqual({ name: 'error', data: { error: failureCopy[kind].chat, code } });
    }
  });

  it('exposes the unconfigured agent as an error, not as a reply', async () => {
    await expect(createUnconfiguredPiAgent().stream({ messageId: '1', text: 'x' }, 'a', new AbortController().signal)[Symbol.asyncIterator]().next())
      .rejects.toMatchObject({ code: 'pi_not_configured' });
  });
});

// Windows and iPhone Chat upload the frame with `mode: "handle"` and send only its handle on the turn. PI never receives the image,
// so the route has to turn that handle into the real vision description before the gateway composes the turn.
describe('Chat hands a client-uploaded frame to PI as a real vision description', () => {
  const owner = config.auth.ownerObjectId;
  const stores: FrameStore[] = [];
  afterEach(() => { for (const frames of stores.splice(0)) frames.close(); });

  async function world(vision: { reserve?: 'reserved' | 'limit'; inspect?: (signal: AbortSignal) => Promise<void> } = {}) {
    const frames = new FrameStore();
    stores.push(frames);
    const images: Buffer[] = [];
    const model: ScreenVisionModel = {
      describe: async ({ image, signal }) => {
        images.push(image);
        await vision.inspect?.(signal);
        return { description: 'A red mug on a wooden desk.', inputTokens: 100, outputTokens: 12 };
      },
    };
    const usage: ScreenFrameUsageStore = {
      reserveImage: async () => vision.reserve ?? 'reserved', recordImageTokens: async () => {},
      reserveFrame: async () => 'reserved', recordTokens: async () => {},
    };
    const frameCaptioner = createVoiceFrameCaptioner({
      frameStore: frames, screenVision: new ScreenVisionService(model, usage),
      readVisionSettings: async () => ({ model: 'gpt-6-luna', limitUsd: 2 }),
    });
    const registry = createPiTurnRegistry();
    const store = createMemoryPiStore();
    await store.bindConversation(owner, 'jarvis-pi', 'existing-pi-conversation', AbortSignal.timeout(1_000));
    const piRequests: string[] = [];
    const gateway = createPiGateway({
      agentName: 'jarvis-pi', projectEndpoint: 'https://foundry.example/api/projects/jarvis',
      owner, store, registry, activations: fixtureActivations(registry), monthlyCapDkk: 250, timeZone: 'Europe/Copenhagen',
      getToken: async () => 'fixture', context: async () => '',
      fetcher: async (_url, init) => {
        piRequests.push((JSON.parse(String(init?.body)) as { input: Array<{ content: string }> }).input[0]!.content);
        return new Response(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'I can see a red mug.' })}\n\ndata: {"type":"response.completed","response":{}}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const chat = setup({ piAgent: gateway, frames, frameCaptioner });
    const upload = async (sessionId = '7') => frames.put({
      ownerObjectId: owner, sessionId, turnId: 'turn-camera-1',
      image: await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer(),
      capturedAt: Date.now(),
    });
    const ask = (visualContext: Record<string, unknown>) => chat.turn({ engine: 'pi', text: 'can you see?', visualContext });
    const handle = (frameId: string) => ({ source: 'camera', turnId: 'turn-camera-1', frameId, capturedAt: new Date().toISOString() });
    return { ...chat, images, piRequests, upload, ask, handle };
  }

  it('starts vision while owner context is pending and gives PI both results once', async () => {
    const started = Promise.withResolvers<void>();
    const { app, ask, handle, upload, piRequests } = await world({ inspect: async () => started.resolve() });
    const context = Promise.withResolvers<string>();
    const read = vi.fn(() => context.promise);
    app.proactiveConversationContext = { read, select: async () => false, subscribe: () => () => {} };
    const pending = ask(handle(await upload()));
    try {
      await started.promise;
      expect(read).toHaveBeenCalledWith(owner, undefined, '1'); // the message being answered is left out of question history
      expect(piRequests).toHaveLength(0);
    } finally { context.resolve('Earlier update'); }
    await pending;
    expect(piRequests).toHaveLength(1);
    expect(piRequests[0]).toContain('Earlier update');
    expect(piRequests[0]).toContain('A red mug');
  });

  it('discards a late caption after Stop while owner context is still pending', async () => {
    const context = Promise.withResolvers<string>();
    const started = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const { app, ask, handle, upload, images, piRequests } = await world({
      inspect: signal => { started.resolve(signal); return finish.promise; },
    });
    app.proactiveConversationContext = { read: () => context.promise, select: async () => false, subscribe: () => () => {} };
    const pending = ask(handle(await upload()));
    try {
      const signal = await started.promise;
      const stop = await app.inject({
        method: 'POST', url: '/conversation/sessions/7/turns/1/cancel', headers: { authorization: 'Bearer a.b.c' }, payload: {},
      });
      expect(stop.statusCode).toBe(200);
      expect(signal.aborted).toBe(true);
      finish.resolve();
      expect((await pending).events.at(-1)?.data).toMatchObject({ code: 'stopped' });
      expect(piRequests).toHaveLength(0);
      expect(images[0]!.every(byte => byte === 0)).toBe(true);
    } finally { finish.resolve(); context.resolve('Late update'); }
  });

  it('keeps a refused draft save ahead of any vision call', async () => {
    const { app, handle, upload, images, piRequests } = await world();
    app.proactiveConversationContext = { read: async () => 'Update', select: async () => false, subscribe: () => () => {} };
    vi.spyOn(app.uiNavigation, 'bindChatTurn').mockReturnValue(true);
    vi.spyOn(app.uiNavigation, 'shouldGateDraftSave').mockReturnValue(true);
    vi.spyOn(app.uiNavigation, 'preparePiDraftSave').mockReturnValue({
      status: 'no_staged_draft', reason: 'stale', message: 'Draft changed',
    });
    const result = await app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns',
      headers: { authorization: 'Bearer a.b.c', [uiNavigationHeaders.session]: 'session',
        [uiNavigationHeaders.device]: 'device', [uiNavigationHeaders.binding]: 'binding' },
      payload: { engine: 'pi', text: 'Save that', visualContext: handle(await upload()) },
    });
    expect(result.body).toContain('Draft changed');
    expect(images).toHaveLength(0);
    expect(piRequests).toHaveLength(0);
  });

  it('gives PI the vision description of the handle, consumes the frame once and never replays it', async () => {
    const { ask, handle, upload, images, piRequests } = await world();
    const frameId = await upload();
    const answer = await ask(handle(frameId));
    expect(answer.events.map(event => event.name)).toEqual(['user', 'delta', 'done']);
    expect(answer.events.at(-1)?.data).toMatchObject({ visualPath: 'caption', visualReason: 'image_accepted' });
    expect(piRequests).toHaveLength(1);
    expect(piRequests[0]).toContain('[Shared camera context, text only: "A red mug on a wooden desk."]');
    expect(images).toHaveLength(1);
    expect(images[0]!.every(byte => byte === 0)).toBe(true);
    const replay = await ask(handle(frameId));
    expect(replay.events.at(-1)).toEqual({ name: 'error', data: { error: failureCopy.cannot_see_frame.chat, code: 'pi_unsupported' } });
    expect(images).toHaveLength(1);
    expect(piRequests).toHaveLength(1);
  });

  it('still refuses with cannot_see_frame, and invents nothing, when the vision step fails', async () => {
    const { ask, handle, upload, images, piRequests, messages } = await world({ reserve: 'limit' });
    const answer = await ask(handle(await upload()));
    expect(answer.events.at(-1)).toEqual({ name: 'error', data: { error: failureCopy.cannot_see_frame.chat, code: 'pi_unsupported' } });
    expect(images).toHaveLength(0);
    expect(piRequests).toHaveLength(0);
    expect(messages.filter(message => message.role === 'jarvis')).toHaveLength(0);
  });

  it('does not caption a frame that belongs to another conversation, and leaves a client description untouched', async () => {
    const { ask, handle, upload, images, piRequests } = await world();
    const foreign = await ask(handle(await upload('8')));
    expect(foreign.events.at(-1)).toEqual({ name: 'error', data: { error: failureCopy.cannot_see_frame.chat, code: 'pi_unsupported' } });
    expect(images).toHaveLength(0);
    expect(piRequests).toHaveLength(0);
    const described = await ask({ ...handle(await upload()), description: 'A blue cup on a shelf.' });
    expect(described.events.map(event => event.name)).toEqual(['user', 'delta', 'done']);
    expect(piRequests[0]).toContain('[Shared camera context, text only: "A blue cup on a shelf."]');
    expect(images).toHaveLength(0);
  });
});
