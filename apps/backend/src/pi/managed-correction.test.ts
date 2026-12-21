import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { loadConfig } from '../config.js';
import { coreModule } from '../core/index.js';
import type { JarvisTool } from '../core/tool-registry.js';
import { createLogger } from '../logging.js';
import { createPiVoiceTurns } from '../voice/pi-voice.js';
import type { PiActivationService } from './activation.js';
import { createPiGateway } from './gateway.js';
import { formatTurn } from './prompt.js';
import type { RemoteMcpBridge } from './remote-mcp.js';
import { createPiRoutes } from './routes.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry } from './turns.js';

/*
 * The ordinary route of a Voice lookup, with only the provider simulated: the real MCP door (`/pi/mcp`), the real gateway, the real
 * turn registry and the real Voice consumer, and a fake fetch for Foundry. Nothing here reaches Foundry or any other host.
 *
 * The provider runs every Jarvis tool call inside ONE response ("requireApproval": "never"), so the door's reply is the only thing
 * handed back between the model and the tool. These tests prove the door has no place for Dan's correction, that a correction made
 * while a lookup is pending is therefore reported too late with his words kept, and that nothing is replayed, approved or cancelled
 * for it. They fail if a correction ever leaves through the door.
 */
const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const secret = 'A'.repeat(43);
const bearer = (value: string) => `${['Bear', 'er'].join('')} ${value}`;
const words = 'Make it Tuesday';
const live = { liveGrantId: 'live-grant-1', epoch: 2 };

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
};

const frame = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
const completed = frame({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } });
const sse = (...frames: string[]) => new Response(new ReadableStream({
  start(controller) { for (const text of frames) controller.enqueue(new TextEncoder().encode(text)); controller.close(); },
}), { headers: { 'content-type': 'text/event-stream' } });
const created = (id: string) => frame({ type: 'response.created', response: { id } });
const message = (text: string) => [
  frame({ type: 'response.output_item.added', item: { type: 'message', id: 'msg_1' } }),
  frame({ type: 'response.output_text.delta', delta: text }),
  frame({ type: 'response.output_item.done', item: { type: 'message', id: 'msg_1' } }),
];
const managed = (id: string, name: string) => [
  frame({ type: 'response.output_item.added', item: { type: 'mcp_call', id, server_label: 'jarvis', name, arguments: '' } }),
  frame({ type: 'response.output_item.done', item: { type: 'mcp_call', id, server_label: 'jarvis', name, arguments: '{}', output: '{}', status: 'completed' } }),
];
const clientCall = (name: string, callId: string) => {
  const item = (args: string, status: string) => ({ type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: args, status });
  return [
    frame({ type: 'response.output_item.added', item: item('', 'in_progress') }),
    frame({ type: 'response.function_call_arguments.done', item_id: `fc_${callId}`, arguments: '{}' }),
    frame({ type: 'response.output_item.done', item: item('{}', 'completed') }),
  ];
};
const unavailable = (name: string) =>
  `The ${name} tool is not available in this environment. Continue without it and use the Jarvis tools through find_tools and call_tool.`;

interface Call { url: string; body: { input: Array<Record<string, unknown>> } & Record<string, unknown> | undefined }
type Reply = (call: Call, signal: AbortSignal) => Response | Promise<Response>;
interface DoorResult { content: Array<{ type: string; text: string }>; isError?: boolean; [key: string]: unknown }

const reference = (content: unknown) => /^\[Turn (jt-[A-Za-z0-9_-]{22}) \|/u.exec(String(content))![1]!;
const turnOf = (call: Call) => reference((call.body!.input[0] as { content: string }).content);

/** A tool that runs until the test lets it finish, so a lookup can be pending while Dan speaks. One gate per `day`. */
function lookups() {
  const ran: string[] = [];
  const gates = new Map<string, { started: ReturnType<typeof gate>; release: ReturnType<typeof gate> }>();
  const gateOf = (day: string) => {
    if (!gates.has(day)) gates.set(day, { started: gate(), release: gate() });
    return gates.get(day)!;
  };
  const tool: JarvisTool = {
    name: 'slot_lookup',
    description: 'Look up a free slot in the calendar. Keyword: slot.',
    inputSchema: { type: 'object', properties: { day: { type: 'string' } }, required: ['day'], additionalProperties: false },
    execution: { defaultEffect: 'read' },
    execute: async input => {
      const { day } = input as { day: string };
      ran.push(day);
      gateOf(day).started.open();
      await gateOf(day).release.opened;
      return { free: `${day} 10:00` };
    },
  };
  return { tool, ran, started: (day: string) => gateOf(day).started.opened, finish: (day: string) => gateOf(day).release.open() };
}

function world(options: { tools?: JarvisTool[]; bridges?: RemoteMcpBridge[]; replies: Reply[] }) {
  const registry = createPiTurnRegistry();
  /** The stored message each grant was opened for, in the order the gateway opened them, and the message each tool call was audited under. */
  const begins: string[] = [];
  const records: Array<{ messageId: string; tool: string }> = [];
  const auth = createPiAuth(config.auth.tenantId, secret);
  // The real logger, so what the tests read is what would be exported.
  const written: string[] = [];
  const sink = new Writable({ write(chunk: Buffer, _encoding, done) { written.push(chunk.toString()); done(); } });
  const app = buildApp(config, createLogger(config, undefined, sink), {
    modules: [coreModule, { id: 'probe', tools: options.tools ?? [], registerRoutes: async () => {} },
      { id: 'pi', tools: [], registerRoutes: createPiRoutes({
        gateway: { stream: async function* () {}, status: async () => ({ enabled: true }) } as never,
        registry, auth, monthlyCapDkk: 250, bridges: options.bridges ?? [],
      }) }],
    auth: async () => { throw new Error('rejected'); },
    toolCallStore: { record: async row => { records.push({ messageId: row.messageId, tool: row.tool }); } },
    piAuth: auth,
  });
  apps.push(app);

  const handed: DoorResult[] = [];
  let id = 0;
  async function rpc(name: string, args: Record<string, unknown>): Promise<DoorResult> {
    const response = await app.inject({
      method: 'POST', url: '/pi/mcp', remoteAddress: '10.0.0.9',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
        authorization: bearer(`jp.${secret}`),
      },
      payload: { jsonrpc: '2.0', id: (id += 1), method: 'tools/call', params: { name, arguments: args } },
    });
    const body = response.body.includes('data:') ? response.body.split('\n').find(line => line.startsWith('data:'))!.slice(5) : response.body;
    const result = JSON.parse(body).result as DoorResult;
    handed.push(result);
    return result;
  }
  const outcomeOf = (result: DoorResult) => (JSON.parse(result.content[0]!.text) as { outcome: string }).outcome;
  /** What the provider does for a turn: find the tool, then call it. Both replies are exactly what the door hands the model. */
  const door = {
    find: (turn: string, query: string) => rpc('find_tools', { turn, query }),
    call: (turn: string, name: string, args: Record<string, unknown>) => rpc('call_tool', { turn, name, arguments: args }),
  };

  const activations: PiActivationService = {
    situation: { context: async () => ({ text: '', view: {} as never }) } as never,
    async begin(input) {
      begins.push(input.messageId);
      const grant = registry.open({
        ownerObjectId: input.ownerObjectId, sessionId: input.sessionId, messageId: input.messageId, signal: input.signal,
        activation: {
          id: '00000000-0000-4000-8000-000000000001', type: input.type, source: input.source, slotKey: null,
          stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [],
        },
      });
      return {
        grant, context: '',
        situation: {
          state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64), staleSources: [], missingSources: [],
          disabledSources: [], freshSources: [], asOf: null, updatedAt: null, lastActivation: null,
        },
      };
    },
    async failed() {},
  };
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const call: Call = { url, body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.includes('/conversations')) return Response.json({ id: 'conv_1' });
    if (url.includes('/cancel')) return Response.json({ status: 'cancelled', output: [] });
    return options.replies.shift()!(call, init.signal!);
  }) as typeof fetch;
  const gateway = createPiGateway({
    projectEndpoint: 'https://acct.services.ai.azure.com/api/projects/proj', agentName: 'jarvis-pi', owner: config.auth.ownerObjectId,
    monthlyCapDkk: 1, timeZone: 'Europe/Copenhagen', store: createMemoryPiStore(() => new Date('2026-11-15T16:00:00Z')),
    registry, activations, fetcher, getToken: async () => 'token', context: async () => 'CONTEXT BLOCK', recordUsage: async () => {},
    now: () => new Date('2026-11-15T16:00:00Z'), streamRetryDelayMs: 0,
  });
  const voiceLogs: unknown[] = [];
  const turns = createPiVoiceTurns({
    agent: gateway, signal: new AbortController().signal, speak: () => undefined, busy: () => undefined, log: entry => voiceLogs.push(entry),
  });
  const responses = () => calls.filter(call => call.url.includes('/responses') && !call.url.includes('/cancel'));

  /** Nothing the door handed the model is more than plain text, and nothing anywhere carried Dan's words. */
  const expectWordsNowhere = () => {
    for (const result of handed) {
      expect(Object.keys(result).filter(key => key !== 'isError')).toEqual(['content']);
      expect(result.content.every(part => part.type === 'text' && Object.keys(part).sort().join() === 'text,type')).toBe(true);
    }
    expect(JSON.stringify([handed, calls, written, voiceLogs])).not.toContain(words);
  };
  return { registry, turns, calls, responses, handed, door, outcomeOf, written, voiceLogs, expectWordsNowhere, begins, records };
}

const running = (messageId: string, delegationId: string, text: string) =>
  ({ text, messageId, sessionId: '7', delegationId, startedAt: 0, live });
const correct = { messageId: 'c1', rootMessageId: '42', sessionId: '7', text: words, live };
const tooLate = (reason: string, messageId = 'c1') => ({ status: 'too_late', reason, messageId, rootMessageId: '42', text: words });

describe('a correction while the provider runs Jarvis tools itself, through the real door', () => {
  it('is too late for a pending lookup, keeps Dan\'s words, and the door hands back only the tool result', async () => {
    const lookup = lookups();
    const { turns, registry, responses, calls, handed, door, outcomeOf, expectWordsNowhere } = world({
      tools: [lookup.tool],
      replies: [async call => {
        const turn = turnOf(call);
        await door.find(turn, 'slot_lookup');
        await door.call(turn, 'slot_lookup', { day: 'monday' });
        return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...message('Tuesday at ten is free.'), completed);
      }],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');

    const ticket = turns.correct(correct);
    expect(ticket).toMatchObject({ admission: 'admitted' });
    expect(ticket.state()).toBe('held');
    // Another Live call, or an advanced epoch, is not the call that started the turn: refused, and its words are kept.
    const stale = turns.correct({ ...correct, messageId: 'c2', live: { ...live, epoch: 3 } });
    expect(await stale.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch', text: words });
    // While the tool is still running there is nothing to carry it: the response is the provider's, and so is the model's next input.
    expect(responses()).toHaveLength(1);

    lookup.finish('monday');
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Tuesday at ten is free.' });
    expect(await ticket.outcome).toEqual(tooLate('turn_ended'));
    expect(ticket.state()).toBe('too_late');

    // Once, no extra provider call, no approval, no cancel and no replay of the tool.
    expect(responses()).toHaveLength(1);
    expect(calls.filter(call => call.url.includes('/cancel'))).toEqual([]);
    expect(JSON.stringify(calls)).not.toContain('mcp_approval');
    expect(lookup.ran).toEqual(['monday']);
    expect(handed.map(result => outcomeOf(result)).filter(outcome => outcome !== 'ok' && outcome !== undefined)).toEqual([]);
    expect(JSON.parse(handed.at(-1)!.content[0]!.text)).toMatchObject({ tool: 'slot_lookup', outcome: 'ok', result: { free: 'monday 10:00' } });
    expectWordsNowhere();
    expect(registry.size).toBe(0);
    // A resend after the turn is over still gets its receipt, and the words are still Dan's to keep.
    expect(turns.correct(correct)).toMatchObject({ admission: 'duplicate', outcome: ticket.outcome });
  });

  it('keeps it too late and unsent when several lookups finish in any order, one result already handed back', async () => {
    const lookup = lookups();
    const { turns, responses, door, handed, expectWordsNowhere, calls } = world({
      tools: [lookup.tool],
      replies: [async call => {
        const turn = turnOf(call);
        await door.find(turn, 'slot_lookup');
        await Promise.all([door.call(turn, 'slot_lookup', { day: 'monday' }), door.call(turn, 'slot_lookup', { day: 'tuesday' })]);
        return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...managed('mcp_2', 'call_tool'), ...message('Both are free.'), completed);
      }],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await Promise.all([lookup.started('monday'), lookup.started('tuesday')]);
    const first = turns.correct(correct);

    // The later lookup answers first. That result is a real tool result on the same active turn, and still it is no carrier.
    const before = handed.length;
    lookup.finish('tuesday');
    await vi.waitFor(() => expect(handed.length).toBe(before + 1));
    const second = turns.correct({ ...correct, messageId: 'c2', text: `${words}, not Monday` });
    expect([first.state(), second.state()]).toEqual(['held', 'held']);
    lookup.finish('monday');
    await a;

    expect(await first.outcome).toEqual(tooLate('turn_ended'));
    expect(await second.outcome).toEqual({ ...tooLate('turn_ended', 'c2'), text: `${words}, not Monday` });
    expect(lookup.ran).toEqual(['monday', 'tuesday']);
    expect(responses()).toHaveLength(1);
    expect(calls.filter(call => call.url.includes('/cancel'))).toEqual([]);
    expect(JSON.stringify(calls)).not.toContain('Monday');
    expectWordsNowhere();
  });

  it('is too late the same way for a remote GitHub or Azure tool, which the door answers through the same reply', async () => {
    const pending = gate();
    const started = gate();
    const remoteCalls: string[] = [];
    const github: RemoteMcpBridge = {
      prefix: 'gh_', label: 'GitHub', status: () => ({ state: 'ready' }), warm: vi.fn(),
      tools: async () => [{
        name: 'gh_list_issues', description: 'GitHub: list issues', inputSchema: { type: 'object' },
        execution: { defaultEffect: 'read' as const }, moduleId: 'github', execute: async () => { throw new Error('through the bridge'); },
      }],
      call: async name => { remoteCalls.push(name); started.open(); await pending.opened; return { outcome: 'ok', result: { issues: [] } }; },
    };
    const { turns, responses, door, handed, expectWordsNowhere } = world({
      bridges: [github],
      replies: [async call => {
        const turn = turnOf(call);
        await door.find(turn, 'github issues gh_list_issues');
        await door.call(turn, 'gh_list_issues', {});
        return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...message('No open issues.'), completed);
      }],
    });
    const a = turns.run(running('42', 'call-a', 'Any open issues?'));
    await started.opened;
    const ticket = turns.correct(correct);
    pending.open();
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'No open issues.' });
    expect(await ticket.outcome).toEqual(tooLate('turn_ended'));
    expect(remoteCalls).toEqual(['gh_list_issues']);
    expect(JSON.parse(handed.at(-1)!.content[0]!.text)).toMatchObject({ tool: 'gh_list_issues', outcome: 'ok' });
    expect(responses()).toHaveLength(1);
    expectWordsNowhere();
  });

  it('is too late for a turn with no tool at all, and for one that ends without a follow-up', async () => {
    const reply = gate();
    const { turns, responses, expectWordsNowhere } = world({
      replies: [async () => { await reply.opened; return sse(created('resp_1'), ...message('Nothing on.'), completed); }],
    });
    const a = turns.run(running('42', 'call-a', 'What is on'));
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    const ticket = turns.correct(correct);
    reply.open();
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Nothing on.' });
    expect(await ticket.outcome).toEqual(tooLate('turn_ended'));
    expect(responses()).toHaveLength(1);
    expectWordsNowhere();
  });

  it('is too late when Dan cancels the turn during the lookup, and the late tool result carries nothing and is refused', async () => {
    const lookup = lookups();
    const late = gate();
    let turnRef = '';
    const { turns, registry, responses, door, handed, outcomeOf, expectWordsNowhere } = world({
      tools: [lookup.tool],
      replies: [async call => {
        turnRef = turnOf(call);
        await door.find(turnRef, 'slot_lookup');
        void door.call(turnRef, 'slot_lookup', { day: 'monday' });
        await late.opened;
        return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...message('Too late.'), completed);
      }],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');
    const ticket = turns.correct(correct);
    turns.cancel('call-a');
    expect(await a).toMatchObject({ outcome: 'cancelled' });
    expect(await ticket.outcome).toEqual(tooLate('cancelled'));

    // The turn is revoked: a later lookup is refused, and nothing about the correction is in anything the door says.
    const refused = await door.call(turnRef, 'slot_lookup', { day: 'tuesday' });
    expect(outcomeOf(refused)).toBe('refused');
    lookup.finish('monday');
    late.open();
    await vi.waitFor(() => expect(registry.size).toBe(0));
    expect(lookup.ran).toEqual(['monday']);
    expect(handed.some(result => outcomeOf(result) === 'refused')).toBe(true);
    // Nothing of Dan's is carried, even by a retry: a correction after the cancel has no running turn to name.
    expect(await turns.correct({ ...correct, messageId: 'c2' }).outcome).toMatchObject({ status: 'refused', reason: 'no_running_turn', text: words });
    expect(responses()).toHaveLength(1);
    expectWordsNowhere();
  });

  it('is carried only by the follow-up the provider itself asks for, once, under the turn\'s own reference, while the door hands back no words', async () => {
    const lookup = lookups();
    const { turns, registry, responses, door, handed, outcomeOf } = world({
      tools: [lookup.tool],
      replies: [
        async call => {
          const turn = turnOf(call);
          await door.find(turn, 'slot_lookup');
          await door.call(turn, 'slot_lookup', { day: 'monday' });
          return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...clientCall('lookup', 'call_1'), completed);
        },
        () => sse(created('resp_2'), ...message('Tuesday it is.'), completed),
      ],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');
    const ticket = turns.correct(correct);
    lookup.finish('monday');

    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Tuesday it is.' });
    expect(await ticket.outcome).toEqual({ status: 'delivered', round: 2, messageId: 'c1', rootMessageId: '42', text: words });
    const [first, followUp] = responses();
    expect(responses()).toHaveLength(2);
    // Dan's words are their own user item in the provider's own follow-up request, formatted as his turn under the same reference.
    expect(followUp!.body!.input).toEqual([
      { type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') },
      { role: 'user', content: formatTurn({ turn: turnOf(first!), now: new Date('2026-11-15T16:00:00Z'), timeZone: 'Europe/Copenhagen', text: words }) },
    ]);
    // The door's own reply stayed the tool's reply, and the tool ran once.
    expect(lookup.ran).toEqual(['monday']);
    expect(JSON.stringify(handed)).not.toContain(words);
    expect(handed.every(result => result.content.every(part => part.type === 'text'))).toBe(true);
    expect(handed.map(result => outcomeOf(result)).filter(outcome => outcome !== undefined)).not.toContain('refused');
    expect(registry.size).toBe(0);
  });

  it('does not carry it when the turn\'s grant is no longer registered at the follow-up, and keeps the words unsent', async () => {
    const lookup = lookups();
    const { turns, registry, responses, door, expectWordsNowhere } = world({
      tools: [lookup.tool],
      replies: [
        async call => {
          const turn = turnOf(call);
          await door.find(turn, 'slot_lookup');
          await door.call(turn, 'slot_lookup', { day: 'monday' });
          registry.close(turn);
          return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...clientCall('lookup', 'call_1'), completed);
        },
        () => sse(created('resp_2'), ...message('Done.'), completed),
      ],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');
    const ticket = turns.correct(correct);
    lookup.finish('monday');

    await a;
    expect(await ticket.outcome).toEqual(tooLate('turn_ended'));
    expect(responses()[1]!.body!.input).toEqual([{ type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') }]);
    expectWordsNowhere();
  });
});

/** A tool that writes, so a turn's audit rows and repeat ledger show which press each call is credited to. */
function holds() {
  const ran: string[] = [];
  const tool: JarvisTool = {
    name: 'slot_hold',
    description: 'Hold a free slot in the calendar. Keyword: slot.',
    inputSchema: { type: 'object', properties: { day: { type: 'string' } }, required: ['day'], additionalProperties: false },
    execution: { defaultEffect: 'action' },
    execute: async input => { ran.push((input as { day: string }).day); return { held: (input as { day: string }).day }; },
  };
  return { tool, ran };
}

describe('a correction carried to a client-owned round, with the root press still the grant', () => {
  it('credits every call to the root message, keeps one repeat ledger across rounds, and gives each carried correction only its own receipt', async () => {
    const hold = holds();
    const reached = gate();
    const release = gate();
    let root = '';
    const { turns, registry, responses, begins, records, door, handed, written, voiceLogs } = world({
      tools: [hold.tool],
      replies: [
        async call => {
          root = turnOf(call);
          await door.find(root, 'slot_hold');
          await door.call(root, 'slot_hold', { day: 'monday' });
          reached.open();
          await release.opened;
          return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...clientCall('lookup', 'call_1'), completed);
        },
        // The second round: the model retries the earlier write and then makes the new one. Both ride the root's own turn reference.
        async () => {
          await door.call(root, 'slot_hold', { day: 'monday' });
          await door.call(root, 'slot_hold', { day: 'tuesday' });
          return sse(created('resp_2'), ...managed('mcp_2', 'call_tool'), ...managed('mcp_3', 'call_tool'), ...message('Held Tuesday.'), completed);
        },
      ],
    });
    const a = turns.run(running('42', 'call-a', 'Hold a slot'));
    await reached.opened;
    const first = turns.correct({ ...correct, messageId: 'c1', text: 'Not Monday' });
    const second = turns.correct({ ...correct, messageId: 'c2', text: 'Make it Tuesday' });
    // Only an explicit Send is a new press: a third message that is its own turn would wait for this one, not join it.
    release.open();

    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Held Tuesday.' });
    expect(await first.outcome).toEqual({ status: 'delivered', round: 2, messageId: 'c1', rootMessageId: '42', text: 'Not Monday' });
    expect(await second.outcome).toEqual({ status: 'delivered', round: 2, messageId: 'c2', rootMessageId: '42', text: 'Make it Tuesday' });

    // One grant for the root press, and no second turn: the corrections are two items of the one follow-up request.
    expect(begins).toEqual(['42']);
    expect(responses()).toHaveLength(2);
    const [, followUp] = responses();
    expect(followUp!.body!.input.slice(1).map(item => (item as { role: string }).role)).toEqual(['user', 'user']);
    // Every write is audited under the root's stored message; neither correction's id is anywhere in the audit.
    expect(records).toEqual(['monday', 'monday', 'tuesday'].map(() => ({ messageId: '42', tool: 'slot_hold' })));
    expect(hold.ran).toEqual(['monday', 'monday', 'tuesday']);
    // The ledger of the one grant spans both rounds, so the retried write is recognised as a repeat; only that call is.
    const repeats = written.join('').split('\n').filter(line => line.includes('pi.mcp_tool'))
      .map(line => JSON.parse(line) as { tool: string; sameArgsRepeat: boolean })
      .filter(line => line.tool === 'slot_hold').map(line => line.sameArgsRepeat);
    expect(repeats).toEqual([false, true, false]);
    // The correction's own words reach only the provider's follow-up request, never a tool result, the audit or a log.
    expect(JSON.stringify([handed, records, written, voiceLogs])).not.toMatch(/Not Monday|Make it Tuesday/u);
    expect(JSON.stringify(records)).not.toMatch(/c1|c2/u);
    expect(registry.size).toBe(0);
  });
});

describe('a second explicit Send while a lookup is pending, run as its own ordinary Voice turn', () => {
  const second = running('43', 'call-b', words);

  it('waits for the first turn, then runs once with its own message, its own grant and its own audit rows', async () => {
    const lookup = lookups();
    const { turns, registry, responses, begins, records, door, calls } = world({
      tools: [lookup.tool],
      replies: [
        async call => {
          const turn = turnOf(call);
          await door.find(turn, 'slot_lookup');
          await door.call(turn, 'slot_lookup', { day: 'monday' });
          return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...message('Monday is free.'), completed);
        },
        async call => {
          const turn = turnOf(call);
          await door.find(turn, 'slot_lookup');
          await door.call(turn, 'slot_lookup', { day: 'tuesday' });
          return sse(created('resp_2'), ...managed('mcp_2', 'call_tool'), ...message('Tuesday is free.'), completed);
        },
      ],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');
    const b = turns.run(second);
    await new Promise(resolve => setTimeout(resolve, 25));

    // Nothing of the second turn exists while the first runs: no grant, no provider request, no tool call. It cannot steer the first.
    expect(begins).toEqual(['42']);
    expect(registry.size).toBe(1);
    expect(responses()).toHaveLength(1);
    expect(lookup.ran).toEqual(['monday']);

    lookup.finish('monday');
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Monday is free.' });
    await lookup.started('tuesday');
    lookup.finish('tuesday');
    expect(await b).toMatchObject({ outcome: 'ok', reply: 'Tuesday is free.' });

    expect(begins).toEqual(['42', '43']);
    expect(lookup.ran).toEqual(['monday', 'tuesday']);
    // Each call is audited under the message it was made for, never the other's.
    expect(records).toEqual([{ messageId: '42', tool: 'slot_lookup' }, { messageId: '43', tool: 'slot_lookup' }]);
    const [first, next] = responses();
    expect(turnOf(next!)).not.toBe(turnOf(first!));
    expect(JSON.stringify(first!.body)).not.toContain(words);
    expect(JSON.stringify(next!.body)).toContain(words);
    expect(calls.filter(call => call.url.includes('/cancel'))).toEqual([]);
    expect(registry.size).toBe(0);
  });

  it('is not stopped by the first turn being cancelled, and starts only after it has ended', async () => {
    const lookup = lookups();
    const { turns, registry, responses, begins, records, door } = world({
      tools: [lookup.tool],
      replies: [
        async call => {
          const turn = turnOf(call);
          await door.find(turn, 'slot_lookup');
          void door.call(turn, 'slot_lookup', { day: 'monday' });
          await new Promise(() => {});
          return sse(created('resp_1'), completed);
        },
        async call => {
          const turn = turnOf(call);
          await door.find(turn, 'slot_lookup');
          await door.call(turn, 'slot_lookup', { day: 'tuesday' });
          return sse(created('resp_2'), ...managed('mcp_2', 'call_tool'), ...message('Tuesday is free.'), completed);
        },
      ],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');
    const b = turns.run(second);
    turns.cancel('call-a');
    expect(await a).toMatchObject({ outcome: 'cancelled' });
    await lookup.started('tuesday');
    lookup.finish('tuesday');
    expect(await b).toMatchObject({ outcome: 'ok', reply: 'Tuesday is free.' });
    lookup.finish('monday');
    expect(begins).toEqual(['42', '43']);
    expect(records.filter(row => row.messageId === '43')).toEqual([{ messageId: '43', tool: 'slot_lookup' }]);
    expect(responses()).toHaveLength(2);
    await vi.waitFor(() => expect(registry.size).toBe(0));
  });

  it('is cancelled while it waits: no grant, no provider request, and the first turn is untouched', async () => {
    const lookup = lookups();
    const { turns, registry, responses, begins, door } = world({
      tools: [lookup.tool],
      replies: [async call => {
        const turn = turnOf(call);
        await door.find(turn, 'slot_lookup');
        await door.call(turn, 'slot_lookup', { day: 'monday' });
        return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...message('Monday is free.'), completed);
      }],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');
    const b = turns.run(second);
    turns.cancel('call-b');
    expect(await b).toMatchObject({ outcome: 'cancelled' });
    lookup.finish('monday');
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Monday is free.' });
    expect(begins).toEqual(['42']);
    expect(responses()).toHaveLength(1);
    expect(registry.size).toBe(0);
  });
});

describe('one route for each stored press, on the same ordinary route', () => {
  it('refuses a correction under the id of a Send that waits, was cancelled while it waited, or already ran, and still holds a new one', async () => {
    const lookup = lookups();
    const { turns, registry, responses, calls, begins, records, door, expectWordsNowhere } = world({
      tools: [lookup.tool],
      replies: ['monday', 'tuesday'].map(day => async (call: Call) => {
        const turn = turnOf(call);
        await door.find(turn, 'slot_lookup');
        await door.call(turn, 'slot_lookup', { day });
        return sse(created(`resp_${day}`), ...managed(`mcp_${day}`, 'call_tool'), ...message(`${day} is free.`), completed);
      }),
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');
    // Both Sends were stored and pressed after the first: one waits on the conversation, the other is cancelled while it waits.
    const waiting = turns.run(running('43', 'call-b', 'Next one'));
    const cancelled = turns.run(running('44', 'call-d', 'Not that one'));
    turns.cancel('call-d');
    expect(await cancelled).toMatchObject({ outcome: 'cancelled' });

    for (const id of ['43', '44']) {
      const ticket = turns.correct({ ...correct, messageId: id });
      expect(ticket.admission).toBe('refused');
      expect(await ticket.outcome).toEqual({ status: 'refused', reason: 'conflict', messageId: id, rootMessageId: '42', text: words });
    }
    const held = turns.correct(correct);
    expect(held.state()).toBe('held');
    expect(begins).toEqual(['42']);
    expect(registry.size).toBe(1);

    lookup.finish('monday');
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'monday is free.' });
    expect(await held.outcome).toEqual(tooLate('turn_ended'));
    // The waiting Send runs once as its own turn. A Send that already ran is just as little a correction of it.
    await lookup.started('tuesday');
    const over = turns.correct({ ...correct, messageId: '42', rootMessageId: '43' });
    expect(await over.outcome).toMatchObject({ status: 'refused', reason: 'conflict', messageId: '42', rootMessageId: '43' });
    lookup.finish('tuesday');
    expect(await waiting).toMatchObject({ outcome: 'ok', reply: 'tuesday is free.' });

    expect(begins).toEqual(['42', '43']);
    expect(records).toEqual([{ messageId: '42', tool: 'slot_lookup' }, { messageId: '43', tool: 'slot_lookup' }]);
    expect(responses()).toHaveLength(2);
    expect(calls.filter(call => call.url.includes('/cancel'))).toEqual([]);
    expectWordsNowhere();
    expect(registry.size).toBe(0);
  });

  it('never runs a correction it admitted as a turn, and stops no other turn for it, before or after the lookup ends', async () => {
    const lookup = lookups();
    const { turns, registry, responses, calls, begins, records, door, expectWordsNowhere } = world({
      tools: [lookup.tool],
      replies: [async call => {
        const turn = turnOf(call);
        await door.find(turn, 'slot_lookup');
        await door.call(turn, 'slot_lookup', { day: 'monday' });
        return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...message('Monday is free.'), completed);
      }],
    });
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await lookup.started('monday');
    const ticket = turns.correct(correct);
    expect(ticket.state()).toBe('held');

    // The same stored message now reaches the ordinary route, as a Realtime tool call and as a spoken turn that would replace the first.
    const asTool = await turns.run(running('c1', 'call-c', words));
    turns.start({ text: words, messageId: 'c1', sessionId: '7', startedAt: 0, live });
    expect(asTool).toMatchObject({ outcome: 'failed', acknowledged: false, hadToolActivity: false, writeReceipts: [] });
    expect(JSON.stringify(asTool)).not.toContain(words);
    expect(begins).toEqual(['42']);
    expect(registry.size).toBe(1);
    expect(responses()).toHaveLength(1);

    lookup.finish('monday');
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Monday is free.' });
    expect(await ticket.outcome).toEqual(tooLate('turn_ended'));
    expect(await turns.run(running('c1', 'call-c', words))).toMatchObject({ outcome: 'failed' });

    // Still one grant, one provider request, one audited call, nothing cancelled, and the managed no-boundary outcome is unchanged.
    expect(begins).toEqual(['42']);
    expect(records).toEqual([{ messageId: '42', tool: 'slot_lookup' }]);
    expect(responses()).toHaveLength(1);
    expect(calls.filter(call => call.url.includes('/cancel'))).toEqual([]);
    expect(turns.correct(correct)).toMatchObject({ admission: 'duplicate', outcome: ticket.outcome });
    expectWordsNowhere();
    expect(registry.size).toBe(0);
  });
});
