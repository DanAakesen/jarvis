import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';
import { createPiAuth } from '../../auth/pi-credential.js';
import { loadConfig } from '../../config.js';
import { coreModule } from '../../core/index.js';
import type { JarvisTool } from '../../core/tool-registry.js';
import { createMemoryEventQueueStore } from '../../proactive/events/event-queue.js';
import { holdingClaims } from '../../proactive/events/lease-guard.js';
import { createMemoryPriorityPolicyStore } from '../../proactive/events/priority/policy.js';
import { createFakeScorer, sampleP0, sampleRanking } from '../../proactive/events/priority/priority.testkit.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { monthKey } from '../../proactive/time.js';
import { createPiBackgroundSlotService } from '../activation-slots.js';
import { createPiArea } from '../area.js';
import type { PiBrainRunResult } from '../gateway.js';
import { createPiRoutes } from '../routes.js';
import { createMemoryPiSituationStore, createPiSituationService } from '../situation.js';
import { createSituationTools } from '../situation-tools.js';
import { readEventRankingContext } from '../watch/store.js';
import { createMemoryPiStore } from '../store.js';
import { createPiTurnRegistry, type PiBrainRun } from '../turns.js';
import { memoryActionReceipts, memoryConversations, memoryVault } from './brain.testkit.js';
import { createBrainComms } from './comms.js';
import { createRehearsalRunner, formatRehearsal, holdWhileRehearsing, parseRehearsalRequest, rehearse, type RehearsalOptions } from './rehearsal.js';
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
    const claims = holdingClaims(live);
    const [handled] = await claims.claim(at, 1, 60_000);
    await claims.settle([{ id: handled!.id, outcome: 'background_outreach:quiet' }], at);
    const waiting = await live.peekDue(at, 10);
    const recorded = [
      { event: handled!, processedAt: at, outcome: 'background_outreach:quiet' },
      ...waiting.map((event) => ({ event, processedAt: null, outcome: null })),
    ];
    const before = await live.explain({ limit: 10 });
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => at });
    const scorer = createFakeScorer();

    const report = await rehearse({
      recorded, at, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, scorer, rankingContext: sampleRanking, policies: createMemoryPriorityPolicyStore(),
      slotStatus: () => slots.status(), outcomeStats: (since) => live.outcomeStats(since), wallClock: () => at,
    });

    // The real chain ran: the model scored every copy, the tick claimed them all and stopped at the wake.
    expect(scorer.calls).toHaveLength(1);
    expect(scorer.calls[0]?.context).toBe(sampleP0);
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
    expect(formatRehearsal({ ...report, unresolved: { holds: 1, heldDkk: 0.101907 }, capAccountedDkk: 0.111957 }))
      .toContain('Total against cap 0.111957 DKK.\nUnresolved reservations included in that total: 1 (0.101907 DKK).');
    expect(formatRehearsal({ ...report, unresolved: 'unknown' })).toContain('total against cap unavailable');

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

  it.each([false, true])('excludes disabled Notes-backed watches from scoring, evidence and output while keeping Calendar (look=%s)', async look => {
    const live = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    await proactive.settings.patch({ sources: { notes: false, calendar: true } });
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1_000));
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => at });
    await live.enqueue({ source: 'news', kind: 'watch.changed', dedupeKey: 'watch', summary: 'PRIVATE_WATCH', occurredAt: at,
      detail: { watchId: 'PRIVATE_WATCH', evidenceSources: ['notes'], content: 'PRIVATE_WATCH' } }, at);
    await live.enqueue({ source: 'calendar', kind: 'event.moved', dedupeKey: 'meeting', summary: 'Calendar change', occurredAt: at }, at);
    const scorer = createFakeScorer({ answer: ({ inputs }) => ({ scores: inputs.map(({ ref }) => ({ ref, score: 80, reasons: ['time_critical'] })) }) });
    const ranking = vi.fn();
    const searchByPath = vi.fn();
    const wake = vi.fn<NonNullable<RehearsalOptions['wake']>>(async input => ({
      ok: true, text: '{}', outcome: 'ok', estimated: false, usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 10 },
      costDkk: 0.01, firstTextMs: 1, totalMs: 1, toolResults: [], run: { runId: input.runId, sent: [], actions: [], wrote: [], looked: [] },
    }));
    const report = await rehearse({
      recorded: (await live.peekDue(at, 10)).map(event => ({ event, processedAt: null, outcome: null })),
      at, look, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, scorer, wake, policies: proactive.priorities,
      rankingContext: async signal => readEventRankingContext((await proactive.settings.read()).sources.notes, { searchByPath }, { ranking }, signal),
      slotStatus: () => slots.status(), outcomeStats: (since) => live.outcomeStats(since), wallClock: () => at,
    });
    expect(ranking).not.toHaveBeenCalled();
    expect(searchByPath).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledOnce();
    expect(report.wake?.body).toContain('Calendar change');
    expect(JSON.stringify([scorer.calls, wake.mock.calls, report])).not.toContain('PRIVATE_WATCH');
    expect(await live.peekDue(at, 10)).toHaveLength(2);
  });

  it.each(['held', 'unknown', 'continuation'])('retains the original ID on a lost reservation reply (%s)', async mode => {
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1000));
    const morning = new Date('2026-11-16T06:00:00Z');
    const live = createMemoryEventQueueStore();
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => morning });
    const reserve = proactive.spend.reserveSpend!;
    const ids: string[] = [];
    let held = 0;
    proactive.spend.reserveSpend = async input => {
      ids.push(input.runId);
      expect(await reserve(input)).toBe(true);
      held = input.amount;
      if (mode === 'continuation' && ids.length === 1) return true;
      throw new Error('lost commit response');
    };
    const cleanup = vi.fn(async () => { throw new Error('cleanup unavailable'); });
    proactive.spend.releaseSpend = cleanup;
    const totals = vi.fn(async (keys: readonly string[]) => {
      expect(keys).toEqual([ids[0]]);
      if (mode === 'unknown') throw new Error('readback unavailable');
      return { holds: 1, heldDkk: held, capAccountedDkk: held, costDkk: 0 };
    });
    proactive.spend.rehearsalTotals = totals;
    let sent = 0;
    const report = await rehearse({
      recorded: [], at: morning, look: true, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, rankingContext: sampleRanking,
      scorer: createFakeScorer(), policies: createMemoryPriorityPolicyStore(), slotStatus: () => slots.status(),
      outcomeStats: since => live.outcomeStats(since), wallClock: () => morning,
      route: { claimable: async () => ({ pin: { route: 'direct', epoch: 5 } }), holds: async () => true },
      brainSelection: () => ({ model: 'pi-deployment', underlyingModel: 'gpt-6.1-terra', effort: 'low' }),
      async wake(input) {
        sent++;
        const allowed = await input.authorizeContinuation!({ inputTokens: 1000, cachedTokens: 0, outputTokens: 100 });
        expect(allowed).toBe(false);
        return { ok: false, outcome: 'failed', estimated: false, text: '', costStatus: 'unverified', costDkk: 0, capAccountedDkk: 0,
          usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 }, firstTextMs: null, totalMs: 1, toolResults: [],
          run: { runId: input.runId, sent: [], actions: [], wrote: [], looked: [] } };
      },
    });
    expect(sent).toBe(mode === 'continuation' ? 1 : 0);
    expect(ids).toHaveLength(mode === 'continuation' ? 2 : 1);
    expect(new Set(ids).size).toBe(1);
    expect(cleanup).toHaveBeenCalledTimes(mode === 'continuation' ? 0 : 2);
    expect(totals).toHaveBeenCalledWith([ids[0]]);
    expect(report.unresolved).toEqual(mode === 'unknown' ? 'unknown' : { holds: 1, heldDkk: held });
    expect(await proactive.spend.monthTotal(monthKey(morning))).toBe(held);
  });

  it('keeps an unpriced direct rehearsal out of reported spend and charges the cap once', async () => {
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1000));
    const morning = new Date('2026-11-16T06:00:00Z');
    const live = createMemoryEventQueueStore();
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => morning });
    const recorded = vi.spyOn(proactive.spend, 'record');
    const report = await rehearse({
      recorded: [], at: morning, look: true, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, rankingContext: sampleRanking,
      scorer: createFakeScorer(), policies: createMemoryPriorityPolicyStore(), slotStatus: () => slots.status(),
      outcomeStats: since => live.outcomeStats(since), wallClock: () => morning,
      route: { claimable: async () => ({ pin: { route: 'direct', epoch: 5 } }), holds: async () => true },
      brainSelection: () => ({ model: 'pi-deployment', underlyingModel: 'gpt-6.1-terra', effort: 'low' }),
      async wake(input) {
        return {
          ok: true, text: JSON.stringify({ message: 'Invented check-in' }), outcome: 'ok', estimated: false,
          usage: { inputTokens: 1000, cachedTokens: 0, cacheUnknown: true, outputTokens: 100 },
          costDkk: 0, capAccountedDkk: 0.01005, costStatus: 'unverified', firstTextMs: 1, totalMs: 1, toolResults: [],
          run: { runId: input.runId, sent: [], actions: [], wrote: [], looked: [] },
        };
      },
    });
    const format = formatRehearsal(report);
    expect(format).toContain('direct');
    expect(format).toContain('unverified');
    expect(format).toContain('unknown cached');
    expect(format).toContain('0.010050');
    expect(report.wake?.run?.cachedTokens).toBeUndefined();
    expect(recorded).toHaveBeenCalledOnce();
    await proactive.spend.record(recorded.mock.calls[0]![0]);
    expect(await proactive.spend.monthTotal(monthKey(morning))).toBeCloseTo(0.01005, 7);
    expect(await proactive.spend.monthTotal(monthKey(morning), 'reported')).toBe(0);
  });

  it.each(['legacy', 'direct'] as const)('rehearses a scheduled %s look without writing a run row, turn or Chat message', async route => {
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1_000));
    const morning = new Date('2026-11-16T06:00:00Z'); // 07:00 in Copenhagen
    const live = createMemoryEventQueueStore();
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => morning });
    const report = await rehearse({
      recorded: [], at: morning, look: true, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, rankingContext: sampleRanking, scorer: createFakeScorer(),
      policies: createMemoryPriorityPolicyStore(), slotStatus: () => slots.status(), outcomeStats: (since) => live.outcomeStats(since),
      wallClock: () => morning,
      route: { claimable: async () => ({ pin: { route, epoch: 5 } }), holds: async () => true },
      brainSelection: () => ({ model: 'pi-deployment', underlyingModel: 'gpt-6-luna', effort: 'low' }),
      async wake(input): Promise<PiBrainRunResult> {
        expect(input.route).toBe(route);
        expect(input.directSelection?.model).toBe(route === 'direct' ? 'pi-deployment' : undefined);
        return {
          ok: true, text: JSON.stringify({ title: 'Invented title', message: 'Invented check-in' }), outcome: 'ok', estimated: false,
          usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 10 }, costDkk: 0.01, firstTextMs: 1, totalMs: 1, toolResults: [],
          run: { runId: input.runId, sent: [], actions: [], wrote: [], looked: [] },
        };
      },
    });

    expect(report).toMatchObject({ look: '2026-11-16T07:00', tick: 'done', claimed: 0 });
    expect(report.wake).toMatchObject({ activationType: 'scheduled', activationSource: 'timer' });
    expect(report.wake?.body).toContain('Why: a scheduled look or Check now. No new events.');
    // The 07:00 check-in the server would deliver is reported, not delivered.
    expect(report.messages).toEqual([expect.objectContaining({ from: 'look', chat: 'Invented check-in' })]);
    expect(formatRehearsal(report)).toContain('Scheduled look of slot 2026-11-16T07:00');
    expect(await proactive.runs.latest()).toBeNull();
    expect(piStore.messages).toHaveLength(0);
    expect(piStore.turns).toHaveLength(0);
    expect(await proactive.spend.monthTotalOfKind(monthKey(morning), 'rehearsal')).toBeCloseTo(0.01, 8);
    expect(() => parseRehearsalRequest({ look: true })).toThrow('--look needs --at');
    expect(parseRehearsalRequest({ look: true, at: morning.toISOString() })).toMatchObject({ look: true, at: morning });
  });

  it('runs a dry wake through the real MCP door: reads run, writes, paid and on-screen tools are stubbed, message_dan is checked, nothing is delivered', async () => {
    const door = createDoor();
    const owner = door.owner;
    const live = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1_000));
    await live.enqueue({
      source: 'calendar', kind: 'event.moved', dedupeKey: 'invented:1', summary: 'Invented calendar change', occurredAt: minutes(-5),
      detail: { content: 'Invented review moved to Friday' }, signals: { ownerDirect: true },
    }, minutes(-5));
    // Two background events the scorer puts at zero: production protects one (it waited before scoring began), not the other.
    for (const key of ['protected', 'plain']) {
      await live.enqueue({ source: 'news', kind: 'item.new', dedupeKey: `invented:${key}`, summary: `Invented ${key} item`, occurredAt: minutes(-4) }, minutes(-4));
    }
    const recorded = (await live.peekDue(at, 10)).map((event) => ({
      event: event.dedupeKey === 'invented:protected' ? { ...event, priorityProtected: true } : event, processedAt: null, outcome: null,
    }));
    const idOf = (key: string) => recorded.find(({ event }) => event.dedupeKey === key)!.event.id;
    const before = await live.explain({ limit: 10 });
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => at });

    // What the gateway's rehearseBrain does, minus the hosted agent: open a grant whose run carries the rehearsal log, and let a
    // scripted "model" call the door.
    let grantRun: PiBrainRun | undefined;
    const report = await rehearse({
      recorded, at, owner, timeZone: 'Europe/Copenhagen', proactive, piStore,
      scorer: createFakeScorer({ answer: ({ inputs }) => ({
        scores: inputs.map(({ ref }) => ({ ref, score: 0, reasons: ['low_signal' as const] })),
        usage: { model: 'gpt-6-luna', inputTokens: 900, outputTokens: 50 },
      }) }),
      policies: createMemoryPriorityPolicyStore(), wallClock: () => at,
      slotStatus: () => slots.status(), outcomeStats: (since) => live.outcomeStats(since),
      async wake(input, signal): Promise<PiBrainRunResult> {
        const run: PiBrainRun = {
          runId: input.runId, sent: [], wrote: [], looked: [], evidence: [...input.evidence ?? [], deployEvidence], rehearsal: { calls: [], messages: [] },
        };
        grantRun = run;
        const grant = door.registry.open({ ownerObjectId: door.owner, sessionId: '', messageId: '', brain: run, activation: await door.activation(), signal });
        await door.tool('find_tools', { turn: grant.turn, query: 'probe list_projects create_issue search_x pc_clipboard_read message dan' });
        await door.tool('find_tools', { turn: grant.turn, query: 'situation lookup' });
        await door.tool('call_tool', { turn: grant.turn, name: 'list_projects', arguments: {} });
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'create_issue', arguments: { title: 'Invented' } })).toMatchObject({ outcome: 'ok' });
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'search_x', arguments: { query: 'invented topic' } })).toMatchObject({ outcome: 'ok' });
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'pc_clipboard_read', arguments: {} })).toMatchObject({ outcome: 'ok' });
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'situation_lookup', arguments: lookup })).toMatchObject({ outcome: 'ok' });
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: message(deployEvidence) })).toMatchObject({ outcome: 'ok' });
        const invented = { ...deployEvidence, ref: 'github:workflow_run:999', identity: 'github:workflow_run:999' };
        expect(await door.tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: message(invented) })).toMatchObject({ outcome: 'refused' });
        return {
          ok: true, text: 'Told the owner about the deploy.', usage: { inputTokens: 2_000, cachedTokens: 0, outputTokens: 200 }, costDkk: 0.05,
          estimated: false, outcome: 'ok', firstTextMs: 1, totalMs: 2, toolResults: [...grant.results], run, rounds: 4,
        };
      },
    });

    // The copy keeps production's protection: the protected event is not closed below the floor, the plain one is.
    const outcomeOf = (key: string) => report.events.find(({ id }) => id === idOf(key))?.rehearsal;
    expect(outcomeOf('invented:plain')).toBe('below priority floor');
    expect(outcomeOf('invented:protected')).toMatch(/^in the wake/u);

    // The plain read ran; the write, the paid search and the PC read did not. The lookup read its record but stored no authority.
    expect(door.calls).toEqual(['list_projects']);
    expect(door.authorityWrites).toHaveLength(0);
    expect(report.wake?.run).toMatchObject({ ok: true, rounds: 4, costDkk: 0.05, statement: 'Told the owner about the deploy.' });
    expect(report.wake?.run?.calls.map(({ tool, handling, outcome }) => [tool, handling, outcome])).toEqual([
      ['list_projects', 'ran', 'ok'],
      ['create_issue', 'stubbed', 'ok'],
      ['search_x', 'stubbed', 'ok'],
      ['pc_clipboard_read', 'stubbed', 'ok'],
      ['situation_lookup', 'ran', 'ok'],
      ['message_dan', 'message', 'ok'],
      ['message_dan', 'message', 'refused'],
    ]);
    expect(report.wake?.run?.calls[1]?.note).toMatch(/^would have tried to /u);
    expect(report.wake?.run?.calls[2]?.note).toBe('would have searched X for "invented topic" (paid per call)');
    expect(report.wake?.run?.calls[3]?.note).toBe('would have tried to read the clipboard on the PC');
    expect(report.wake?.run?.calls[6]?.note).toContain('does not match');
    expect(grantRun).toMatchObject({ holdCode: 'no_match' });
    expect(report.messages).toEqual([{
      from: 'message_dan', chat: 'The deploy failed.', pushTitle: 'Deploy failed', pushBody: expect.stringContaining('The deploy failed.'),
    }]);
    const text = formatRehearsal(report);
    expect(text).toContain('STUBBED create_issue');
    expect(text).toContain('- Stubbed, not run: create_issue, search_x, pc_clipboard_read. Each told PI "Done."');
    expect(text).toContain('- Ran for real (read-only): list_projects, situation_lookup.');
    expect(text).toContain('exact-repeat check were not applied');
    expect(text).toContain('content="Invented review moved to Friday"');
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

  it('reports that a wake ending held gives its event back, and the notice the server would send once the tries run out, sending nothing', async () => {
    const live = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1_000));
    await live.enqueue({
      source: 'mail', kind: 'message.new', dedupeKey: 'invented:held', summary: 'Inbox new: Invented booking confirmed — Front Desk',
      occurredAt: minutes(-5), signals: { ownerDirect: true },
    }, minutes(-5));
    const recorded = (await live.peekDue(at, 10)).map((event) => ({ event, processedAt: null, outcome: null }));
    const before = await live.explain({ limit: 10 });
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => at });
    const report = await rehearse({
      recorded, at, owner, timeZone: 'Europe/Copenhagen', proactive, piStore, rankingContext: sampleRanking, scorer: createFakeScorer(),
      policies: createMemoryPriorityPolicyStore(), wallClock: () => at,
      slotStatus: () => slots.status(), outcomeStats: (since) => live.outcomeStats(since),
      async wake(input): Promise<PiBrainRunResult> {
        const run: PiBrainRun = {
          runId: input.runId, sent: [], wrote: [], looked: [], outreachHeld: 'missing_evidence', holdCode: 'no_match',
          rehearsal: { calls: [], messages: [] },
        };
        return {
          ok: true, text: 'Held.', usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 }, costDkk: 0, estimated: false, outcome: 'ok',
          firstTextMs: 1, totalMs: 2, toolResults: [{ tool: 'message_dan', outcome: 'refused' }], run,
        } as PiBrainRunResult;
      },
    });
    expect(report.events.map(({ rehearsal }) => rehearsal)).toEqual(['in the wake (#1), would return for another wake: its message was held by no_match']);
    expect(report.messages).toEqual([{
      from: 'held_notice', pushTitle: 'Please check this yourself', pushBody: expect.any(String),
      chat: 'I could not complete my message to you about this mail item, so please look at it yourself: Inbox new: Invented booking confirmed — Front Desk',
    }]);
    expect(formatRehearsal(report)).toContain('Only if the message about these events is still held after 4 tries');
    expect(await live.explain({ limit: 10 })).toEqual(before);
    expect(piStore.messages).toHaveLength(0);
  });

  it('leaves a real wake as it was: the same door runs the write and paid tools, stores the lookup authority and delivers the message', async () => {
    const door = createDoor();
    const run: PiBrainRun = { runId: 'real', sent: [], wrote: [], looked: [], evidence: [deployEvidence] };
    const grant = door.registry.open({
      ownerObjectId: door.owner, sessionId: '', messageId: '', brain: run, activation: await door.activation(), signal: new AbortController().signal,
    });
    await door.tool('find_tools', { turn: grant.turn, query: 'probe create_issue search_x message dan' });
    await door.tool('find_tools', { turn: grant.turn, query: 'situation lookup' });
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'create_issue', arguments: { title: 'Invented' } })).toMatchObject({ outcome: 'ok' });
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'search_x', arguments: { query: 'invented topic' } })).toMatchObject({ outcome: 'ok' });
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'situation_lookup', arguments: lookup })).toMatchObject({ outcome: 'ok' });
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: message(deployEvidence) })).toMatchObject({ outcome: 'ok' });
    expect(door.calls).toEqual(['create_issue', 'search_x']);
    expect(door.authorityWrites).toHaveLength(1);
    expect(door.pushes).toHaveLength(1);
    expect(door.conversations.messages).toHaveLength(door.messagesBefore + 1);
    expect(run.rehearsal).toBeUndefined();
  });

  it('shows a would-be calendar entry, the travel to it and a would-be task with their full arguments, the travel referring to a stand-in event id', async () => {
    const door = createDoor();
    const run: PiBrainRun = { runId: 'rehearsed', sent: [], wrote: [], looked: [], actions: [], evidence: [deployEvidence], rehearsal: { calls: [], messages: [] } };
    const grant = door.registry.open({
      ownerObjectId: door.owner, sessionId: '', messageId: '', brain: run, activation: await door.activation(), signal: new AbortController().signal,
    });
    await door.tool('find_tools', { turn: grant.turn, query: 'probe calendar_create_event calendar_add_travel_buffer vault_task_create' });
    await door.tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const stay = { subject: 'Invented stay', startDate: '2026-11-17', endDate: '2026-11-19', location: 'Invented place', description: 'From the confirmation mail in thread invented-1.' };
    const created = await door.tool('call_tool', { turn: grant.turn, name: 'calendar_create_event', arguments: stay });
    expect(created).toMatchObject({ outcome: 'ok', result: { done: true, eventId: expect.stringMatching(/^rehearsal-event-\d+$/u) } });
    // A block the server refuses in a wake, here one with an unknown end, is refused in the rehearsal too, not stubbed (#2267).
    const placeholder = {
      toEventId: created.result.eventId, summary: 'Travel to Invented stay (30-minute placeholder)', from: 'origin unknown',
      startDateTime: '2026-11-17T14:30:00+01:00', endDateTime: '2026-11-17T15:00:00+01:00',
    };
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'calendar_add_travel_buffer', arguments: placeholder }))
      .toMatchObject({ outcome: 'refused', result: { refused: 'Name both ends.' } });
    const travel = { ...placeholder, summary: 'Travel to Invented stay (estimate)', from: 'Invented Home Town', startDateTime: '2026-11-17T13:00:00+01:00' };
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'calendar_add_travel_buffer', arguments: travel })).toMatchObject({ outcome: 'ok' });
    const task = { text: 'Pay the invented invoice', due: '2026-11-30', notes: 'From the mail in thread invented-2.' };
    expect(await door.tool('call_tool', { turn: grant.turn, name: 'vault_task_create', arguments: task })).toMatchObject({ outcome: 'ok' });
    expect(door.calls).toEqual([]);
    expect(run.rehearsal?.calls.map(({ tool, arguments: args, handling }) => [tool, args, handling])).toEqual([
      ['calendar_create_event', stay, 'stubbed'],
      ['calendar_add_travel_buffer', placeholder, 'ran'],
      ['calendar_add_travel_buffer', travel, 'stubbed'],
      ['vault_task_create', task, 'stubbed'],
    ]);
    // The would-be changes are told as real ones are: in the wake's one message, recorded as covering them, so the end of
    // the wake does not tell them again.
    expect(run.actions?.map(({ confirmation }) => confirmation)).toEqual([
      'I added "Invented stay" to your calendar.',
      'I added "Travel to Invented stay (estimate)" to your calendar.',
      'I added the task "Pay the invented invoice".',
    ]);
    const told = await door.tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: message(deployEvidence) });
    expect(told).toMatchObject({ outcome: 'ok' });
    expect(run.rehearsal?.messages.map(({ text }) => text)).toEqual([
      'The deploy failed.\n\nWhat I changed on my own:\n• I added "Invented stay" to your calendar.\n• I added "Travel to Invented stay (estimate)" to your calendar.\n• I added the task "Pay the invented invoice".',
    ]);
    expect(run.sent[0]?.actionIds).toEqual(run.actions?.map(({ id }) => id));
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

  it('refuses a waking rehearsal when verified PI pricing is unavailable, while still allowing a non-wake rehearsal', async () => {
    const live = createMemoryEventQueueStore();
    const proactive = createMemoryProactiveStore(owner);
    const piStore = createMemoryPiStore(() => at);
    await piStore.writeBrainSwitch(owner, true, at, AbortSignal.timeout(1_000));
    await live.enqueue({
      source: 'factory', kind: 'deploy.failed', dedupeKey: 'rehearsal:pricing:1',
      summary: 'Deploy failed on staging.', occurredAt: minutes(-5),
    }, minutes(-5));
    const recorded = (await live.peekDue(at, 10)).map((event) => ({ event, processedAt: null, outcome: null }));
    const slots = createPiBackgroundSlotService({ queue: live, proactive, now: () => at });
    let wakeCalls = 0;
    const runner = createRehearsalRunner({
      owner, timeZone: 'Europe/Copenhagen', proactive, piStore, rankingContext: sampleRanking, scorer: createFakeScorer(),
      policies: createMemoryPriorityPolicyStore(),
      slotStatus: () => slots.status(),
      outcomeStats: (since) => live.outcomeStats(since),
      load: async () => recorded,
      wakePreflightDkk: () => null,
      wake: async () => {
        wakeCalls += 1;
        throw new Error('should not wake when pricing is unavailable');
      },
    });

    const wakeResult = await runner.run({ ids: [recorded[0]!.event.id], wake: true });
    expect(wakeResult).toEqual({
      status: 'refused',
      text: 'Refused: verified pricing for the active PI model is unavailable.\n',
    });
    expect(wakeCalls).toBe(0);

    const dryRunResult = await runner.run({ ids: [recorded[0]!.event.id], wake: false });
    expect(dryRunResult.status).toBe('done');
    expect(wakeCalls).toBe(0);
  });
});

const deployEvidence = {
  source: 'factory', ref: 'github:workflow_run:42', identity: 'github:workflow_run:42', label: 'Deploy 42',
  observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z',
};
const message = (evidence: typeof deployEvidence) => ({
  text: 'The deploy failed.', title: 'Deploy failed', category: 'status', suggestionScope: 'unknown',
  evidenceSources: ['factory'], evidence: [evidence],
});

const lookup = { source: 'location', ref: 'location:device' };

const doorConfig = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const doorSecret = 'A'.repeat(43);
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

/**
 * The real PI MCP door with the real message_dan and situation tools, over in-memory Chat, push, receipts and situation store, and
 * invented probes under the names of a read, a write, a paid read, a PC read, two calendar writes and a task write.
 */
function createDoor() {
  const calls: string[] = [];
  const probes: JarvisTool[] = ['list_projects', 'create_issue', 'search_x', 'pc_clipboard_read', 'calendar_create_event', 'calendar_add_travel_buffer', 'vault_task_create'].map((name) => ({
    name, description: `Probe ${name}. Keyword: probe.`,
    ...(name === 'search_x' ? { execution: { defaultEffect: 'read' as const } } : {}),
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, query: { type: 'string' } }, additionalProperties: false },
    ...(name.startsWith('calendar_') ? { receipt: {
      intent: () => 'add to your calendar',
      changed: (result: Record<string, unknown>, input: Record<string, unknown>) =>
        result.status === 'completed' ? `I added "${String(input.subject ?? input.summary)}" to your calendar.` : undefined,
    } } : name === 'create_issue' ? { receipt: {
      intent: () => 'create a GitHub issue',
      changed: (result: Record<string, unknown>) => result.ok === true ? 'I created a GitHub issue.' : undefined,
    } } : name === 'vault_task_create' ? { receipt: {
      intent: () => 'create a task',
      changed: (result: Record<string, unknown>, input: Record<string, unknown>) =>
        result.status === 'completed' || result.ok === true ? `I added the task "${String(input.text ?? input.title ?? 'task')}".` : undefined,
    } } : {}),
    ...(name === 'calendar_add_travel_buffer' ? { wakeRefusal: (input: Record<string, unknown>) => /unknown/u.test(String(input.from)) ? 'Name both ends.' : undefined } : {}),
    execute: async () => { calls.push(name); return { ok: true }; },
  }));
  const proactive = createMemoryProactiveStore(doorConfig.auth.ownerObjectId);
  const situationStore = createMemoryPiSituationStore();
  const authorityWrites: unknown[] = [];
  const situation = createPiSituationService({
    owner: doorConfig.auth.ownerObjectId, proactive, now: () => at,
    store: {
      ...situationStore,
      async recordLookupAuthority(...args: Parameters<typeof situationStore.recordLookupAuthority>) {
        authorityWrites.push(args[1]);
        return situationStore.recordLookupAuthority(...args);
      },
    },
    sources: [{
      id: 'location' as const, label: 'Location',
      async read() {
        return {
          source: 'location' as const, state: 'ok' as const, reason: null, observedAt: at.toISOString(),
          facts: [{ ref: 'location:device', identity: 'location:device', kind: 'location', label: 'Invented place', text: 'Coarse location', observedAt: at.toISOString() }],
        };
      },
    }],
  });
  const activation = async () => ({
    id: '00000000-0000-4000-8000-000000000001', type: 'event' as const, source: 'event', slotKey: null, stateRevision: 0, stateHash: null,
    policyRevision: (await situation.read(AbortSignal.timeout(1_000))).policyRevision, staleSources: 0, disabledSources: [],
  });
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
      tools: [
        ...createBrainTools({ registry, comms, proactive, area: createPiArea({ vault: memoryVault() }), now: () => at }),
        ...createSituationTools({ registry, service: situation, now: () => at }),
      ],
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
  return { owner: doorConfig.auth.ownerObjectId, registry, tool, calls, pushes, conversations, receipts, messagesBefore, activation, authorityWrites };
}
