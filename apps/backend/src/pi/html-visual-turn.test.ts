import { afterEach, describe, expect, it, vi } from 'vitest';
import { recoveryCopy } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { WorkspaceCommandBroker } from '../core/workspace-commands.js';
import type { ConversationStore } from '../core/conversation-store.js';
import { createHtmlViewModule } from '../core/html-view.js';
import { markTurnVisual } from '../core/native-results.js';
import { coreModule } from '../core/index.js';
import { createPiGateway } from './gateway.js';
import { createPiRoutes } from './routes.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry } from './turns.js';
import { WorkspaceHtmlArtifactNotFound } from '../database/workspace-html-artifact-store.js';
import type { PiActivationService } from './activation.js';

/**
 * A real create_html_view or update_html_view call, made through the PI door and the tool route, then the gateway's end of the
 * turn: no receipt is written by hand. Foundry is the only fake, and it answers with a tool call and no words.
 */
const config = { ...loadConfig({}), logLevel: 'silent' as const };
const owner = config.auth.ownerObjectId;
const secret = 'A'.repeat(43);
const artifactId = '3b6f0a52-8c1d-4e5a-9f0b-2a6d9e4b1c07';
const page = (text: string) => `<!doctype html><html><head><title>Report</title></head><body><p>${text}</p></body></html>`;
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Channel = 'chat' | 'voice';
type Step = { tool: string; arguments: Record<string, unknown>; callId?: string };

const frame = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
const sse = (...frames: string[]) => new Response(new ReadableStream({
  start(controller) { for (const text of frames) controller.enqueue(new TextEncoder().encode(text)); controller.close(); },
}), { headers: { 'content-type': 'text/event-stream' } });

function setup(channel: Channel, options: { applies?: boolean; device?: 'phone' | 'desktop' } = {}) {
  let version = 1;
  const artifact = () => ({ id: artifactId, kind: 'html', title: 'Report', html: page('first'), sources: [], createdAt: '2026-11-18T09:30:00.000Z', pinned: false, version });
  const artifacts = {
    readVersion: async (id: string) => { if (id !== artifactId) throw new WorkspaceHtmlArtifactNotFound(); return artifact(); },
    create: async () => artifact(),
    update: async (id: string) => { if (id !== artifactId) throw new WorkspaceHtmlArtifactNotFound(); version += 1; return artifact(); },
  };
  const broker = new WorkspaceCommandBroker();
  const tab = broker.connect(owner, (...[event, data]) => {
    if (event === 'workspace-command') {
      const { command } = data;
      const applied = options.applies !== false;
      queueMicrotask(() => { broker.acknowledge(owner, tab.sessionId, command.commandId, applied, applied ? undefined : 'No window is open.'); });
    }
    return true;
  });
  broker.updateSnapshot(owner, tab.sessionId, { windows: [], contextPanelOpen: false, device: { kind: options.device ?? 'phone' } });
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(config.auth.tenantId, secret);
  const saveVoiceWindow = vi.fn<NonNullable<ConversationStore['saveVoiceWindow']>>().mockResolvedValue(true);
  const conversationStore = {
    saveVoiceWindow, getMessageSessionId: async () => '7', getSession: async () => ({ channel }),
  } as unknown as ConversationStore;
  // The door answers a tool that declares its own effect, so a second action in one turn needs no production tool. A booking
  // attaches a visual to its own receipt through the same hook a calendar or Chat block uses, and counts its runs.
  const bookings = vi.fn();
  const noteModule = {
    id: 'note', registerRoutes: async () => {},
    tools: [{
      name: 'test_note_action', description: 'Test action.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execution: { defaultEffect: 'action' as const },
      execute: async () => ({ confirmation: 'Noted the thing.' }),
    }, {
      name: 'test_booking_with_visual', description: 'Test action that also attaches a visual.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execution: { defaultEffect: 'action' as const },
      execute: async () => { bookings(); markTurnVisual(); return { confirmation: 'Booked the meeting.' }; },
    }, {
      name: 'test_tasks_read', description: 'Test read with words.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execution: { defaultEffect: 'read' as const },
      readout: () => 'I found 2 tasks. Pay rent, due tomorrow.',
      execute: async () => ({ confirmation: 'Found 2 tasks.' }),
    }, {
      name: 'test_quiet_read', description: 'Test read that leaves no words.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execution: { defaultEffect: 'read' as const },
      execute: async () => ({ confirmation: 'Looked it up.' }),
    }, {
      name: 'test_screen_read', description: 'Test read that is shown on screen.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execution: { defaultEffect: 'read' as const },
      execute: async () => { markTurnVisual(); return { confirmation: 'Showed the schedule.' }; },
    }],
  };
  const app = buildApp(config, undefined, {
    modules: [coreModule, createHtmlViewModule(artifacts as never), noteModule as never,
      { id: 'pi', tools: [], registerRoutes: createPiRoutes({ gateway: { stream: async function* () {} } as never, registry, auth, monthlyCapDkk: 250 }) }],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    conversationStore,
    toolCallStore: { record: async () => {} },
    workspaceCommands: broker,
    workspaceHtmlArtifacts: artifacts as never,
    piAuth: auth,
  });
  apps.push(app);

  let id = 0;
  const door = async (name: string, args: Record<string, unknown>, callId?: string) => {
    id += 1;
    const response = await app.inject({
      method: 'POST', url: '/pi/mcp', remoteAddress: '10.0.0.9',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer jp.${secret}` },
      payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, ...(callId ? { _meta: { tool_call_id: callId } } : {}) } },
    });
    const body = response.body.includes('data:') ? response.body.split('\n').find((line) => line.startsWith('data:'))!.slice(5) : response.body;
    const json = JSON.parse(body) as Json;
    const text = json.result?.content?.[0]?.text as string | undefined;
    return text?.startsWith('{') ? JSON.parse(text) as Json : json;
  };

  const store = createMemoryPiStore(() => new Date('2026-11-15T16:00:00Z'));
  const activations: PiActivationService = {
    situation: { context: async () => ({ text: '', view: {} as never }) } as never,
    async begin(input) {
      const grant = registry.open({
        ownerObjectId: input.ownerObjectId, sessionId: input.sessionId, messageId: input.messageId, signal: input.signal,
        activation: {
          id: '00000000-0000-4000-8000-000000000001', type: input.type, source: input.source, slotKey: null,
          stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [],
        },
      });
      return {
        grant, context: '',
        situation: { state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64), staleSources: [], missingSources: [], disabledSources: [], freshSources: [], asOf: null, updatedAt: null, lastActivation: null },
      };
    },
    async failed() {},
  };

  /** One Foundry response that makes the steps as tool calls and writes no words. Replays repeat the call id with the same arguments. */
  let steps: Step[] = [];
  const answers: Json[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    if (url.includes('/conversations')) return Response.json({ id: 'conv_1' });
    const body = JSON.parse(init.body as string) as { input: Array<{ content: string }> };
    const turn = /\[Turn (jt-[A-Za-z0-9_-]{22})/u.exec(body.input[0]!.content)![1]!;
    for (const step of steps) {
      await door('find_tools', { turn, query: step.tool });
      answers.push(await door('call_tool', { turn, name: step.tool, arguments: step.arguments }, step.callId));
    }
    const item = { type: 'mcp_call', id: 'mcp_1', name: 'call_tool', server_label: 'jarvis' };
    return sse(frame({ type: 'response.output_text.delta', delta: 'Showing it.' }), frame({ type: 'response.output_item.added', item }),
      frame({ type: 'response.output_item.done', item: { ...item, status: 'completed' } }),
      frame({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5 } } }));
  }) as typeof fetch;
  const gateway = createPiGateway({
    projectEndpoint: 'https://acct.services.ai.azure.com/api/projects/proj', agentName: 'jarvis-pi', owner, monthlyCapDkk: 1, timeZone: 'Europe/Copenhagen',
    store, registry, activations, fetcher, getToken: async () => 'token', context: async () => 'CONTEXT BLOCK',
    recordUsage: async () => {}, now: () => new Date('2026-11-15T16:00:00Z'), streamRetryDelayMs: 0,
  });

  const turn = async (run: Step[]) => {
    steps = run;
    answers.length = 0;
    const visual = vi.fn();
    const chunks: unknown[] = [];
    const finished = await (async () => {
      try {
        for await (const chunk of gateway.stream({ channel, messageId: '42', sessionId: '7', text: 'show me', onVisualAnswer: visual }, 'Bearer x', new AbortController().signal)) chunks.push(chunk);
        return undefined;
      } catch (error) { return error as { detail?: string; kind?: string; receipt?: string; userMessage?: string }; }
    })();
    return { error: finished, visual, answers: [...answers], store };
  };
  return { turn, bookings };
}

const created: Step = { tool: 'create_html_view', arguments: { title: 'Report', html: page('first'), sources: [] } };
const updated: Step = { tool: 'update_html_view', arguments: { artifactId, html: page('second') } };
const noted: Step = { tool: 'test_note_action', arguments: {} };
const booked: Step = { tool: 'test_booking_with_visual', arguments: {} };
const tasksRead: Step = { tool: 'test_tasks_read', arguments: {} };
const quietRead: Step = { tool: 'test_quiet_read', arguments: {} };
const screenRead: Step = { tool: 'test_screen_read', arguments: {} };

describe.each<Channel>(['chat', 'voice'])('a delivered HTML visual in a %s turn', (channel) => {
  it.each([['create_html_view', created], ['update_html_view', updated]])('stands alone after %s with no words from the model', async (_name, step) => {
    const { turn } = setup(channel);
    const run = await turn([step]);
    expect(run.answers[0]).toMatchObject({ outcome: 'ok', result: { artifactId } });
    expect(run.error).toBeUndefined();
    expect(run.visual).toHaveBeenCalledTimes(1);
  });

  it('does not count a visual that no window could show', async () => {
    const { turn } = setup(channel, { applies: false });
    const run = await turn([created]);
    // Chat attaches the block to the reply itself; only a voice window depends on a workspace that applies it.
    if (channel === 'voice') {
      expect(run.answers[0]).toMatchObject({ outcome: 'error', result: { outcomeUnknown: true } });
      expect(run.visual).not.toHaveBeenCalled();
    } else {
      expect(run.error).toBeUndefined();
    }
  });

  it('still needs words when another action ran in the same turn', async () => {
    const { turn } = setup(channel);
    const run = await turn([created, noted]);
    expect(run.answers[1]).toMatchObject({ outcome: 'ok' });
    expect(run.error).toMatchObject({ detail: 'no_final_reply' });
    expect(run.visual).not.toHaveBeenCalled();
  });

  it('still needs words when a call beside the visual failed', async () => {
    const { turn } = setup(channel);
    const run = await turn([created, { tool: 'update_html_view', arguments: { artifactId: '00000000-0000-4000-8000-0000000000aa', html: page('x') } }]);
    expect(run.answers[1]).toMatchObject({ outcome: 'refused' });
    expect(run.error).toMatchObject({ detail: 'no_final_reply' });
  });

  it('stands alone when the same create is asked for twice, as a repeat and not a second answer', async () => {
    const { turn } = setup(channel);
    const run = await turn([created, created]);
    expect(run.answers[1]).toMatchObject({ result: { artifactId } });
    expect(run.error).toBeUndefined();
    expect(run.visual).toHaveBeenCalledTimes(1);
  });

  it.each([['create_html_view', created], ['update_html_view', updated]])('stands alone when the harness replays %s under one call id', async (_name, step) => {
    const { turn } = setup(channel);
    const run = await turn([{ ...step, callId: 'call-1' }, { ...step, callId: 'call-1' }]);
    expect(run.answers[0]).toMatchObject({ outcome: 'ok', result: { artifactId } });
    expect(run.answers[1]).toMatchObject({ duplicate: true });
    expect(run.error).toBeUndefined();
    expect(run.visual).toHaveBeenCalledTimes(1);
  });

  it('still needs words for an external action whose own receipt carries a visual', async () => {
    const { turn, bookings } = setup(channel);
    const run = await turn([booked]);
    expect(run.answers[0]).toMatchObject({ outcome: 'ok', visual: true });
    expect(bookings).toHaveBeenCalledTimes(1);
    expect(run.error).toMatchObject({ detail: 'no_final_reply' });
    expect(run.visual).not.toHaveBeenCalled();
  });

  it.each([['create_html_view', created], ['update_html_view', updated]])('still needs words when %s is mixed with an external action that carries a visual, in either order', async (_name, step) => {
    for (const run of [[step, booked], [booked, step]]) {
      const { turn } = setup(channel);
      const result = await turn(run);
      expect(result.error).toMatchObject({ detail: 'no_final_reply' });
      expect(result.visual).not.toHaveBeenCalled();
    }
  });

  it('still needs words when the external action with a visual is replayed under one call id', async () => {
    const { turn, bookings } = setup(channel);
    const run = await turn([{ ...booked, callId: 'call-2' }, { ...booked, callId: 'call-2' }]);
    expect(run.answers[1]).toMatchObject({ duplicate: true });
    expect(bookings).toHaveBeenCalledTimes(1);
    expect(run.error).toMatchObject({ detail: 'no_final_reply' });
  });

  it('still needs words when a replayed visual is followed by an external action', async () => {
    const { turn } = setup(channel);
    const run = await turn([{ ...created, callId: 'call-3' }, { ...created, callId: 'call-3' }, booked]);
    expect(run.answers[1]).toMatchObject({ duplicate: true });
    expect(run.error).toMatchObject({ detail: 'no_final_reply' });
  });

  it.each([['create_html_view', created], ['update_html_view', updated]])('tells a separate read beside %s instead of ending on the visual, in either order', async (_name, step) => {
    for (const run of [[step, tasksRead], [tasksRead, step]]) {
      const { turn } = setup(channel);
      const result = await turn(run);
      expect(result.error?.detail).toBe('no_final_reply');
      expect(result.error?.userMessage).toContain('I found 2 tasks. Pay rent, due tomorrow.');
      expect(result.visual).not.toHaveBeenCalled();
    }
  });

  it('says the reply was not written when a read beside a shown read left no words', async () => {
    const { turn } = setup(channel);
    const run = await turn([screenRead, quietRead]);
    expect(run.answers[0]).toMatchObject({ outcome: 'ok', visual: true });
    expect(run.error).toMatchObject({ kind: 'reply_not_written', receipt: recoveryCopy.replyNotWritten.en, userMessage: recoveryCopy.replyNotWritten.en });
    expect(run.visual).not.toHaveBeenCalled();
  });

  it('still ends on the visuals when every read showed its own', async () => {
    const { turn } = setup(channel);
    const run = await turn([created, screenRead]);
    expect(run.error).toBeUndefined();
    expect(run.visual).toHaveBeenCalledTimes(1);
  });
});
