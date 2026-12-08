import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createPiAuth } from '../../auth/pi-credential.js';
import { loadConfig } from '../../config.js';
import { coreModule } from '../../core/index.js';
import type { JarvisTool } from '../../core/tool-registry.js';
import { createMemoryEventQueueStore } from '../../proactive/events/event-queue.js';
import { createMemoryPriorityPolicyStore } from '../../proactive/events/priority/policy.js';
import { createFakeScorer } from '../../proactive/events/priority/priority.testkit.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { monthKey } from '../../proactive/time.js';
import { createPiBackgroundSlotService } from '../activation-slots.js';
import { createPiArea } from '../area.js';
import type { PiBrainRunResult } from '../gateway.js';
import { createPiRoutes } from '../routes.js';
import { createMemoryPiStore } from '../store.js';
import { createPiTurnRegistry, type PiBrainRun } from '../turns.js';
import { memoryActionReceipts, memoryConversations, memoryVault } from './brain.testkit.js';
import { createBrainComms } from './comms.js';
import { formatRehearsal, holdWhileRehearsing, rehearse } from './rehearsal.js';
import { isLocalRequest } from './rehearsal-server.js';
import { createBrainTools } from './tools.js';

const owner = '00000000-0000-4000-8000-000000000001';
const at = new Date('2026-11-16T10:00:00Z');
const minutes = (count: number) => new Date(at.getTime() + count * 60_000);

describe('PI rehearsal', () => {
  it('runs the real brain tick over copies, leaves the live queue, turns and messages untouched, and reports the would-be message', async () => {
    // The production side: a live queue with two waiting events and one already handled, and a month that is 85 percent spent.
    const live = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1_000));
    await proactive.spend.record({ runId: 'earlier', month: monthKey(at), inputTokens: 1, outputTokens: 1, estimatedDkk: 85, createdAt: at });
    for (const [index, source, kind] of [[1, 'calendar', 'event.moved'], [2, 'mail', 'message.new'], [3, 'calendar', 'event.created']] as const) {
      await live.enqueue({
        source, kind, dedupeKey: `invented:${index}`, summary: `Invented ${source} change ${index}`, occurredAt: minutes(-30 + index),
        signals: { ownerDirect: true },
      }, minutes(-30 + index));
    }
    const [handled] = await live.claim(at, 1, 60_000);
    await live.settle([{ id: handled!.id, outcome: 'background_outreach:quiet' }], at);
    const waiting = await live.peekDue(at, 10);
    const recorded = [
      { event: handled!, processedAt: at, outcome: 'background_outreach:quiet' },
      ...waiting.map((event) => ({ event, processedAt: null, outcome: null })),
    ];
    const before = await live.explain({ limit: 10 });
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => at });
    const scorer = createFakeScorer();

    const report = await rehearse({
      recorded, at, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, scorer, policies: createMemoryPriorityPolicyStore(),
      slotStatus: () => slots.status(), outcomeStats: (since) => live.outcomeStats(since), wallClock: () => at,
    });

    // The real chain ran: the model scored every copy, the tick claimed them all and stopped at the wake.
    expect(scorer.calls).toHaveLength(1);
    expect(report.screening).toMatchObject({ scoredByModel: 3, closed: 0, collapsed: 0 });
    expect(report).toMatchObject({ loaded: 3, processedInProduction: 1, copied: 3, tick: 'done', claimed: 3 });
    expect(report.wake).toMatchObject({ activationType: 'event', events: 3 });
    expect(report.wake?.body).toContain(`${waiting[0]!.id} | mail:message.new`);
    expect(report.events.map(({ id, production, rehearsal }) => [id, production, rehearsal])).toEqual([
      [handled!.id, 'background_outreach:quiet', expect.stringMatching(/^in the wake/u)],
      [waiting[0]!.id, 'pending', expect.stringMatching(/^in the wake/u)],
      [waiting[1]!.id, 'pending', expect.stringMatching(/^in the wake/u)],
    ]);
    // The budget notice the tick would have sent is reported, not stored or pushed.
    expect(report.messages).toEqual([expect.objectContaining({ pushTitle: 'Proactive budget nearing its limit' })]);
    expect(formatRehearsal(report)).toContain('Would-be message 1 (tick):');

    // Production is as it was: the queue, the day's turns, the messages; the only write is the scoring, as rehearsal spend.
    expect(await live.explain({ limit: 10 })).toEqual(before);
    expect(await live.modelBatchesSince(minutes(-24 * 60))).toBe(0);
    expect(piStore.messages).toHaveLength(0);
    expect(piStore.turns).toHaveLength(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(at), 'rehearsal')).toBeCloseTo(report.costDkk, 8);
    expect(report.costDkk).toBeGreaterThan(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(at), 'scoring')).toBe(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(at), 'turn')).toBe(85);
  });

  it('runs a dry wake through the real MCP door: reads run, a write is stubbed, message_dan is checked and its text returned, nothing is delivered', async () => {
    const door = createDoor();
    const live = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1_000));
    await live.enqueue({
      source: 'calendar', kind: 'event.moved', dedupeKey: 'invented:1', summary: 'Invented calendar change', occurredAt: minutes(-5),
      signals: { ownerDirect: true },
    }, minutes(-5));
    const recorded = (await live.peekDue(at, 10)).map((event) => ({ event, processedAt: null, outcome: null }));
    const before = await live.explain({ limit: 10 });
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => at });

    // What the gateway's rehearseBrain does, minus the hosted agent: open a grant whose run carries the rehearsal log, and let a
    // scripted "model" call the door.
    let grantRun: PiBrainRun | undefined;
    const report = await rehearse({
      recorded, at, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, scorer: createFakeScorer(),
      policies: createMemoryPriorityPolicyStore(), wallClock: () => at,
      slotStatus: () => slots.status(), outcomeStats: (since) => live.outcomeStats(since),
      async wake(input, signal): Promise<PiBrainRunResult> {
        const run: PiBrainRun = {
          runId: input.runId, sent: [], wrote: [], looked: [], evidence: [...input.evidence ?? [], deployEvidence], rehearsal: { calls: [], messages: [] },
        };
        grantRun = run;
        const grant = door.registry.open({ ownerObjectId: door.owner, sessionId: '', messageId: '', brain: run, signal });
        await door.tool('find_tools', { turn: grant.turn, query: 'probe list_projects create_issue message dan' });
        await door.tool('call_tool', { turn: grant.turn, name: 'list_projects', arguments: {} });
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'create_issue', arguments: { title: 'Invented' } })).toMatchObject({ outcome: 'ok' });
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: message(deployEvidence) })).toMatchObject({ outcome: 'ok' });
        const invented = { ...deployEvidence, ref: 'github:workflow_run:999', identity: 'github:workflow_run:999' };
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: message(invented) })).toMatchObject({ outcome: 'refused' });
        return {
          ok: true, text: 'Told the owner about the deploy.', usage: { inputTokens: 2_000, cachedTokens: 0, outputTokens: 200 }, costDkk: 0.05,
          estimated: false, outcome: 'ok', firstTextMs: 1, totalMs: 2, toolResults: [...grant.results], run, rounds: 4,
        };
      },
    });

    // The read ran and the write did not; the report shows both, with the message_dan verdicts.
    expect(door.calls).toEqual(['list_projects']);
    expect(report.wake?.run).toMatchObject({ ok: true, rounds: 4, costDkk: 0.05, statement: 'Told the owner about the deploy.' });
    expect(report.wake?.run?.calls.map(({ tool, handling, outcome }) => [tool, handling, outcome])).toEqual([
      ['list_projects', 'ran', 'ok'],
      ['create_issue', 'stubbed', 'ok'],
      ['message_dan', 'message', 'ok'],
      ['message_dan', 'message', 'refused'],
    ]);
    expect(report.wake?.run?.calls[1]?.note).toMatch(/^would have tried to /u);
    expect(report.wake?.run?.calls[3]?.note).toContain('does not match');
    expect(grantRun).toMatchObject({ holdCode: 'no_match' });
    expect(report.messages).toEqual([{
      from: 'message_dan', chat: 'The deploy failed.', pushTitle: 'Deploy failed', pushBody: expect.stringContaining('The deploy failed.'),
    }]);
    const text = formatRehearsal(report);
    expect(text).toContain('STUBBED create_issue');
    expect(text).toContain('Push: Deploy failed');

    // Nothing was delivered, stored or claimed: no Chat message, push or receipt, the live queue and ledger as they were, and the
    // wake's cost stored only as rehearsal spend.
    expect(door.conversations.messages).toHaveLength(door.messagesBefore);
    expect(door.pushes).toEqual([]);
    expect(door.receipts.pending()).toEqual([]);
    expect(await live.explain({ limit: 10 })).toEqual(before);
    expect(piStore.turns).toHaveLength(0);
    expect(piStore.messages).toHaveLength(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(at), 'turn')).toBe(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(at), 'rehearsal')).toBeCloseTo(report.costDkk, 8);
    expect(report.costDkk).toBeGreaterThanOrEqual(0.05);
  });

  it('leaves a real wake as it was: the same door runs the write tool and delivers the message', async () => {
    const door = createDoor();
    const run: PiBrainRun = { runId: 'real', sent: [], wrote: [], looked: [], evidence: [deployEvidence] };
    const grant = door.registry.open({ ownerObjectId: door.owner, sessionId: '', messageId: '', brain: run, signal: new AbortController().signal });
    await door.tool('find_tools', { turn: grant.turn, query: 'probe create_issue message dan' });
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'create_issue', arguments: { title: 'Invented' } })).toMatchObject({ outcome: 'ok' });
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: message(deployEvidence) })).toMatchObject({ outcome: 'ok' });
    expect(door.calls).toEqual(['create_issue']);
    expect(door.pushes).toHaveLength(1);
    expect(door.conversations.messages).toHaveLength(door.messagesBefore + 1);
    expect(run.rehearsal).toBeUndefined();
  });

  it('holds the real brain while a rehearsal runs, and only answers on loopback without forwarding headers', async () => {
    let rehearsing = true;
    const ticks: string[] = [];
    const held = holdWhileRehearsing({
      wake: () => {}, start: async () => {}, tick: async () => { ticks.push('tick'); return { outcome: 'idle', claimed: 0 }; },
    }, () => rehearsing);
    const pending = held.tick(new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ticks).toEqual([]);
    rehearsing = false;
    await pending;
    expect(ticks).toEqual(['tick']);
    expect(held.busy).toBe(false);

    const request = (remoteAddress: string, headers: Record<string, string> = {}) => ({ socket: { remoteAddress }, headers }) as never;
    expect(isLocalRequest(request('127.0.0.1'))).toBe(true);
    expect(isLocalRequest(request('::1'))).toBe(true);
    expect(isLocalRequest(request('10.0.0.9'))).toBe(false);
    expect(isLocalRequest(request('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }))).toBe(false);
  }, 10_000);
});

const deployEvidence = {
  source: 'factory', ref: 'github:workflow_run:42', identity: 'github:workflow_run:42', label: 'Deploy 42',
  observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z',
};
const message = (evidence: typeof deployEvidence) => ({
  text: 'The deploy failed.', title: 'Deploy failed', category: 'status', suggestionScope: 'unknown',
  evidenceSources: ['factory'], evidence: [evidence],
});

const doorConfig = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const doorSecret = 'A'.repeat(43);
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

/** The real PI MCP door with the real message_dan, over in-memory Chat, push and receipts, and two invented probe tools. */
function createDoor() {
  const calls: string[] = [];
  const probes: JarvisTool[] = ['list_projects', 'create_issue'].map((name) => ({
    name, description: `Probe ${name}. Keyword: probe.`,
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, additionalProperties: false },
    execute: async () => { calls.push(name); return { ok: true }; },
  }));
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(doorConfig.auth.tenantId, doorSecret);
  const receipts = memoryActionReceipts(doorConfig.auth.ownerObjectId, () => at);
  const conversations = memoryConversations({ receipts });
  const messagesBefore = conversations.messages.length;
  const pushes: unknown[] = [];
  const comms = createBrainComms({
    conversations: conversations.store, ownerObjectId: doorConfig.auth.ownerObjectId, push: (sent) => pushes.push(sent), announce: () => {}, now: () => at,
  });
  const app = buildApp(doorConfig, undefined, {
    modules: [coreModule, { id: 'probe', tools: probes, registerRoutes: async () => {} }, {
      id: 'pi',
      tools: createBrainTools({
        registry, comms, proactive: createMemoryProactiveStore(doorConfig.auth.ownerObjectId), area: createPiArea({ vault: memoryVault() }), now: () => at,
      }),
      registerRoutes: createPiRoutes({ gateway: { stream: async function* () {} } as never, registry, auth, monthlyCapDkk: 250, bridges: [] }),
    }],
    auth: async () => { throw new Error('rejected'); },
    toolCallStore: { record: async () => {} },
    piAuth: auth,
  });
  apps.push(app);
  let id = 0;
  async function tool(name: string, args: Record<string, unknown>) {
    id += 1;
    const response = await app.inject({
      method: 'POST', url: '/pi/mcp', remoteAddress: '10.0.0.9',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
        authorization: `${['Bear', 'er'].join('')} jp.${doorSecret}`,
      },
      payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    });
    const line = response.body.split('\n').find((candidate) => candidate.startsWith('data:'))!;
    return JSON.parse(JSON.parse(line.slice(5)).result.content[0].text as string) as { outcome: string; result: Record<string, unknown> };
  }
  return { owner: doorConfig.auth.ownerObjectId, registry, tool, calls, pushes, conversations, receipts, messagesBefore };
}
