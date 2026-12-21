import { describe, expect, it, vi } from 'vitest';
import { createPiVoiceTurns } from '../voice/pi-voice.js';
import { createPiGateway, type PiContinuation, type PiContinuationItem, type PiContinuationOutcome } from './gateway.js';
import { chatSteeringNote, formatTurn } from './prompt.js';
import { createMemoryPiStore } from './store.js';
import { createPiTurnRegistry } from './turns.js';
import type { PiActivationService } from './activation.js';

// The simulated provider is a fake fetch: nothing here reaches Foundry or any other host.
const owner = '11111111-1111-4111-8111-111111111111';
const frame = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
const completed = frame({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } });
const sse = (...frames: string[]) => new Response(new ReadableStream({
  start(controller) { for (const text of frames) controller.enqueue(new TextEncoder().encode(text)); controller.close(); },
}), { headers: { 'content-type': 'text/event-stream' } });
const stalled = (...frames: string[]) => new Response(new ReadableStream({
  start(controller) { for (const text of frames) controller.enqueue(new TextEncoder().encode(text)); },
}), { headers: { 'content-type': 'text/event-stream' } });
const created = (id: string) => frame({ type: 'response.created', response: { id } });
const callItem = (name: string, callId: string, args: string, status: string) => ({ type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: args, status });
const functionCall = (name: string, callId: string) => [
  frame({ type: 'response.output_item.added', item: callItem(name, callId, '', 'in_progress') }),
  frame({ type: 'response.function_call_arguments.done', item_id: `fc_${callId}`, arguments: '{}' }),
  frame({ type: 'response.output_item.done', item: callItem(name, callId, '{}', 'completed') }),
];
const approval = (id: string) => [
  frame({ type: 'response.output_item.added', item: { type: 'mcp_approval_request', id, server_label: 'jarvis', name: 'read_file', arguments: '' } }),
  frame({ type: 'response.output_item.done', item: { type: 'mcp_approval_request', id, server_label: 'jarvis', name: 'read_file', arguments: '{}' } }),
];
const message = (text: string) => [
  frame({ type: 'response.output_item.added', item: { type: 'message', id: 'msg_1' } }),
  frame({ type: 'response.output_text.delta', delta: text }),
  frame({ type: 'response.output_item.done', item: { type: 'message', id: 'msg_1' } }),
];
const unavailable = (name: string) =>
  `The ${name} tool is not available in this environment. Continue without it and use the Jarvis tools through find_tools and call_tool.`;

interface Call { url: string; body: { input: Array<Record<string, unknown>> } & Record<string, unknown> | undefined }
type Reply = (call: Call, signal: AbortSignal) => Response | Promise<Response>;

function setup(replies: Reply[]) {
  const registry = createPiTurnRegistry();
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
    return replies.shift()!(call, init.signal!);
  }) as typeof fetch;
  const gateway = createPiGateway({
    projectEndpoint: 'https://acct.services.ai.azure.com/api/projects/proj', agentName: 'jarvis-pi', owner, monthlyCapDkk: 1,
    timeZone: 'Europe/Copenhagen', store: createMemoryPiStore(() => new Date('2026-11-15T16:00:00Z')), registry, activations, fetcher,
    getToken: async () => 'token', context: async () => 'CONTEXT BLOCK', recordUsage: async () => {},
    now: () => new Date('2026-11-15T16:00:00Z'), streamRetryDelayMs: 0,
  });
  const responses = () => calls.filter(call => call.url.includes('/responses') && !call.url.includes('/cancel'));
  return { gateway, registry, calls, responses };
}

/** A continuation that offers the planned corrections at their round and records every ask and every report. */
function continuation(plan: Record<number, PiContinuationItem[]>, onTake?: () => void) {
  const taken: number[] = [];
  const settled: Array<{ ids: string[]; outcome: PiContinuationOutcome }> = [];
  const hook: PiContinuation = {
    take(round) { taken.push(round); onTake?.(); return plan[round] ?? []; },
    settle(items, outcome) { settled.push({ ids: items.map(item => item.id), outcome }); },
  };
  return { hook, taken, settled };
}

const turn = (gateway: ReturnType<typeof setup>['gateway'], hook: PiContinuation, signal = new AbortController().signal) =>
  Array.fromAsync(gateway.stream({ messageId: '42', sessionId: '7', text: 'Find a slot', channel: 'voice', continuation: hook }, 'Bearer x', signal));
const reference = (content: unknown) => /^\[Turn (jt-[A-Za-z0-9_-]{22}) \|/u.exec(String(content))![1]!;
/** The existing formatted user item for Dan's words under a turn's own reference: no note, prompt or policy is added to a correction. */
const formatted = (first: Call, text: string) => formatTurn({
  turn: reference((first.body!.input[0] as { content: string }).content), now: new Date('2026-11-15T16:00:00Z'), timeZone: 'Europe/Copenhagen', text,
});
const correction = { id: 'c1', text: 'Make it Tuesday' };

describe('corrections carried by a running Voice turn', () => {
  it('says that only the gateway offers the hook', () => {
    expect(setup([]).gateway.takesCorrections).toBe(true);
  });

  it('carries a correction once in the follow-up after the tool answer, under the turn reference, without replaying the call', async () => {
    const boundTo: string[] = [];
    const { gateway, registry, responses } = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      call => {
        const user = call.body!.input.find(item => item.role === 'user')!;
        boundTo.push(registry.resolve(reference(user.content))!.messageId);
        return sse(created('resp_2'), ...message('Tuesday it is.'), completed);
      },
    ]);
    const plan = continuation({ 2: [correction] });
    const chunks = await turn(gateway, plan.hook);
    expect(chunks).toContain('Tuesday it is.');
    const [first, second] = responses();
    expect(responses()).toHaveLength(2);
    expect(second!.body!.input).toEqual([
      { type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') },
      { role: 'user', content: formatted(first!, correction.text) },
    ]);
    expect(JSON.stringify(second!.body)).not.toContain(chatSteeringNote);
    const original = (first!.body!.input[0] as { content: string }).content;
    // The same reference as the turn's own: the correction does not open a second turn, so tool authority stays the turn's.
    expect(reference((second!.body!.input[1] as { content: string }).content)).toBe(reference(original));
    expect(boundTo).toEqual(['42']);
    expect(plan.taken).toEqual([2]);
    expect(plan.settled).toEqual([{ ids: ['c1'], outcome: 'accepted' }]);
    expect(registry.size).toBe(0);
  });

  it('carries it beside an approval answer, which is still sent once', async () => {
    const { gateway, responses } = setup([
      () => sse(created('resp_1'), ...approval('mcpr_1'), completed),
      () => sse(created('resp_2'), ...message('Done.'), completed),
    ]);
    const plan = continuation({ 2: [correction, { id: 'c2', text: 'And not before ten' }] });
    await turn(gateway, plan.hook);
    expect(responses()[1]!.body!.input).toEqual([
      { type: 'mcp_approval_response', approval_request_id: 'mcpr_1', approve: true },
      { role: 'user', content: expect.stringContaining('Make it Tuesday') },
      { role: 'user', content: expect.stringContaining('And not before ten') },
    ]);
    expect(plan.settled).toEqual([{ ids: ['c1', 'c2'], outcome: 'accepted' }]);
  });

  it('asks at every follow-up round and carries a correction only where it is offered', async () => {
    const { gateway, responses } = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      () => sse(created('resp_2'), ...functionCall('lookup', 'call_2'), completed),
      () => sse(created('resp_3'), ...message('Done.'), completed),
    ]);
    const plan = continuation({ 3: [correction] });
    await turn(gateway, plan.hook);
    expect(plan.taken).toEqual([2, 3]);
    expect(responses().map(call => call.body!.input.length)).toEqual([1, 1, 2]);
    expect(plan.settled).toEqual([{ ids: ['c1'], outcome: 'accepted' }]);
  });

  it('never asks a turn that has no follow-up round, and leaves a follow-up without corrections as it was', async () => {
    const single = setup([() => sse(created('resp_1'), ...message('Done.'), completed)]);
    const alone = continuation({ 2: [correction] });
    await turn(single.gateway, alone.hook);
    expect(alone).toMatchObject({ taken: [], settled: [] });

    const { gateway, responses } = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      () => sse(created('resp_2'), ...message('Done.'), completed),
    ]);
    const nothing = continuation({});
    await turn(gateway, nothing.hook);
    expect(responses()[1]!.body!.input).toEqual([{ type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') }]);
    expect(nothing.settled).toEqual([]);
  });

  it('carries the correction again on a rate-limited retry of the same follow-up and reports it taken once', async () => {
    const { gateway, responses } = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      () => new Response(null, { status: 429 }),
      () => sse(created('resp_2'), ...message('Done.'), completed),
    ]);
    const plan = continuation({ 2: [correction] });
    await turn(gateway, plan.hook);
    expect(responses()).toHaveLength(3);
    expect(responses()[2]!.body!.input).toEqual(responses()[1]!.body!.input);
    expect(plan.taken).toEqual([2]);
    expect(plan.settled).toEqual([{ ids: ['c1'], outcome: 'accepted' }]);
  });

  it('reports a follow-up the provider rejected as not taken, and one it never received the same way', async () => {
    const rejected = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      () => new Response(null, { status: 400 }),
    ]);
    const first = continuation({ 2: [correction] });
    await expect(turn(rejected.gateway, first.hook)).rejects.toBeDefined();
    expect(first.settled).toEqual([{ ids: ['c1'], outcome: 'not_taken' }]);

    // Stopped between taking it and sending the request: nothing left the server.
    const controller = new AbortController();
    const stopped = setup([() => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed)]);
    const second = continuation({ 2: [correction] }, () => controller.abort());
    await expect(turn(stopped.gateway, second.hook, controller.signal)).rejects.toBeDefined();
    expect(stopped.responses()).toHaveLength(1);
    expect(second.settled).toEqual([{ ids: ['c1'], outcome: 'not_taken' }]);
  });

  it('reports a follow-up that was sent and not answered to the end as unknown, whether it was cut off or the turn was stopped', async () => {
    const cutOff = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      () => sse(created('resp_2')),
    ]);
    const first = continuation({ 2: [correction] });
    await expect(turn(cutOff.gateway, first.hook)).rejects.toMatchObject({ code: 'pi_failed' });
    expect(first.settled).toEqual([{ ids: ['c1'], outcome: 'unknown' }]);

    const controller = new AbortController();
    const interrupted = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      () => { setTimeout(() => controller.abort(), 5); return stalled(created('resp_2')); },
    ]);
    const second = continuation({ 2: [correction] });
    await expect(turn(interrupted.gateway, second.hook, controller.signal)).rejects.toBeDefined();
    expect(second.settled).toEqual([{ ids: ['c1'], outcome: 'unknown' }]);
  });

  it('takes nothing, and reports nothing, once the turn\'s grant is no longer the registered one', async () => {
    const closing = setup([
      call => {
        closing.registry.close(reference((call.body!.input[0] as { content: string }).content));
        return sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed);
      },
      () => sse(created('resp_2'), ...message('Done.'), completed),
    ]);
    const plan = continuation({ 2: [correction] });
    expect(await turn(closing.gateway, plan.hook)).toContain('Done.');
    // The words are still held by whoever owns them: nothing was asked of the hook, so nothing was carried or settled.
    expect(plan).toMatchObject({ taken: [], settled: [] });
    expect(closing.responses()[1]!.body!.input).toEqual([{ type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') }]);
  });

  it('does not let a failing continuation change the turn', async () => {
    const { gateway, responses } = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      () => sse(created('resp_2'), ...message('Done.'), completed),
    ]);
    const hook: PiContinuation = { take() { throw new Error('broken'); }, settle() { throw new Error('broken'); } };
    expect(await turn(gateway, hook)).toContain('Done.');
    expect(responses()[1]!.body!.input).toEqual([{ type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') }]);
  });
});

// The Voice consumer and the gateway together, with only the provider simulated: nothing here reaches Foundry or any other host.
describe('a correction through the Voice consumer and the real gateway', () => {
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { opened, open };
  };
  const voice = (gateway: ReturnType<typeof setup>['gateway']) => createPiVoiceTurns({
    agent: gateway, signal: new AbortController().signal, speak: () => undefined, busy: () => undefined, log: () => undefined,
  });
  const running = (messageId: string, delegationId: string, text: string) => ({ text, messageId, sessionId: '7', delegationId, startedAt: 0 });
  const correct = { messageId: 'c1', rootMessageId: '42', sessionId: '7', text: 'Make it Tuesday' };
  const outcomeOf = { messageId: 'c1', rootMessageId: '42', text: 'Make it Tuesday' };

  it('is delivered once at the follow-up request of the turn it names, while the queued turn is untouched', async () => {
    const delayed = gate();
    const { gateway, responses } = setup([
      async () => { await delayed.opened; return sse(created('resp_a1'), ...functionCall('lookup', 'call_1'), completed); },
      () => sse(created('resp_a2'), ...message('Tuesday works.'), completed),
      () => sse(created('resp_b1'), ...message('Nothing else.'), completed),
    ]);
    const turns = voice(gateway);
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    const b = turns.run(running('43', 'call-b', 'What else is on'));
    await vi.waitFor(() => expect(responses()).toHaveLength(1));

    const ticket = turns.correct(correct);
    expect(ticket).toMatchObject({ admission: 'admitted' });
    expect(ticket.state()).toBe('held');
    // Held is not delivered, and the queued turn has not even been sent.
    expect(responses()).toHaveLength(1);
    delayed.open();

    expect(await ticket.outcome).toEqual({ ...outcomeOf, status: 'delivered', round: 2 });
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Tuesday works.' });
    expect(await b).toMatchObject({ outcome: 'ok', reply: 'Nothing else.' });
    const [first, followUp, queued] = responses();
    expect(responses()).toHaveLength(3);
    expect(followUp!.body!.input).toEqual([
      { type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') },
      { role: 'user', content: formatted(first!, correct.text) },
    ]);
    expect(JSON.stringify(followUp!.body)).not.toContain(chatSteeringNote);
    // Same turn reference as the first request: the correction opened no turn of its own and kept the turn's authority.
    expect(reference((followUp!.body!.input[1] as { content: string }).content)).toBe(reference((first!.body!.input[0] as { content: string }).content));
    expect(JSON.stringify(queued!.body)).not.toContain(correct.text);
    expect(turns.correct(correct)).toMatchObject({ admission: 'duplicate' });
  });

  it('is too late when the running turn has no follow-up request, and nothing is sent for it', async () => {
    const delayed = gate();
    const { gateway, responses } = setup([
      async () => { await delayed.opened; return sse(created('resp_1'), ...message('Done.'), completed); },
    ]);
    const turns = voice(gateway);
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    const ticket = turns.correct(correct);
    delayed.open();
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Done.' });
    expect(await ticket.outcome).toEqual({ ...outcomeOf, status: 'too_late', reason: 'turn_ended' });
    expect(responses()).toHaveLength(1);
    expect(JSON.stringify(responses()[0]!.body)).not.toContain(correct.text);
  });

  // The Jarvis tools are served by the agent's own MCP door and the agent definition never asks for approval ("requireApproval":
  // "never"), so a lookup runs entirely inside one provider response and there is no point at which a correction could be offered.
  it('is too late for a lookup the provider runs itself inside one response, and keeps Dan\'s words unsent', async () => {
    const delayed = gate();
    const managed = (id: string, name: string) => [
      frame({ type: 'response.output_item.added', item: { type: 'mcp_call', id, server_label: 'jarvis', name, arguments: '' } }),
      frame({ type: 'response.output_item.done', item: { type: 'mcp_call', id, server_label: 'jarvis', name, arguments: '{}', output: '{}', status: 'completed' } }),
    ];
    const { gateway, calls, responses } = setup([
      async () => { await delayed.opened; return sse(created('resp_1'), ...managed('mcp_1', 'call_tool'), ...message('Tuesday at ten is free.'), completed); },
    ]);
    const turns = voice(gateway);
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    const ticket = turns.correct(correct);
    expect(ticket.state()).toBe('held');
    delayed.open();
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Tuesday at ten is free.' });
    expect(await ticket.outcome).toEqual({ ...outcomeOf, status: 'too_late', reason: 'turn_ended' });
    // Nothing was sent for it, nothing was run again and nothing was cancelled: the words are Dan's to keep.
    expect(responses()).toHaveLength(1);
    expect(calls.filter(call => call.url.includes('/cancel'))).toEqual([]);
    expect(JSON.stringify(calls)).not.toContain(correct.text);
  });

  it('is delivered once where the provider asks the client for approval, and the approval is still given once', async () => {
    const delayed = gate();
    const { gateway, responses } = setup([
      async () => { await delayed.opened; return sse(created('resp_1'), ...approval('mcpr_1'), completed); },
      () => sse(created('resp_2'), ...message('Tuesday it is.'), completed),
    ]);
    const turns = voice(gateway);
    const a = turns.run(running('42', 'call-a', 'Find a slot'));
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    const ticket = turns.correct(correct);
    delayed.open();
    expect(await ticket.outcome).toEqual({ ...outcomeOf, status: 'delivered', round: 2 });
    expect(await a).toMatchObject({ outcome: 'ok', reply: 'Tuesday it is.' });
    const [first, followUp] = responses();
    expect(followUp!.body!.input).toEqual([
      { type: 'mcp_approval_response', approval_request_id: 'mcpr_1', approve: true },
      { role: 'user', content: formatted(first!, correct.text) },
    ]);
  });

  it('leaves a turn nobody corrects exactly as it was, with the same requests and no extra call', async () => {
    const { gateway, calls, responses } = setup([
      () => sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed),
      () => sse(created('resp_2'), ...message('Done.'), completed),
    ]);
    const turns = voice(gateway);
    expect(await turns.run(running('42', 'call-a', 'Find a slot'))).toMatchObject({ outcome: 'ok', reply: 'Done.' });
    expect(responses().map(call => call.body!.input)).toEqual([
      [expect.objectContaining({ role: 'user' })],
      [{ type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') }],
    ]);
    expect(calls.filter(call => call.url.includes('/responses'))).toHaveLength(2);
  });

  it('keeps a correction with the share that made the turn, and a new share of the same tab gets neither it nor its receipt', async () => {
    const origin = { surface: 'browser' as const, tabId: `web-${'1'.repeat(36)}`, clientId: '22222222-2222-4222-8222-222222222222', ownerId: 'owner' };
    const [oldShare, newShare] = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
    const delayed = gate();
    const { gateway, calls, responses } = setup([
      async () => { await delayed.opened; return sse(created('resp_1'), ...functionCall('lookup', 'call_1'), completed); },
      () => sse(created('resp_2'), ...message('Tuesday works.'), completed),
    ]);
    const turns = voice(gateway);
    const a = turns.run({ ...running('42', 'call-a', 'Find a slot'), windowsOrigin: { ...origin, grant: oldShare } });
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    const stale = turns.correct({ ...correct, messageId: 'c0', text: 'Make it Friday', windowsOrigin: { ...origin, grant: newShare } });
    const ticket = turns.correct({ ...correct, windowsOrigin: { ...origin, grant: oldShare } });
    expect(stale.admission).toBe('refused');
    expect(ticket.admission).toBe('admitted');
    delayed.open();
    expect(await ticket.outcome).toEqual({ ...outcomeOf, status: 'delivered', round: 2 });
    await a;
    expect(await stale.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch', text: 'Make it Friday' });

    // The tab is shared again after the turn: the old receipt stays with the old share.
    const resend = turns.correct({ ...correct, windowsOrigin: { ...origin, grant: newShare } });
    expect(await resend.outcome).toEqual({ ...outcomeOf, status: 'refused', reason: 'origin_mismatch' });
    expect(turns.correct({ ...correct, windowsOrigin: { ...origin, grant: oldShare } })).toMatchObject({ admission: 'duplicate' });

    const [first, followUp] = responses();
    expect(followUp!.body!.input).toEqual([
      { type: 'function_call_output', call_id: 'call_1', output: unavailable('lookup') },
      { role: 'user', content: formatted(first!, correct.text) },
    ]);
    // Neither share's grant reaches the provider or what the caller was told.
    const seen = JSON.stringify([calls, await ticket.outcome, await stale.outcome, await resend.outcome]);
    expect(seen).not.toContain(oldShare);
    expect(seen).not.toContain(newShare);
    // The stale share's words went nowhere but back to the caller.
    expect(JSON.stringify(calls)).not.toContain('Make it Friday');
  });
});
