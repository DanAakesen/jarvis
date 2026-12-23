import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WindowsPassageReference } from '@jarvis/contracts';
import { appendToChatDraft } from './conversation-drafts.js';
import { ToolRefusal } from './tool-registry.js';
import { handOffStoppedWindowsPassage } from './windows-passage.js';
import {
  WindowsBrowserChannel, registerWindowsBrowserReceipt, type WindowsBrowserFrame, type WindowsMotionReceipt,
} from './windows-browser.js';
import { linkWindowsStopsToLive, type LiveEffectOutcome, type LiveEffectReport, type LiveWorkName, type WindowsLiveEffects } from './windows-live-effect.js';
import type { WindowsTurnOrigin } from './windows-origin.js';
import { WorkspaceCommandBroker } from './workspace-commands.js';
import { bindLiveGrantStops, liveWorkName, type LiveGrantStops } from '../voice/live-device-stop.js';
import { createLiveTransport, PROPOSED_LIVE_BOUNDS, type LiveGrantedToolCall } from '../voice/live-webrtc.js';
import { VOICE_TOOL_CONTROL_WINDOWS, voiceToolIdentity, type VoiceToolRun, type VoiceToolSettlement } from '../voice/tool-contract.js';

// The channel names each command with randomUUID(), so the test hands it the fixture's ids and the clients' ids are the proof.
const issued = vi.hoisted(() => [] as string[]);
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: () => issued.shift() ?? actual.randomUUID() };
});

interface Motion { tabId: string; motionId: string }
interface Fixture {
  device: {
    workspaceSessionId: string;
    grants: { G1: string; G2: string };
    motions: { M1: Motion & { stopId: string }; M2: Motion };
    local: { D: { url: string }; P120: { text: string } };
  };
  receipts: { stopM1: Array<{ name: string; result: { stoppedPassage?: Record<string, unknown> } }> };
  handoff: { frame: { now: number; request: Record<string, unknown> & { id: string }; receipt: Record<string, unknown> } };
  expected: { references: { page: WindowsPassageReference } };
}
// The same fixture the contracts package, and the Windows and iPhone clients, are tested against.
const fixture = JSON.parse(readFileSync(new URL('../../../../packages/contracts/src/windows-device-receipt.fixtures.json', import.meta.url), 'utf8')) as Fixture;
const { device, expected } = fixture;
const { G1, G2 } = device.grants;
const { M1, M2 } = device.motions;
const session = device.workspaceSessionId;
const owner = 'owner-live-effect';
const running = { acted: true, action: 'scroll', scrollState: 'running' };
const named = fixture.receipts.stopM1.find(entry => entry.name === 'with_passage')!.result.stoppedPassage!;

// The calls Live made: the start of each motion, and a calendar lookup that has no motion at all.
const epoch = 7;
const liveGrant = 'live-grant-1';
const callOf = (callId: string, liveGrantId = liveGrant, at = epoch): LiveWorkName => ({ liveGrantId, epoch: at, callId });
const A = callOf('call_A');
const C = callOf('call_C');
const D = callOf('call_D');
const calendar = callOf('call_calendar');
/** What the host hands to Live for a stop, in Live's own shape: the call's epoch and id and nothing of the grant. */
const stoppedFor = ({ epoch: at, callId }: LiveWorkName, receiptId: string): LiveEffectReport => ({ epoch: at, callId, effect: 'device_stopped', receiptId });

/** What the Windows app posts for a stop: it stopped, on the passage it names against the motion it believes it stopped. */
const receiptFor = (motion: Motion, passage: Record<string, unknown> = {}) =>
  ({ acted: true, action: 'scroll', scrollState: 'stopped', stoppedPassage: { ...named, ...passage, tabId: motion.tabId, motionId: motion.motionId } });

type Sent = WindowsBrowserFrame | { id: string; kind: 'cancel' };
let teardown: Array<() => Promise<unknown> | void> = [];

afterEach(async () => {
  await Promise.all(teardown.map(close => close()));
  teardown = [];
  vi.useRealTimers();
  issued.length = 0;
});

/** Dan's Windows app, the real receipt route, and Live's call names linked to what the app confirms. */
async function world(onReport: (report: LiveEffectReport) => LiveEffectOutcome | void = () => 'recorded', liveGrantId = liveGrant) {
  issued.length = 0;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(fixture.handoff.frame.now);
  const channel = new WindowsBrowserChannel();
  const sent: Sent[] = [];
  const disconnect = channel.connect(owner, session, frame => { sent.push(frame); return true; });
  /** One link per Live grant, as the host makes them: each hears the same channel and keeps only its own grant's motions. */
  const link = (grantId: string, report: (report: LiveEffectReport) => LiveEffectOutcome | void = () => 'recorded') => {
    const reports: LiveEffectReport[] = [];
    const live = linkWindowsStopsToLive(channel, { liveGrantId: grantId }, effect => { reports.push(effect); return report(effect); });
    teardown.push(() => live.close());
    return { live, reports };
  };
  const { live, reports } = link(liveGrantId, onReport);
  const app = Fastify();
  app.decorate('ownerObjectId', owner);
  app.decorate('workspaceCommands', { windowsBrowser: channel } as never);
  app.addHook('onRequest', async request => {
    const identity = request.headers.authorization;
    request.principal = identity ? { objectId: identity, tenantId: 'fixture', displayName: 'Fixture' } : null;
  });
  registerWindowsBrowserReceipt(app);
  teardown.push(() => app.close());

  const answer = (id: string, tabId: string, result: unknown, success = true) =>
    app.inject({ method: 'POST', url: `/now/windows/browser/${id}/receipt`, headers: { authorization: owner }, payload: { sessionId: session, tabId, success, result } });
  const act = (tabId: string, input: Record<string, unknown>, signal: AbortSignal, grant: string, work?: LiveWorkName) =>
    channel.request(owner, session, { kind: 'act', tabId, input: { tabId, snapshotId: `snap-${tabId}`, action: 'scroll', ...input } } as never, signal, grant, work);

  /** The command that starts a continuous scroll, sent and not yet answered by the app. */
  function starting(tabId: string, grant: string, motionId: string, work?: LiveWorkName, signal: AbortSignal = new AbortController().signal) {
    channel.recordSnapshot(owner, session, tabId, grant, { supportsContinuousScroll: true, snapshotId: `snap-${tabId}`, url: device.local.D.url });
    issued.push(motionId);
    return act(tabId, { direction: 'down', mode: 'continuous' }, signal, grant, work);
  }
  /** Live's call starts a continuous scroll under a share and its own start settles: the motion goes on. */
  async function scrolling(tabId: string, grant: string, motionId: string, work?: LiveWorkName, signal?: AbortSignal) {
    const started = starting(tabId, grant, motionId, work, signal);
    expect((await answer(motionId, tabId, running)).statusCode).toBe(204);
    await started;
  }
  /** Dan's tap-stop reaches the app as a command; its receipt is up to the app. */
  function stopping(tabId: string, grant: string, stopId: string) {
    const controller = new AbortController();
    issued.push(stopId);
    const stop = act(tabId, { mode: 'stop' }, controller.signal, grant);
    const outcome = stop.then(() => 'resolved' as const, (error: unknown) => error);
    return { stop, outcome, controller, stopId };
  }
  async function stopped(tabId: string, grant: string, stopId: string, result: unknown) {
    const pending = stopping(tabId, grant, stopId);
    expect((await answer(stopId, tabId, result)).statusCode).toBe(204);
    return pending.stop;
  }
  /** Dan's tap-stop of a Live call's motion, sent by the link of the Live grant that call belongs to, which finds the motion itself. */
  function tapping(by: { stop(owner: string, work: LiveWorkName, signal: AbortSignal): Promise<unknown> }, work: LiveWorkName, stopId: string) {
    const controller = new AbortController();
    issued.push(stopId);
    const stop = by.stop(owner, work, controller.signal);
    issued.length = 0;
    const outcome = stop.then(() => 'resolved' as const, (error: unknown) => error);
    return { stop, outcome, controller, stopId };
  }
  const active = (tabId: string, grant = G1) => channel.scrollState(owner, session, tabId, grant)?.continuousScrollActive;
  return { channel, sent, disconnect, reports, live, link, answer, act, starting, scrolling, stopping, stopped, tapping, active };
}
type World = Awaited<ReturnType<typeof world>>;

const draftBefore = 'To: the organizer\n\nCould you confirm the agenda before Friday?';
const draftAfter = `${draftBefore}\n\n${device.local.P120.text}`;
const frameId = fixture.handoff.frame.request.id;

function draft() {
  const state = { draft: { text: draftBefore, revision: 3 }, writes: 0 };
  const store = {
    readDraft: async () => ({ ...state.draft }),
    writeDraft: async (_owner: string, text: string, expectedRevision: number) => {
      if (expectedRevision !== state.draft.revision) return { applied: false, draft: { ...state.draft } };
      state.draft = { text, revision: expectedRevision + 1 };
      state.writes += 1;
      return { applied: true, draft: { ...state.draft } };
    },
  };
  return { state, store };
}

/** Steering's choice of passage for the draft: the owner's own stop, asked of the app by its id. */
function carryPassage(w: World, who: string, stopId: string, store: ReturnType<typeof draft>['store']) {
  issued.push(frameId);
  const transfer = handOffStoppedWindowsPassage({
    owner: who, stopId, signal: new AbortController().signal, channel: w.channel,
    deliver: (text, permitted) => appendToChatDraft(store, who, text, permitted),
  });
  issued.length = 0;
  return transfer;
}

describe('Live\'s call and the Windows stop receipt that confirms its motion', () => {
  it('stops exactly the intended motion after its start call settled, and leaves the other motion and the lookup alone', async () => {
    const w = await world();
    await w.scrolling(M1.tabId, G1, M1.motionId, A);
    await w.scrolling(M2.tabId, G1, M2.motionId, C);
    expect(w.live.stopTarget(owner, A)).toEqual({ session, tabId: M1.tabId, grant: G1, motionId: M1.motionId });
    expect(w.live.stopTarget(owner, C)).toEqual({ session, tabId: M2.tabId, grant: G1, motionId: M2.motionId });
    // Another owner, another epoch's call of the same name and a lookup that moved nothing name no motion.
    for (const [who, work] of [[owner, calendar], ['someone-else', A], [owner, callOf(A.callId, liveGrant, epoch + 1)]] as const) {
      expect(w.live.stopTarget(who, work)).toBeUndefined();
    }

    const tap = w.tapping(w.live, A, M1.stopId);
    // The stop frame names the tab and the share, never Live's call or grant, and the issued stop confirms nothing yet.
    expect(w.sent.at(-1)).toMatchObject({ id: M1.stopId, kind: 'act', tabId: M1.tabId, grant: G1, input: { action: 'scroll', mode: 'stop' } });
    expect(JSON.stringify(w.sent)).not.toContain(A.callId);
    expect(JSON.stringify(w.sent)).not.toContain(liveGrant);
    expect(w.reports).toEqual([]);
    expect(w.live.stopTarget(owner, A)).toBeDefined();
    expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(204);
    expect(await tap.stop).toMatchObject({ scrollState: 'stopped' });

    expect(w.reports).toEqual([stoppedFor(A, M1.stopId)]);
    expect(w.live.stopTarget(owner, A)).toBeUndefined();
    expect(w.live.stopTarget(owner, C)).toBeDefined();
    expect(w.active(M1.tabId)).toBe(false);
    expect(w.active(M2.tabId)).toBe(true);
    // The id Live got is the stop the owner can name later for its passage.
    expect(w.channel.stoppedPassage(owner, w.reports[0]!.receiptId)).toEqual({ stopId: M1.stopId, grant: G1, reference: expected.references.page });
    // A copy of the receipt, even one for another passage, neither reports again nor rewrites the stop.
    expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1, { digest: 'f'.repeat(32) }))).statusCode).toBe(409);
    expect(w.reports).toHaveLength(1);
    expect(w.channel.stoppedPassage(owner, M1.stopId)?.reference).toEqual(expected.references.page);
  });

  it('stops every motion this grant is still moving at once, and no other grant\'s or unnamed motion', async () => {
    const w = await world();
    const other = w.link('live-grant-2');
    const [theirs, loose, secondStop] = [randomUUID(), randomUUID(), randomUUID()];
    const [theirTab, looseTab] = [`web-${randomUUID()}`, `web-${randomUUID()}`];
    await w.scrolling(M1.tabId, G1, M1.motionId, A);
    await w.scrolling(M2.tabId, G1, M2.motionId, C);
    await w.scrolling(theirTab, G1, theirs, callOf(A.callId, 'live-grant-2'));
    await w.scrolling(looseTab, G1, loose);

    issued.push(M1.stopId, secondStop);
    const all = w.live.stopAll(owner, new AbortController().signal);
    expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(204);
    expect((await w.answer(secondStop, M2.tabId, receiptFor(M2))).statusCode).toBe(204);
    await all;

    expect(w.reports).toEqual([stoppedFor(A, M1.stopId), stoppedFor(C, secondStop)]);
    expect(other.reports).toEqual([]);
    expect([w.active(M1.tabId), w.active(M2.tabId), w.active(theirTab), w.active(looseTab)]).toEqual([false, false, true, true]);
    const commands = w.sent.length;
    await w.live.stopAll(owner, new AbortController().signal);
    expect(w.sent).toHaveLength(commands);
  });

  it('reports the stop of an app that names no passage, and then no passage can be carried', async () => {
    const w = await world();
    await w.scrolling(M1.tabId, G1, M1.motionId, A);
    await w.stopped(M1.tabId, G1, M1.stopId, { acted: true, action: 'scroll', scrollState: 'stopped' });
    expect(w.reports).toEqual([stoppedFor(A, M1.stopId)]);
    expect(w.channel.stoppedPassage(owner, M1.stopId)).toBeUndefined();
  });

  const notProof: Array<{
    name: string;
    run: (w: World, tap: ReturnType<World['stopping']>) => Promise<void> | void;
    resolves: boolean;
    late: boolean;
    motionRemains: boolean;
  }> = [
    { name: 'the app refuses the stop', resolves: false, late: false, motionRemains: true,
      run: async (w, tap) => { expect((await w.answer(tap.stopId, M1.tabId, { reason: 'blocked' }, false)).statusCode).toBe(204); } },
    { name: 'the app says the motion is still running', resolves: true, late: false, motionRemains: true,
      run: async (w, tap) => { expect((await w.answer(tap.stopId, M1.tabId, running)).statusCode).toBe(204); } },
    { name: 'the caller cancels the stop', resolves: false, late: true, motionRemains: true,
      run: (w, tap) => { tap.controller.abort(); expect(w.sent.at(-1)).toEqual({ id: tap.stopId, kind: 'cancel' }); } },
    { name: 'the receipt does not come in time', resolves: false, late: true, motionRemains: true,
      run: async () => { await vi.advanceTimersByTimeAsync(10_001); } },
    { name: 'the app\'s session closes', resolves: false, late: true, motionRemains: false,
      run: w => { w.disconnect(); } },
    { name: 'the share ends first', resolves: false, late: true, motionRemains: false,
      run: w => { w.channel.revokeGrant(G1); } },
  ];
  for (const { name, run, resolves, late, motionRemains } of notProof) {
    it(`reports no stop, and keeps the call unconfirmed, when ${name}`, async () => {
      const w = await world();
      await w.scrolling(M1.tabId, G1, M1.motionId, A);
      const tap = w.stopping(M1.tabId, G1, M1.stopId);
      await run(w, tap);
      expect(w.reports).toEqual([]);
      expect((await tap.outcome) === 'resolved').toBe(resolves);
      // Whatever the app sends afterwards is refused and proves nothing, however well it names the stop.
      if (late) expect((await w.answer(tap.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
      expect(w.reports).toEqual([]);
      expect(w.live.stopTarget(owner, A) !== undefined).toBe(motionRemains);
      if (!motionRemains) return;
      // The motion goes on, so a stop sent again is the one that confirms it, once and under its own id.
      const again = randomUUID();
      await w.stopped(M1.tabId, G1, again, receiptFor(M1));
      expect(w.reports).toEqual([stoppedFor(A, again)]);
    });
  }

  it('never lets a stop for older motion reach the newer motion\'s call, whichever tab the newer motion is on', async () => {
    const w = await world();
    await w.scrolling(M1.tabId, G1, M1.motionId, A);
    const delayed = w.tapping(w.live, A, M1.stopId);
    // The newer motion starts while the older stop is still on its way.
    await w.scrolling(M2.tabId, G1, M2.motionId, C);
    expect(w.live.stopTarget(owner, C)).toMatchObject({ tabId: M2.tabId, motionId: M2.motionId });
    expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(204);
    await delayed.stop;
    expect(w.reports).toEqual([stoppedFor(A, M1.stopId)]);
    expect(w.active(M2.tabId)).toBe(true);
    expect(w.live.stopTarget(owner, C)).toBeDefined();
    // Stopping the newer motion later is its own report, against its own call and its own stop.
    const second = randomUUID();
    await w.stopped(M2.tabId, G1, second, receiptFor(M2));
    expect(w.reports).toEqual([stoppedFor(A, M1.stopId), stoppedFor(C, second)]);
  });

  it('sends no stop for older motion once a newer motion replaced it on the tab, and reports nothing for a receipt that comes for it late', async () => {
    const w = await world();
    await w.scrolling(M1.tabId, G1, M1.motionId, A);
    const delayed = w.stopping(M1.tabId, G1, M1.stopId);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await delayed.outcome).toMatchObject({ outcomeUnknown: true });
    // A newer motion starts on the same tab and share, under another call.
    const newer = { tabId: M1.tabId, motionId: randomUUID() };
    await w.scrolling(newer.tabId, G1, newer.motionId, D);
    expect(w.live.stopTarget(owner, A)).toBeUndefined();
    expect(w.live.stopTarget(owner, D)).toEqual({ session, tabId: M1.tabId, grant: G1, motionId: newer.motionId });
    // A stop for the older call is refused where it would be sent, and nothing reaches the tab the newer motion moves.
    const framesBefore = w.sent.length;
    expect(await w.tapping(w.live, A, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
    expect(w.sent).toHaveLength(framesBefore);
    // The old stop's receipt arrives now: refused, and it moves neither the motion nor a report.
    expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
    expect(w.reports).toEqual([]);
    expect(w.active(M1.tabId)).toBe(true);
    // Dan's stop of the newer motion reports the newer call alone.
    const second = randomUUID();
    await w.stopped(M1.tabId, G1, second, receiptFor(newer));
    expect(w.reports).toEqual([stoppedFor(D, second)]);
    expect(w.live.stopTarget(owner, A)).toBeUndefined();
  });

  it('does not take a receipt that names another motion as the stop of the one the server recorded', async () => {
    const w = await world();
    await w.scrolling(M1.tabId, G1, M1.motionId, A);
    const delayed = w.stopping(M1.tabId, G1, M1.stopId);
    await vi.advanceTimersByTimeAsync(10_001);
    await delayed.outcome;
    const newer = { tabId: M1.tabId, motionId: randomUUID() };
    await w.scrolling(newer.tabId, G1, newer.motionId, D);
    // The app's stop says it stopped, but on the older motion: not proof for the newer call, and not for the older one either.
    const second = randomUUID();
    await w.stopped(M1.tabId, G1, second, receiptFor(M1));
    expect(w.reports).toEqual([]);
    expect(w.channel.stoppedPassage(owner, second)).toBeUndefined();
  });

  it('keeps shares apart: a stop under a later share of the same tab reports only the call that started under it', async () => {
    const w = await world();
    await w.scrolling(M1.tabId, G1, M1.motionId, A);
    w.channel.revokeGrant(G1);
    expect(w.live.stopTarget(owner, A)).toBeUndefined();
    const later = { tabId: M1.tabId, motionId: randomUUID() };
    await w.scrolling(later.tabId, G2, later.motionId, D);
    expect(w.live.stopTarget(owner, D)).toMatchObject({ grant: G2, motionId: later.motionId });
    const second = randomUUID();
    await w.stopped(M1.tabId, G2, second, receiptFor(later));
    expect(w.reports).toEqual([stoppedFor(D, second)]);
  });

  describe('while another tab is replaced again and again, and a lookup that moved nothing runs', () => {
    const replacements = 70;
    const stopWhen = ['before Dan taps stop', 'while the stop is on its way'] as const;
    for (const when of stopWhen) {
      it(`still stops the call's own motion, and reports its accepted receipt once, ${when}`, async () => {
        const w = await world();
        await w.scrolling(M1.tabId, G1, M1.motionId, A);
        const early = when === stopWhen[1] ? w.tapping(w.live, A, M1.stopId) : undefined;
        // Every start replaces the one before it on the same tab, and no terminal report ever comes for any of them.
        for (let index = 0; index < replacements; index += 1) await w.scrolling(M2.tabId, G1, randomUUID(), callOf(`call_B${index}`));

        expect(w.live.stopTarget(owner, A)).toEqual({ session, tabId: M1.tabId, grant: G1, motionId: M1.motionId });
        expect(w.live.stopTarget(owner, callOf(`call_B${replacements - 1}`))).toMatchObject({ tabId: M2.tabId });
        expect(w.live.stopTarget(owner, callOf('call_B0'))).toBeUndefined();
        expect(w.live.stopTarget(owner, calendar)).toBeUndefined();
        const tap = early ?? w.tapping(w.live, A, M1.stopId);
        expect(w.sent.filter(frame => frame.id === M1.stopId)).toHaveLength(1);
        expect(w.reports).toEqual([]);
        expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(204);
        await tap.stop;

        expect(w.reports).toEqual([stoppedFor(A, M1.stopId)]);
        expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
        expect(w.reports).toHaveLength(1);
        expect(w.active(M1.tabId)).toBe(false);
        // The replaced tab's newest motion is untouched and still named.
        expect(w.active(M2.tabId)).toBe(true);
        expect(w.live.stopTarget(owner, callOf(`call_B${replacements - 1}`))).toBeDefined();
      });
    }

    it('keeps one Live grant\'s motion named while another Live grant replaces its own motion on another tab again and again', async () => {
      const w = await world();
      const two = w.link('live-grant-2');
      await w.scrolling(M1.tabId, G1, M1.motionId, A);
      for (let index = 0; index < replacements; index += 1) await w.scrolling(M2.tabId, G1, randomUUID(), callOf(`call_B${index}`, 'live-grant-2'));

      expect(w.live.stopTarget(owner, A)).toEqual({ session, tabId: M1.tabId, grant: G1, motionId: M1.motionId });
      expect(two.live.stopTarget(owner, callOf(`call_B${replacements - 1}`, 'live-grant-2'))).toMatchObject({ tabId: M2.tabId });
      expect(two.live.stopTarget(owner, callOf('call_B0', 'live-grant-2'))).toBeUndefined();
      expect(two.live.stopTarget(owner, callOf(A.callId, 'live-grant-2'))).toBeUndefined();
      expect(w.live.stopTarget(owner, callOf(`call_B${replacements - 1}`, 'live-grant-2'))).toBeUndefined();
      await w.stopped(M1.tabId, G1, M1.stopId, receiptFor(M1));
      expect([w.reports, two.reports]).toEqual([[stoppedFor(A, M1.stopId)], []]);
    });

    it('names no older motion once a start under another share took its tab, and the channel stops listing the older share as moving', async () => {
      const w = await world();
      await w.scrolling(M1.tabId, G1, M1.motionId, A);
      const newer = randomUUID();
      await w.scrolling(M1.tabId, G2, newer, D);
      expect(w.active(M1.tabId, G1)).toBe(false);
      expect(w.active(M1.tabId, G2)).toBe(true);
      expect(w.live.stopTarget(owner, A)).toBeUndefined();
      const before = w.sent.length;
      expect(await w.tapping(w.live, A, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
      expect(w.sent).toHaveLength(before);
      expect(w.live.stopTarget(owner, D)).toEqual({ session, tabId: M1.tabId, grant: G2, motionId: newer });
      expect(w.reports).toEqual([]);
      expect(w.active(M1.tabId, G2)).toBe(true);
      const second = randomUUID();
      await w.stopped(M1.tabId, G2, second, receiptFor({ tabId: M1.tabId, motionId: newer }));
      expect(w.reports).toEqual([stoppedFor(D, second)]);
    });

    for (const when of stopWhen) {
      it(`keeps the call's motion targetable through snapshots of ${replacements} other tabs and shares, and reports its accepted receipt once, ${when}`, async () => {
        const w = await world();
        await w.scrolling(M1.tabId, G1, M1.motionId, A);
        const early = when === stopWhen[1] ? w.tapping(w.live, A, M1.stopId) : undefined;
        for (let index = 0; index < replacements; index += 1) {
          w.channel.recordSnapshot(owner, session, `web-other-${index}`, `grant-other-${index}`, {
            supportsContinuousScroll: true, snapshotId: `snap-other-${index}`, url: device.local.D.url,
          });
        }

        expect(w.live.stopTarget(owner, A)).toEqual({ session, tabId: M1.tabId, grant: G1, motionId: M1.motionId });
        expect(w.active(M1.tabId)).toBe(true);
        expect(w.live.stopTarget(owner, calendar)).toBeUndefined();
        const tap = early ?? w.tapping(w.live, A, M1.stopId);
        expect(w.sent.filter(frame => frame.id === M1.stopId)).toHaveLength(1);
        // Sending the stop is not the device stopping: nothing is reported, and the motion still moves, until the app answers.
        expect(w.reports).toEqual([]);
        expect(w.active(M1.tabId)).toBe(true);
        expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(204);
        await tap.stop;

        expect(w.reports).toEqual([stoppedFor(A, M1.stopId)]);
        expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
        expect(w.reports).toHaveLength(1);
        expect(w.active(M1.tabId)).toBe(false);
      });
    }

    it('keeps every motion that really moves named, though other tabs and shares each started their own', async () => {
      const w = await world();
      await w.scrolling(M1.tabId, G1, M1.motionId, A);
      // The receipt route only takes tab ids shaped like the app's own.
      const otherTab = (index: number) => `web-00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      for (let index = 0; index < replacements; index += 1) {
        await w.scrolling(otherTab(index), `grant-other-${index}`, randomUUID(), callOf(`call_O${index}`));
      }
      expect(w.live.stopTarget(owner, A)).toEqual({ session, tabId: M1.tabId, grant: G1, motionId: M1.motionId });
      expect(w.live.stopTarget(owner, callOf('call_O0'))).toMatchObject({ tabId: otherTab(0), grant: 'grant-other-0' });
      expect(w.live.stopTarget(owner, callOf(`call_O${replacements - 1}`))).toBeDefined();
      await w.stopped(M1.tabId, G1, M1.stopId, receiptFor(M1));
      expect(w.reports).toEqual([stoppedFor(A, M1.stopId)]);
      expect(w.live.stopTarget(owner, callOf('call_O0'))).toBeDefined();
    });

    it('keeps the tab of another session that has the same id apart when a start under another share takes the tab here', async () => {
      const w = await world();
      const sibling = randomUUID();
      teardown.push(w.channel.connect(owner, sibling, frame => { w.sent.push(frame); return true; }));
      const S = callOf('call_S');
      const there = { tabId: M1.tabId, motionId: randomUUID() };
      w.channel.recordSnapshot(owner, sibling, there.tabId, G1, { supportsContinuousScroll: true, snapshotId: `snap-${there.tabId}`, url: device.local.D.url });
      issued.push(there.motionId);
      const siblingStart = w.channel.request(owner, sibling, {
        kind: 'act', tabId: there.tabId, input: { tabId: there.tabId, snapshotId: `snap-${there.tabId}`, action: 'scroll', direction: 'down', mode: 'continuous' },
      } as never, new AbortController().signal, G1, S);
      expect(w.channel.receipt(owner, sibling, there.motionId, there.tabId, true, running)).toBe(true);
      await siblingStart;
      await w.scrolling(M1.tabId, G1, M1.motionId, A);
      const newer = randomUUID();
      await w.scrolling(M1.tabId, G2, newer, D);

      expect(w.live.stopTarget(owner, A)).toBeUndefined();
      expect(w.live.stopTarget(owner, D)).toMatchObject({ session, grant: G2, motionId: newer });
      expect(w.live.stopTarget(owner, S)).toEqual({ session: sibling, tabId: there.tabId, grant: G1, motionId: there.motionId });
      expect(w.channel.scrollState(owner, sibling, there.tabId, G1)?.continuousScrollActive).toBe(true);
      const stopId = randomUUID();
      const tap = w.tapping(w.live, S, stopId);
      expect(w.channel.receipt(owner, sibling, stopId, there.tabId, true, receiptFor(there))).toBe(true);
      await tap.stop;
      expect(w.reports).toEqual([stoppedFor(S, stopId)]);
      expect(w.active(M1.tabId, G2)).toBe(true);
    });

    it('keeps a valid share working across an app reconnect: the motion the old connection lost is never named again, and the next one is stopped and reported once', async () => {
      const w = await world();
      await w.scrolling(M1.tabId, G1, M1.motionId, A);
      w.disconnect();
      expect(w.live.stopTarget(owner, A)).toBeUndefined();
      teardown.push(w.channel.connect(owner, session, frame => { w.sent.push(frame); return true; }));
      const next = randomUUID();
      await w.scrolling(M2.tabId, G1, next, C);
      expect(w.live.stopTarget(owner, A)).toBeUndefined();
      expect(w.live.stopTarget(owner, C)).toEqual({ session, tabId: M2.tabId, grant: G1, motionId: next });
      const second = randomUUID();
      const tap = w.tapping(w.live, C, second);
      expect((await w.answer(second, M2.tabId, receiptFor({ tabId: M2.tabId, motionId: next }))).statusCode).toBe(204);
      await tap.stop;
      expect(w.reports).toEqual([stoppedFor(C, second)]);
    });
  });

  it('ties nothing to a motion Live did not start, or that the app ended itself, and survives a report that fails', async () => {
    const w = await world(() => { throw new Error('Live closed'); });
    // A start without a Live call is a motion with no name: its stop reports nothing and breaks nothing.
    await w.scrolling(M2.tabId, G1, M2.motionId);
    expect(w.live.stopTarget(owner, callOf('call_none'))).toBeUndefined();
    await w.stopped(M2.tabId, G1, randomUUID(), receiptFor(M2));
    expect(w.reports).toEqual([]);

    // The app's own notice that the motion ended, before or after the start receipt, leaves nothing to stop.
    const early = randomUUID();
    w.channel.recordSnapshot(owner, session, M1.tabId, G1, { supportsContinuousScroll: true, snapshotId: `snap-${M1.tabId}`, url: device.local.D.url });
    issued.push(early);
    const starting = w.channel.request(owner, session, {
      kind: 'act', tabId: M1.tabId, input: { tabId: M1.tabId, snapshotId: `snap-${M1.tabId}`, action: 'scroll', direction: 'down', mode: 'continuous' },
    } as never, new AbortController().signal, G1, A);
    expect(w.channel.scrollEnded(owner, session, early, M1.tabId)).toBe(true);
    await w.answer(early, M1.tabId, running);
    await starting;
    expect(w.live.stopTarget(owner, A)).toBeUndefined();
    // Even a later stop receipt that names the ended motion confirms nothing for the call.
    await w.stopped(M1.tabId, G1, randomUUID(), receiptFor({ tabId: M1.tabId, motionId: early }));
    expect(w.reports).toEqual([]);
    const ended = randomUUID();
    await w.scrolling(M1.tabId, G1, ended, D);
    expect(w.live.stopTarget(owner, D)).toBeDefined();
    expect(w.channel.scrollEnded(owner, session, ended, M1.tabId)).toBe(true);
    expect(w.live.stopTarget(owner, D)).toBeUndefined();

    // A Live that throws when told of a stop never changes what the app answered.
    const again = randomUUID();
    await w.scrolling(M1.tabId, G1, again, callOf('call_E'));
    const result = await w.stopped(M1.tabId, G1, M1.stopId, receiptFor({ tabId: M1.tabId, motionId: again }));
    expect(result).toMatchObject({ scrollState: 'stopped' });
    expect(w.reports).toEqual([stoppedFor(callOf('call_E'), M1.stopId)]);
    expect(w.channel.stoppedPassage(owner, M1.stopId)).toBeDefined();
    expect(w.active(M1.tabId)).toBe(false);
  });

  describe('and the passage that stop retained', () => {
    it('is still the one the owner chose for the draft after a newer stop on the tab, and only for the owner who made it', async () => {
      const w = await world();
      await w.scrolling(M1.tabId, G1, M1.motionId, A);
      await w.stopped(M1.tabId, G1, M1.stopId, receiptFor(M1));
      const [reported] = w.reports;
      expect(reported).toEqual(stoppedFor(A, M1.stopId));
      // A newer motion on the same tab stops on another passage, so the newest stop is no longer the one Live reported.
      const newer = { tabId: M1.tabId, motionId: randomUUID(), stopId: randomUUID() };
      await w.scrolling(newer.tabId, G1, newer.motionId, D);
      await w.stopped(newer.tabId, G1, newer.stopId, receiptFor(newer, { anchor: { id: 'P200' }, digest: 'b'.repeat(32) }));
      expect(w.reports.map(({ callId }) => callId)).toEqual([A.callId, D.callId]);
      expect(w.channel.latestStoppedPassage(owner, session, M1.tabId, G1)?.stopId).toBe(newer.stopId);

      const { state, store } = draft();
      const carry = (who: string, stopId: string) => carryPassage(w, who, stopId, store);
      const asked = () => w.sent.filter(({ kind }) => kind === 'passage');
      // Nobody else, and no stop Live never heard of, reaches the app or the draft.
      for (const [who, stopId] of [['someone-else', reported!.receiptId], [owner, randomUUID()]] as const) {
        expect(await carry(who, stopId)).toEqual({ status: 'unavailable', offerReshare: true });
      }
      expect(asked()).toEqual([]);
      expect(state.writes).toBe(0);

      const transfer = carry(owner, reported!.receiptId);
      // The app is asked about the stop Live reported, under the share it was made under, and not about the newest one.
      expect(asked()).toEqual([fixture.handoff.frame.request]);
      expect((await w.answer(frameId, M1.tabId, (fixture.handoff.frame.receipt as { result: unknown }).result)).statusCode).toBe(204);
      expect(await transfer).toEqual({ status: 'delivered', from: 'windows' });
      expect(state.draft).toEqual({ text: draftAfter, revision: 4 });
    });

    it('is gone with a stop that was never confirmed, so a draft is never filled for a motion that may still run', async () => {
      const w = await world();
      await w.scrolling(M1.tabId, G1, M1.motionId, A);
      const delayed = w.stopping(M1.tabId, G1, M1.stopId);
      await vi.advanceTimersByTimeAsync(10_001);
      await delayed.outcome;
      await w.answer(M1.stopId, M1.tabId, receiptFor(M1));
      const { state, store } = draft();
      issued.push(frameId);
      const result = await handOffStoppedWindowsPassage({
        owner, stopId: M1.stopId, signal: new AbortController().signal, channel: w.channel,
        deliver: (text, permitted) => appendToChatDraft(store, owner, text, permitted),
      });
      issued.length = 0;
      expect(result).toEqual({ status: 'unavailable', offerReshare: true });
      expect(w.sent.filter(({ kind }) => kind === 'passage')).toEqual([]);
      expect(state.writes).toBe(0);
    });
  });
});

describe('two Live grants of one owner that name their calls alike', () => {
  const other = 'live-grant-2';
  const mine = callOf('call_same');
  const theirs = callOf('call_same', other);

  it('never lets one grant\'s link see, stop or report another grant\'s motion, though epoch and call id are identical', async () => {
    const w = await world();
    const two = w.link(other);
    await w.scrolling(M1.tabId, G1, M1.motionId, mine);
    await w.scrolling(M2.tabId, G1, M2.motionId, theirs);
    expect(w.live.stopTarget(owner, mine)).toMatchObject({ tabId: M1.tabId, motionId: M1.motionId });
    expect(two.live.stopTarget(owner, theirs)).toMatchObject({ tabId: M2.tabId, motionId: M2.motionId });
    // Each link names only its own grant's motion, and a name of the other grant finds nothing and controls nothing.
    expect(w.live.stopTarget(owner, theirs)).toBeUndefined();
    expect(two.live.stopTarget(owner, mine)).toBeUndefined();
    const before = w.sent.length;
    expect(await w.tapping(two.live, mine, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
    expect(await w.tapping(w.live, theirs, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
    expect(w.sent).toHaveLength(before);

    const tap = w.tapping(w.live, mine, M1.stopId);
    expect(w.sent.at(-1)).toMatchObject({ id: M1.stopId, tabId: M1.tabId, grant: G1, input: { mode: 'stop' } });
    expect(JSON.stringify(w.sent)).not.toMatch(/call_same|live-grant/);
    expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(204);
    await tap.stop;
    // The receipt reaches the grant that issued the stop, under that stop, and the other grant hears nothing and keeps its motion.
    expect(w.reports).toEqual([stoppedFor(mine, M1.stopId)]);
    expect(two.reports).toEqual([]);
    expect(w.active(M2.tabId)).toBe(true);
    expect(two.live.stopTarget(owner, theirs)).toBeDefined();
  });

  it('refuses the older grant\'s stop once the other grant\'s newer motion took its tab, and reports a late receipt to no one', async () => {
    const w = await world();
    const two = w.link(other);
    await w.scrolling(M1.tabId, G1, M1.motionId, mine);
    const delayed = w.tapping(w.live, mine, M1.stopId);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await delayed.outcome).toMatchObject({ outcomeUnknown: true });
    // The other grant starts motion on the same tab and share, under a call named just like the first grant's.
    const newer = randomUUID();
    await w.scrolling(M1.tabId, G1, newer, theirs);
    expect(w.live.stopTarget(owner, mine)).toBeUndefined();
    const before = w.sent.length;
    expect(await w.tapping(w.live, mine, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
    expect(w.sent).toHaveLength(before);
    expect((await w.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
    expect(w.reports).toEqual([]);
    expect(two.reports).toEqual([]);
    expect(w.active(M1.tabId)).toBe(true);

    // Only the grant that owns the newer motion can stop it, and only it hears of it.
    const second = randomUUID();
    const tap = w.tapping(two.live, theirs, second);
    expect((await w.answer(second, M1.tabId, receiptFor({ tabId: M1.tabId, motionId: newer }))).statusCode).toBe(204);
    await tap.stop;
    expect(two.reports).toEqual([stoppedFor(theirs, second)]);
    expect(w.reports).toEqual([]);
    expect(w.active(M1.tabId)).toBe(false);
  });

  it('hears nothing for a grant that was revoked or replaced, keeps the passage it stopped for the draft, and leaves the other grant working', async () => {
    const w = await world();
    const two = w.link(other);
    await w.scrolling(M1.tabId, G1, M1.motionId, mine);
    await w.scrolling(M2.tabId, G1, M2.motionId, theirs);
    // The first grant is replaced: the host closes its link and links the new grant, whose calls start over at the same epoch and ids.
    w.live.close();
    const replacement = w.link('live-grant-3');
    for (const name of [mine, callOf('call_same', 'live-grant-3')]) {
      expect(w.live.stopTarget(owner, name)).toBeUndefined();
      expect(replacement.live.stopTarget(owner, name)).toBeUndefined();
      expect(await w.tapping(replacement.live, name, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
    }

    // Dan stops the motion on the device anyway: it stops, no grant is told, and its passage is still the draft's for that stop.
    await w.stopped(M1.tabId, G1, M1.stopId, receiptFor(M1));
    expect(w.active(M1.tabId)).toBe(false);
    expect([w.reports, replacement.reports, two.reports]).toEqual([[], [], []]);
    const { state, store } = draft();
    const transfer = carryPassage(w, owner, M1.stopId, store);
    expect((await w.answer(frameId, M1.tabId, (fixture.handoff.frame.receipt as { result: unknown }).result)).statusCode).toBe(204);
    expect(await transfer).toEqual({ status: 'delivered', from: 'windows' });
    expect(state.draft).toEqual({ text: draftAfter, revision: 4 });

    // The other grant's motion and its link are untouched, and it reports its own stop.
    expect(w.active(M2.tabId)).toBe(true);
    const second = randomUUID();
    const tap = w.tapping(two.live, theirs, second);
    expect((await w.answer(second, M2.tabId, receiptFor(M2))).statusCode).toBe(204);
    await tap.stop;
    expect(two.reports).toEqual([stoppedFor(theirs, second)]);
    expect(w.reports).toEqual([]);
  });

  const ended: Array<{ because: string; end: (w: World) => Promise<unknown> | void }> = [
    { because: 'a newer start took its tab', end: w => w.scrolling(M1.tabId, G1, randomUUID(), D) },
    { because: 'a stop already stopped it', end: w => w.stopped(M1.tabId, G1, M1.stopId, receiptFor(M1)) },
    { because: 'its share was revoked', end: w => { w.channel.revokeGrant(G1); } },
    { because: 'the app said it ended itself', end: w => { w.channel.scrollEnded(owner, session, M1.motionId, M1.tabId); } },
  ];
  for (const { because, end } of ended) {
    it(`checks the motion again at the moment of sending: a stop resolved before ${because} is refused and sends nothing`, async () => {
      const w = await world();
      await w.scrolling(M1.tabId, G1, M1.motionId, mine);
      const target = w.live.stopTarget(owner, mine)!;
      await end(w);
      const before = w.sent.length;
      await expect(w.channel.stopMotion(owner, target, new AbortController().signal)).rejects.toBeInstanceOf(ToolRefusal);
      expect(w.sent).toHaveLength(before);
    });
  }
});

describe('what the link remembers', () => {
  const channelStub = () => {
    const listeners = new Set<(receipt: WindowsMotionReceipt) => void>();
    // The motions the app ended without any receipt the link could hear.
    const ended = new Set<string>();
    const channel = {
      observeMotions: (listener: (receipt: WindowsMotionReceipt) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      isMotionRunning: (_owner: string, _session: string, _tabId: string, _grant: string, motionId: string) => !ended.has(motionId),
      stopMotion: async () => undefined,
    };
    const emit = (receipt: WindowsMotionReceipt) => { for (const listener of listeners) listener(receipt); };
    return { channel, listeners, emit, ended };
  };
  const startOf = (work: LiveWorkName | undefined) => ({
    owner, session, grant: G1, tabId: `web-${randomUUID()}`, motionId: randomUUID(), ...(work ? { work } : {}),
  });
  const stopOf = (motion: { tabId: string; motionId: string }, stopId = randomUUID()): WindowsMotionReceipt => ({
    kind: 'stopped', owner, session, grant: G1, tabId: motion.tabId, motionId: motion.motionId, stopId,
  });

  it('has no count limit: every motion the channel still runs stays named, and nothing once closed', () => {
    const { channel, listeners, emit } = channelStub();
    const reports: LiveEffectReport[] = [];
    const link = linkWindowsStopsToLive(channel, { liveGrantId: liveGrant }, report => { reports.push(report); });
    const motions = Array.from({ length: 65 }, (_, index) => startOf(callOf(`call_${index}`)));
    for (const motion of motions) emit({ kind: 'started', ...motion });

    for (const motion of motions) expect(link.stopTarget(owner, motion.work!)).toMatchObject({ motionId: motion.motionId });
    const stopId = randomUUID();
    emit(stopOf(motions[0]!, stopId));
    expect(reports).toEqual([stoppedFor(callOf('call_0'), stopId)]);
    expect(link.stopTarget(owner, motions[0]!.work!)).toBeUndefined();
    expect(link.stopTarget(owner, motions[64]!.work!)).toBeDefined();
    emit(stopOf(motions[0]!));
    expect(reports).toHaveLength(1);

    link.close();
    expect(listeners.size).toBe(0);
    expect(link.stopTarget(owner, motions[2]!.work!)).toBeUndefined();
  });

  it('lets a start by anyone take its tab from the older motion, and drops a motion the channel stopped listing at the next receipt for good', () => {
    const { channel, emit, ended } = channelStub();
    const reports: LiveEffectReport[] = [];
    const link = linkWindowsStopsToLive(channel, { liveGrantId: liveGrant }, report => { reports.push(report); });
    const tab = `web-${randomUUID()}`;
    const onTab = (work: LiveWorkName | undefined) => ({ ...startOf(work), tabId: tab });
    const first = onTab(callOf('call_first'));
    emit({ kind: 'started', ...first });
    expect(link.stopTarget(owner, first.work!)).toBeDefined();
    // Another Live grant's start, then a start with no Live call at all, each take the tab although the channel still runs every motion.
    emit({ kind: 'started', ...onTab(callOf('call_other', 'live-grant-2')) });
    expect(link.stopTarget(owner, first.work!)).toBeUndefined();
    const second = onTab(callOf('call_second'));
    emit({ kind: 'started', ...second });
    expect(link.stopTarget(owner, second.work!)).toBeDefined();
    emit({ kind: 'started', ...onTab(undefined) });
    expect(link.stopTarget(owner, second.work!)).toBeUndefined();
    emit(stopOf(first));
    emit(stopOf(second));
    expect(reports).toEqual([]);

    // A motion the app ended on its own is named no more, and stays gone if the channel were to list it again.
    const gone = startOf(callOf('call_gone'));
    const kept = startOf(callOf('call_kept'));
    emit({ kind: 'started', ...gone });
    emit({ kind: 'started', ...kept });
    ended.add(gone.motionId);
    expect(link.stopTarget(owner, gone.work!)).toBeUndefined();
    emit({ kind: 'started', ...startOf(callOf('call_next')) });
    ended.delete(gone.motionId);
    expect(link.stopTarget(owner, gone.work!)).toBeUndefined();
    expect(link.stopTarget(owner, kept.work!)).toBeDefined();
    emit(stopOf(gone));
    expect(reports).toEqual([]);
  });

  it('keeps no motion that carries another Live grant, or no grant at all, and answers no other grant\'s call', () => {
    const { channel, emit } = channelStub();
    const reports: LiveEffectReport[] = [];
    const link = linkWindowsStopsToLive(channel, { liveGrantId: liveGrant }, report => { reports.push(report); });
    const ours = startOf(callOf('call_same'));
    const theirs = startOf(callOf('call_same', 'live-grant-2'));
    const bare = startOf(undefined);
    for (const motion of [ours, theirs, bare]) emit({ kind: 'started', ...motion });

    expect(link.stopTarget(owner, callOf('call_same'))).toMatchObject({ motionId: ours.motionId });
    // The same epoch and call id under another grant name the other grant's motion, which this link never held.
    expect(link.stopTarget(owner, callOf('call_same', 'live-grant-2'))).toBeUndefined();
    for (const motion of [theirs, bare]) emit(stopOf(motion));
    expect(reports).toEqual([]);
  });
});

describe('the call name that travels from the host with the command', () => {
  it('links a motion started under a Live call to its stop through the broker, and a start without a call name to nothing', async () => {
    issued.length = 0;
    const broker = new WorkspaceCommandBroker();
    teardown.push(() => broker.dispose());
    const clientId = randomUUID();
    const connection: { sessionId: string } = broker.connect(owner, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) setImmediate(() => broker.acknowledge(owner, connection.sessionId, data.command.commandId, true));
      return true;
    }, false, clientId);
    broker.updateSnapshot(owner, connection.sessionId, {
      device: { kind: 'desktop' }, windows: [{ viewId: M1.tabId, title: 'Docs' }, { viewId: M2.tabId, title: 'Mail' }], contextPanelOpen: false,
    }, clientId);
    const frames: Sent[] = [];
    broker.windowsBrowser.connect(owner, connection.sessionId, frame => { frames.push(frame); return true; });
    const reports: LiveEffectReport[] = [];
    const link = linkWindowsStopsToLive(broker.windowsBrowser, { liveGrantId: liveGrant }, report => { reports.push(report); });
    teardown.push(() => link.close());

    const origin = (tabId: string, liveWork?: LiveWorkName): WindowsTurnOrigin =>
      ({ ownerId: owner, clientId, surface: 'browser', tabId, grant: G1, ...(liveWork ? { liveWork } : {}) });
    const command = (tabId: string, input: Record<string, unknown>, liveWork?: LiveWorkName) => {
      const from = origin(tabId, liveWork);
      broker.recordWindowsBrowserSnapshot(from, tabId, { snapshotId: `snap-${tabId}`, url: device.local.D.url, supportsContinuousScroll: true });
      return broker.requestWindowsBrowser(from, { kind: 'act', tabId, input: { tabId, snapshotId: `snap-${tabId}`, action: 'scroll', ...input } } as never, new AbortController().signal);
    };
    const receipt = (id: string, tabId: string, result: unknown) => broker.windowsBrowser.receipt(owner, connection.sessionId, id, tabId, true, result);

    issued.push(M1.motionId);
    const startA = command(M1.tabId, { direction: 'down', mode: 'continuous' }, A);
    expect(receipt(M1.motionId, M1.tabId, running)).toBe(true);
    await startA;
    issued.push(M2.motionId);
    const startNamed = command(M2.tabId, { direction: 'down', mode: 'continuous' });
    expect(receipt(M2.motionId, M2.tabId, running)).toBe(true);
    await startNamed;
    expect(link.stopTarget(owner, A)).toEqual({ session: connection.sessionId, tabId: M1.tabId, grant: G1, motionId: M1.motionId });

    const stopId = randomUUID();
    issued.push(stopId);
    const stopOne = command(M1.tabId, { mode: 'stop' });
    expect(receipt(stopId, M1.tabId, receiptFor(M1))).toBe(true);
    await stopOne;
    const other = randomUUID();
    issued.push(other);
    const stopTwo = command(M2.tabId, { mode: 'stop' });
    expect(receipt(other, M2.tabId, receiptFor(M2))).toBe(true);
    await stopTwo;
    expect(reports).toEqual([stoppedFor(A, stopId)]);
    expect(frames.some(frame => JSON.stringify(frame).includes(A.callId) || JSON.stringify(frame).includes(liveGrant))).toBe(false);
  });
});

/*
 * Live's own transport (voice/live-webrtc.ts, the broker) with the real Windows channel behind its executor, and the host's own binding
 * of one Live grant to its stop link (voice/live-device-stop.ts: `liveWorkName` for the stamp, `bindLiveGrantStops` for the link): Live's
 * call, its ledger and its `reportEffect` on one side, the stop receipt of Dan's app on the other. The Foundry session and sideband are
 * stood in for, as in Live's own tests; nothing here calls a model, a network or a paid service.
 */
type Frame = Record<string, unknown>;
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const until = async (done: () => boolean) => {
  for (let turn = 0; turn < 200 && !done(); turn += 1) await nextTurn();
  expect(done()).toBe(true);
};
const audioOffer = `${['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel'].join('\r\n')}\r\n`;

/** Live's call for one tool: the delegation Foundry created, the function call it made and the end of its response. */
const callEvents = (delegationId: string, callId: string, tool: string): Frame[] => [
  { type: 'session.delegation.created', delegation: { id: delegationId, type: 'delegation', target: 'responses', response_id: `resp_${delegationId}` } },
  {
    type: 'response.event', delegation_id: delegationId,
    event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name: tool, arguments: JSON.stringify({ request: 'the model’s paraphrase' }) } },
  },
  { type: 'response.event', delegation_id: delegationId, event: { type: 'response.completed' } },
];

/**
 * Live's transport, its executor driving the real channel, and its effect reports answered by the transport itself. Each transport is one
 * Live grant (`index` 1 or 2) with its own link and ledger; a second one built on the first one's `shared` world is a second grant of the
 * same owner on the same channel, so the same epoch and call id can exist in both.
 */
async function liveWorld(options: { index?: 1 | 2; shared?: World; stamp?: (call: LiveGrantedToolCall) => LiveWorkName | undefined } = {}) {
  const index = options.index ?? 1;
  const grantId = `grant-${index}`;
  const jarvisSessionId = `js-${index}`;
  const w = options.shared ?? await world();
  const toDevice: Frame[] = [];
  const links: Array<{ emit(event: Frame): void }> = [];
  const plans = new Map<string, (run: VoiceToolRun) => Promise<VoiceToolSettlement>>();
  const releases = new Map<string, () => void>();
  // The host's stamp: the call that may move the device is named by liveWorkName, exactly as the transport hands the call over.
  const stamp = options.stamp ?? ((call: LiveGrantedToolCall) => (call.tool === VOICE_TOOL_CONTROL_WINDOWS ? liveWorkName(call) : undefined));
  /** The name the executor's request carries, as the transport let it through: absent when the stamp was missing or named another call. */
  const callName = (run: VoiceToolRun): LiveWorkName | undefined => run.request.windowsOrigin?.liveWork;
  const output = (run: VoiceToolRun, answer: string): VoiceToolSettlement =>
    ({ kind: 'output', identity: voiceToolIdentity(run.request), output: { ok: true, answer }, visualAnswer: false });
  const hold = (run: VoiceToolRun) => new Promise<void>(resolve => releases.set(run.request.callId, resolve));

  const transport = createLiveTransport({
    grant: { jarvisSessionId, grantId, origin: 'windows', deviceInstanceId: `device-${index}`, video: [] },
    session: { create: async request => ({ sessionId: `fs-${index}`, sdpAnswer: request.sdpOffer }) },
    sideband: {
      attach: async (_sessionId, handlers) => {
        const link = { send: () => {}, close: () => {}, emit: (event: Frame) => handlers.event(event) };
        links.push(link);
        return link;
      },
    },
    clock: { now: () => 0, after: () => () => {} },
    bounds: { ...PROPOSED_LIVE_BOUNDS },
    sessionConfig: grant => ({ model: 'deployment-1', instructions: 'server-authored', origin: grant.origin }),
    client: frame => { toDevice.push(frame); },
    executor: {
      execute(run) {
        run.dispatched();
        const plan = plans.get(run.request.callId);
        return plan ? plan(run) : Promise.reject(new Error(`no plan for ${run.request.callId}`));
      },
    },
    resolveOwnerWords: call => {
      const liveWork = stamp(call);
      return {
        kind: 'final',
        words: {
          turnId: `turn-${call.identity.callId}`, text: 'Dan’s own words', messageId: `message-${call.identity.callId}`, sessionId: 'session-1', carPlay: false, typed: false,
          windowsOrigin: { clientId: 'client-live', ownerId: owner, surface: 'browser', ...(liveWork ? { liveWork } : {}) },
        },
      };
    },
    stopRunningWork: () => {},
    shareDependents: () => [],
  });
  expect((await transport.connect({ sdp: audioOffer })).status).toBe('ready');

  // The host's own binding of this Live grant to its stop link. `reports` is what reached this grant's transport, `outcomes` its answers.
  const reports: LiveEffectReport[] = [];
  const outcomes: LiveEffectOutcome[] = [];
  const raw: { link?: WindowsLiveEffects } = {};
  const stops: LiveGrantStops = bindLiveGrantStops({
    transport,
    link: (binding, report) => {
      raw.link = linkWindowsStopsToLive(w.channel, binding, report);
      return raw.link;
    },
    onReport: (effect, outcome) => { reports.push(effect); outcomes.push(outcome); },
  });
  teardown.push(() => stops.close());
  const live = raw.link!;
  expect(stops.liveGrantId).toBe(grantId);

  const name = (callId: string): LiveWorkName => ({ liveGrantId: grantId, epoch: transport.snapshot().epoch!, callId });
  const feed = (delegationId: string, callId: string, tool: 'control_windows' | 'ask_jarvis') => { for (const event of callEvents(delegationId, callId, tool)) links.at(-1)!.emit(event); };
  const stop = (target: Frame) =>
    transport.fromClient({ jarvisSessionId, grantId, epoch: transport.snapshot().epoch, type: 'jarvis.live.stop', target });
  const ledger = (callId: string) => transport.snapshot().ledger.find(entry => entry.callId === callId);
  const effectFrames = () => toDevice.filter(frame => frame.type === 'jarvis.live.work.effect');
  /** Live's call that starts a continuous scroll; with `keepOpen` the call has not settled when the motion is already running. */
  const startsMotion = (tabId: string, motionId: string, keepOpen = false) => async (run: VoiceToolRun) => {
    await w.scrolling(tabId, G1, motionId, callName(run), run.signal);
    if (keepOpen) await hold(run);
    return output(run, 'Scrolling');
  };
  /** Steering carries the passage the stop retained, by the id Live was given, to the draft. */
  async function carryToDraft(stopId: string) {
    const { state, store } = draft();
    const transfer = carryPassage(w, owner, stopId, store);
    expect((await w.answer(frameId, M1.tabId, (fixture.handoff.frame.receipt as { result: unknown }).result)).statusCode).toBe(204);
    expect(await transfer).toEqual({ status: 'delivered', from: 'windows' });
    expect(state.draft).toEqual({ text: draftAfter, revision: 4 });
  }
  /** Dan's tap-stop of a call's motion through this grant's binding, answered by the app's receipt for it. */
  async function tapStop(work: LiveWorkName, stopId: string, motion: Motion) {
    const tap = w.tapping(stops, work, stopId);
    expect((await w.answer(stopId, motion.tabId, receiptFor(motion))).statusCode).toBe(204);
    return tap.stop;
  }
  return { ...w, live, stops, reports, transport, outcomes, plans, releases, hold, output, callName, name, feed, stop, ledger, effectFrames, startsMotion, tapStop, carryToDraft };
}

describe('Live\'s own transport and ledger, the host\'s binding of one Live grant, and the Windows stop receipt, in one process', () => {
  it('Dan\'s tap-stop of a start that already settled is recorded once in Live\'s ledger as device_stopped under the stop id, while the lookup goes on', async () => {
    const r = await liveWorld();
    r.plans.set('call_start', r.startsMotion(M1.tabId, M1.motionId));
    r.plans.set('call_lookup', async run => { await r.hold(run); return r.output(run, 'Two meetings today'); });
    r.feed('d_start', 'call_start', 'control_windows');
    r.feed('d_lookup', 'call_lookup', 'ask_jarvis');
    await until(() => r.ledger('call_start')?.outcome === 'answered' && r.active(M1.tabId) === true);
    expect(r.ledger('call_lookup')).toMatchObject({ outcome: 'running' });

    // Live's own stop of the settled start answers nothing_running: that is not a stopped motion, and the motion and the lookup go on.
    expect(r.stop({ kind: 'work', delegationId: 'd_start' })).toEqual({ status: 'nothing_running' });
    expect(r.active(M1.tabId)).toBe(true);
    expect(r.ledger('call_lookup')).toMatchObject({ outcome: 'running' });
    expect(r.effectFrames()).toEqual([]);

    // The host stops the motion the call started, and only that one, and the app's receipt names it.
    const start = r.name('call_start');
    expect(r.live.stopTarget(owner, start)).toEqual({ session, tabId: M1.tabId, grant: G1, motionId: M1.motionId });
    await r.tapStop(start, M1.stopId, M1);
    expect(r.active(M1.tabId)).toBe(false);
    // Live records the stop of the settled call, once, under the stop's id.
    expect(r.reports).toEqual([stoppedFor(start, M1.stopId)]);
    expect(r.outcomes).toEqual(['recorded']);
    expect(r.effectFrames()).toEqual([{
      type: 'jarvis.live.work.effect', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: start.epoch,
      delegationId: 'd_start', callId: 'call_start', effect: 'device_stopped', receiptId: M1.stopId,
    }]);
    expect(r.ledger('call_start')).toMatchObject({ outcome: 'answered', effect: 'device_stopped' });
    // A copy of the receipt changes nothing, in Live or on the app.
    expect((await r.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
    expect(r.outcomes).toEqual(['recorded']);
    expect(r.effectFrames()).toHaveLength(1);

    // The lookup was never touched, the id Live got selects the passage for the draft, and the lookup answers afterwards.
    expect(r.ledger('call_lookup')).toMatchObject({ outcome: 'running' });
    await r.carryToDraft(String(r.effectFrames()[0]!.receiptId));
    r.releases.get('call_lookup')!();
    await until(() => r.ledger('call_lookup')?.outcome === 'answered');
    expect(r.effectFrames()).toHaveLength(1);
  });

  it('a stop of a start still in flight, then the app\'s receipt for that motion, is recorded once as device_stopped under the stop id, and the other motion and the lookup go on', async () => {
    const r = await liveWorld();
    r.plans.set('call_start', r.startsMotion(M1.tabId, M1.motionId, true));
    r.plans.set('call_other', r.startsMotion(M2.tabId, M2.motionId));
    r.plans.set('call_lookup', async run => { await r.hold(run); return r.output(run, 'Two meetings today'); });
    r.feed('d_start', 'call_start', 'control_windows');
    r.feed('d_other', 'call_other', 'control_windows');
    r.feed('d_lookup', 'call_lookup', 'ask_jarvis');
    await until(() => r.active(M1.tabId) === true && r.active(M2.tabId) === true && r.ledger('call_other')?.outcome === 'answered');
    expect(r.ledger('call_start')).toMatchObject({ outcome: 'running' });

    const start = r.name('call_start');
    expect(r.stop({ kind: 'work', delegationId: 'd_start' })).toMatchObject({
      status: 'applied', stoppedCallIds: ['call_start'], receipt: { calls: [{ epoch: start.epoch, callId: 'call_start', tool: 'control_windows', effect: 'unconfirmed' }] },
    });
    // Live's stop is the server giving up its wait: the motion runs on, nothing was cancelled on the device and nothing says it stopped.
    expect(r.active(M1.tabId)).toBe(true);
    expect(r.sent.filter(({ kind }) => kind === 'cancel')).toEqual([]);
    expect(r.effectFrames()).toEqual([]);

    const target = r.live.stopTarget(owner, start)!;
    expect(target.motionId).toBe(M1.motionId);
    await r.tapStop(start, M1.stopId, M1);
    expect(r.outcomes).toEqual(['recorded']);
    expect(r.effectFrames()).toEqual([{
      type: 'jarvis.live.work.effect', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: start.epoch,
      delegationId: 'd_start', callId: 'call_start', effect: 'device_stopped', receiptId: M1.stopId,
    }]);
    expect(r.ledger('call_start')).toMatchObject({ effect: 'device_stopped' });
    // A copy of the receipt changes nothing, in Live or on the app.
    expect((await r.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
    expect(r.outcomes).toEqual(['recorded']);

    // The other motion and the lookup were not touched, and the id Live got selects the passage for the draft.
    expect(r.active(M2.tabId)).toBe(true);
    expect(r.live.stopTarget(owner, r.name('call_other'))).toEqual({ session, tabId: M2.tabId, grant: G1, motionId: M2.motionId });
    expect(r.ledger('call_lookup')).toMatchObject({ outcome: 'running' });
    await r.carryToDraft(String(r.effectFrames()[0]!.receiptId));
    r.releases.get('call_lookup')!();
    await until(() => r.ledger('call_lookup')?.outcome === 'answered');
    // The start's own call finishing later neither repeats the effect nor erases it.
    r.releases.get('call_start')!();
    await nextTurn();
    await nextTurn();
    expect(r.effectFrames()).toHaveLength(1);
    expect(r.ledger('call_start')).toMatchObject({ effect: 'device_stopped' });
    expect(r.outcomes).toEqual(['recorded']);
  });

  it('a delayed stop of an older start sends no stop to a tab a newer motion now moves, and Live is never told the older motion stopped', async () => {
    const r = await liveWorld();
    const newer = randomUUID();
    r.plans.set('call_old', r.startsMotion(M1.tabId, M1.motionId, true));
    r.plans.set('call_new', r.startsMotion(M1.tabId, newer));
    r.feed('d_old', 'call_old', 'control_windows');
    await until(() => r.active(M1.tabId) === true);
    r.feed('d_new', 'call_new', 'control_windows');
    await until(() => r.ledger('call_new')?.outcome === 'answered');

    expect(r.stop({ kind: 'work', delegationId: 'd_old' })).toMatchObject({ status: 'applied', stoppedCallIds: ['call_old'] });
    // Only the newer motion still has a call that can stop it; the older call names a motion that is gone from the tab.
    expect(r.live.stopTarget(owner, r.name('call_old'))).toBeUndefined();
    expect(r.live.stopTarget(owner, r.name('call_new'))).toEqual({ session, tabId: M1.tabId, grant: G1, motionId: newer });
    // Dan's delayed stop for the older call is refused where it would be sent, so no stop frame reaches the newer motion's tab.
    expect(await r.tapping(r.live, r.name('call_old'), randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
    expect(JSON.stringify(r.sent)).not.toContain('"mode":"stop"');
    expect(r.active(M1.tabId)).toBe(true);
    expect(r.reports).toEqual([]);
    expect(r.outcomes).toEqual([]);
    expect(r.effectFrames()).toEqual([]);
    expect(r.ledger('call_old')).toMatchObject({ effect: 'unconfirmed' });
    r.releases.get('call_old')!();
  });

  it('Live cancelling a start before the app answered makes the late receipt a refusal, and nothing is reported as stopped', async () => {
    const r = await liveWorld();
    r.plans.set('call_start', async run => {
      await r.starting(M1.tabId, G1, M1.motionId, r.callName(run), run.signal);
      return r.output(run, 'Scrolling');
    });
    r.feed('d_start', 'call_start', 'control_windows');
    await until(() => r.sent.some(frame => frame.id === M1.motionId));

    expect(r.stop({ kind: 'work', delegationId: 'd_start' })).toMatchObject({ status: 'applied', receipt: { calls: [{ callId: 'call_start', effect: 'unconfirmed' }] } });
    await until(() => r.sent.some(frame => frame.kind === 'cancel' && frame.id === M1.motionId));
    expect((await r.answer(M1.motionId, M1.tabId, running)).statusCode).toBe(409);
    expect(r.live.stopTarget(owner, r.name('call_start'))).toBeUndefined();
    expect(r.reports).toEqual([]);
    expect(r.outcomes).toEqual([]);
    expect(r.effectFrames()).toEqual([]);
    expect(r.ledger('call_start')).toMatchObject({ effect: 'unconfirmed' });
  });

  it('two Live grants of one owner with the same epoch and call id: the host stops one grant\'s motion, and only that grant\'s Live hears it', async () => {
    const one = await liveWorld();
    const two = await liveWorld({ index: 2, shared: one });
    one.plans.set('call_start', one.startsMotion(M1.tabId, M1.motionId, true));
    two.plans.set('call_start', two.startsMotion(M2.tabId, M2.motionId, true));
    one.feed('d_one', 'call_start', 'control_windows');
    two.feed('d_two', 'call_start', 'control_windows');
    await until(() => one.active(M1.tabId) === true && two.active(M2.tabId) === true);
    // Each transport has its own ledger, and the two calls have the same epoch and call id.
    const first = one.name('call_start');
    const second = two.name('call_start');
    expect([first.epoch, first.callId]).toEqual([second.epoch, second.callId]);
    expect(one.stop({ kind: 'work', delegationId: 'd_one' })).toMatchObject({ status: 'applied', stoppedCallIds: ['call_start'] });
    expect(two.stop({ kind: 'work', delegationId: 'd_two' })).toMatchObject({ status: 'applied', stoppedCallIds: ['call_start'] });

    // The second grant's link neither sees nor controls the first grant's call, and sends nothing for it.
    const before = one.sent.length;
    expect(two.live.stopTarget(owner, first)).toBeUndefined();
    expect(await one.tapping(two.live, first, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
    expect(one.sent).toHaveLength(before);

    await one.tapStop(first, M1.stopId, M1);
    expect(one.outcomes).toEqual(['recorded']);
    expect(one.effectFrames()).toEqual([{
      type: 'jarvis.live.work.effect', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: first.epoch,
      delegationId: 'd_one', callId: 'call_start', effect: 'device_stopped', receiptId: M1.stopId,
    }]);
    expect(one.ledger('call_start')).toMatchObject({ effect: 'device_stopped' });
    // The other grant's Live was not told, its ledger is unchanged, and its motion still runs and can still be stopped by it alone.
    expect(two.outcomes).toEqual([]);
    expect(two.effectFrames()).toEqual([]);
    expect(two.ledger('call_start')).toMatchObject({ effect: 'unconfirmed' });
    expect(one.active(M2.tabId)).toBe(true);
    expect(two.live.stopTarget(owner, second)).toMatchObject({ tabId: M2.tabId, motionId: M2.motionId });
    one.releases.get('call_start')!();
    two.releases.get('call_start')!();
  });

  it('a binding stops only its own grant\'s motion, whatever epoch and call id it is handed, and a closed binding refuses', async () => {
    const one = await liveWorld();
    const two = await liveWorld({ index: 2, shared: one });
    one.plans.set('call_start', one.startsMotion(M1.tabId, M1.motionId));
    two.plans.set('call_start', two.startsMotion(M2.tabId, M2.motionId));
    one.feed('d_one', 'call_start', 'control_windows');
    two.feed('d_two', 'call_start', 'control_windows');
    await until(() => one.active(M1.tabId) === true && two.active(M2.tabId) === true && two.ledger('call_start')?.outcome === 'answered');
    expect([one.stops.liveGrantId, two.stops.liveGrantId]).toEqual(['grant-1', 'grant-2']);

    // The binding replaces the grant of the name it is given with its own, so the host must pick the binding from the server-side Live
    // grant of the call. Handed the first grant's name, the second grant's binding finds the second grant's motion, never the first's.
    const first = one.name('call_start');
    const second = two.name('call_start');
    const mistakenId = randomUUID();
    const mistaken = one.tapping(two.stops, first, mistakenId);
    expect(one.sent.at(-1)).toMatchObject({ id: mistakenId, tabId: M2.tabId, input: { mode: 'stop' } });
    expect((await one.answer(mistakenId, M2.tabId, receiptFor(M2))).statusCode).toBe(204);
    await mistaken.stop;
    expect(one.active(M1.tabId)).toBe(true);
    expect(one.reports).toEqual([]);
    expect(two.reports).toEqual([stoppedFor(second, mistakenId)]);

    // Once the grant is replaced or revoked its binding refuses, sends nothing, and keeps the motion running.
    one.stops.close();
    const sent = one.sent.length;
    await expect(one.stops.stop(owner, first, new AbortController().signal)).rejects.toBeInstanceOf(ToolRefusal);
    expect(one.sent).toHaveLength(sent);
    expect(one.active(M1.tabId)).toBe(true);
  });

  it('a stop that is not sent through the link, while the start call is still open, is still recorded once under its stop id, and the call settling later neither repeats nor erases it', async () => {
    const r = await liveWorld();
    r.plans.set('call_start', r.startsMotion(M1.tabId, M1.motionId, true));
    r.plans.set('call_lookup', async run => { await r.hold(run); return r.output(run, 'Two meetings today'); });
    r.feed('d_start', 'call_start', 'control_windows');
    r.feed('d_lookup', 'call_lookup', 'ask_jarvis');
    await until(() => r.active(M1.tabId) === true && r.ledger('call_start')?.outcome === 'running');

    // Chat, Voice or steering stops the motion by the usual targeted stop: the app's accepted receipt is what the link reports.
    await r.stopped(M1.tabId, G1, M1.stopId, receiptFor(M1));
    const start = r.name('call_start');
    expect(r.reports).toEqual([stoppedFor(start, M1.stopId)]);
    expect(r.outcomes).toEqual(['recorded']);
    expect(r.effectFrames()).toEqual([{
      type: 'jarvis.live.work.effect', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: start.epoch,
      delegationId: 'd_start', callId: 'call_start', effect: 'device_stopped', receiptId: M1.stopId,
    }]);
    expect(r.ledger('call_start')).toMatchObject({ outcome: 'running', effect: 'device_stopped' });

    r.releases.get('call_start')!();
    await until(() => r.ledger('call_start')?.outcome === 'answered');
    expect(r.ledger('call_start')).toMatchObject({ effect: 'device_stopped' });
    expect(r.effectFrames()).toHaveLength(1);
    expect(r.outcomes).toEqual(['recorded']);
    // The lookup ran through all of it.
    expect(r.ledger('call_lookup')).toMatchObject({ outcome: 'running' });
    r.releases.get('call_lookup')!();
    await until(() => r.ledger('call_lookup')?.outcome === 'answered');
  });

  it('a receipt that arrives after the grant was closed and revoked is told to nobody, for a settled call and for a call Live had stopped', async () => {
    const r = await liveWorld();
    r.plans.set('call_settled', r.startsMotion(M1.tabId, M1.motionId));
    r.plans.set('call_stopped', r.startsMotion(M2.tabId, M2.motionId, true));
    r.feed('d_settled', 'call_settled', 'control_windows');
    r.feed('d_stopped', 'call_stopped', 'control_windows');
    await until(() => r.active(M1.tabId) === true && r.active(M2.tabId) === true && r.ledger('call_settled')?.outcome === 'answered');
    expect(r.stop({ kind: 'work', delegationId: 'd_stopped' })).toMatchObject({ status: 'applied', stoppedCallIds: ['call_stopped'] });
    expect(r.ledger('call_stopped')).toMatchObject({ effect: 'unconfirmed' });

    // Dan's two stops are on their way to the app when the grant is replaced: the host closes the binding and then the transport.
    const settled = r.name('call_settled');
    const stopped = r.name('call_stopped');
    const secondStop = randomUUID();
    const first = r.tapping(r.stops, settled, M1.stopId);
    const second = r.tapping(r.stops, stopped, secondStop);
    r.stops.close();
    r.transport.revoke();
    expect((await r.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(204);
    expect((await r.answer(secondStop, M2.tabId, receiptFor(M2))).statusCode).toBe(204);
    await Promise.all([first.stop, second.stop]);

    // The device did stop, the passage is still the draft's, and nothing reached Live: no report, no frame, no new ledger effect.
    expect(r.active(M1.tabId)).toBe(false);
    expect(r.active(M2.tabId)).toBe(false);
    expect([r.reports, r.outcomes, r.effectFrames()]).toEqual([[], [], []]);
    expect(r.ledger('call_stopped')).toMatchObject({ effect: 'unconfirmed' });
    expect(r.ledger('call_settled')?.effect).not.toBe('device_stopped');
    await expect(r.stops.stop(owner, settled, new AbortController().signal)).rejects.toBeInstanceOf(ToolRefusal);
    await r.carryToDraft(M1.stopId);
  });

  it('a stop the app never answers leaves the settled call without a device effect, and its late receipt is refused', async () => {
    const r = await liveWorld();
    r.plans.set('call_start', r.startsMotion(M1.tabId, M1.motionId));
    r.feed('d_start', 'call_start', 'control_windows');
    await until(() => r.ledger('call_start')?.outcome === 'answered' && r.active(M1.tabId) === true);
    const tap = r.tapping(r.stops, r.name('call_start'), M1.stopId);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await tap.outcome).toMatchObject({ outcomeUnknown: true });
    expect((await r.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
    expect([r.reports, r.outcomes, r.effectFrames()]).toEqual([[], [], []]);
    expect(r.ledger('call_start')?.effect).toBeUndefined();
    // Nothing says the motion stopped: it still runs, and Dan can stop it again.
    expect(r.active(M1.tabId)).toBe(true);
    expect(r.live.stopTarget(owner, r.name('call_start'))).toMatchObject({ motionId: M1.motionId });
  });

  it('a newer grant\'s motion replaces the older grant\'s on the same tab: the older grant stops nothing, and only the newer grant\'s Live hears its stop', async () => {
    const one = await liveWorld();
    const two = await liveWorld({ index: 2, shared: one });
    const newer = randomUUID();
    one.plans.set('call_start', one.startsMotion(M1.tabId, M1.motionId, true));
    two.plans.set('call_start', two.startsMotion(M1.tabId, newer));
    one.feed('d_one', 'call_start', 'control_windows');
    await until(() => one.active(M1.tabId) === true);
    // The first grant's stop was sent and not answered in time.
    const delayed = one.tapping(one.stops, one.name('call_start'), M1.stopId);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await delayed.outcome).toMatchObject({ outcomeUnknown: true });
    two.feed('d_two', 'call_start', 'control_windows');
    await until(() => two.ledger('call_start')?.outcome === 'answered');
    const first = one.name('call_start');
    const second = two.name('call_start');
    expect([first.epoch, first.callId]).toEqual([second.epoch, second.callId]);

    // The older grant's motion is gone from the tab: its binding sends nothing, and the late receipt for its stop is refused.
    expect(one.live.stopTarget(owner, first)).toBeUndefined();
    const before = one.sent.length;
    expect(await one.tapping(one.stops, first, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);
    expect(one.sent).toHaveLength(before);
    expect((await one.answer(M1.stopId, M1.tabId, receiptFor(M1))).statusCode).toBe(409);
    expect([one.reports, two.reports]).toEqual([[], []]);
    expect(one.active(M1.tabId)).toBe(true);

    // The first grant is replaced. The newer grant stops its own motion, and only its Live records it, under its own grant and stop id.
    one.stops.close();
    const stopId = randomUUID();
    const tap = one.tapping(two.stops, second, stopId);
    expect(one.sent.at(-1)).toMatchObject({ id: stopId, tabId: M1.tabId, input: { mode: 'stop' } });
    expect((await one.answer(stopId, M1.tabId, receiptFor({ tabId: M1.tabId, motionId: newer }))).statusCode).toBe(204);
    await tap.stop;
    expect(one.active(M1.tabId)).toBe(false);
    expect(two.outcomes).toEqual(['recorded']);
    expect(two.effectFrames()).toEqual([{
      type: 'jarvis.live.work.effect', jarvisSessionId: 'js-2', grantId: 'grant-2', epoch: second.epoch,
      delegationId: 'd_two', callId: 'call_start', effect: 'device_stopped', receiptId: stopId,
    }]);
    expect([one.reports, one.outcomes, one.effectFrames()]).toEqual([[], [], []]);
    expect(one.ledger('call_start')?.effect).not.toBe('device_stopped');
    one.releases.get('call_start')!();
  });

  const unnamed: Array<{ because: string; stamp: (call: LiveGrantedToolCall) => LiveWorkName | undefined }> = [
    { because: 'has no host stamp', stamp: () => undefined },
    { because: 'is stamped with the name of the other Live grant', stamp: call => ({ ...liveWorkName(call), liveGrantId: 'grant-2' }) },
  ];
  for (const { because, stamp } of unnamed) {
    it(`a start call that ${because} is never named to the device side, so no stop is reported for it, and no later stop rebinds to it or from it`, async () => {
      const one = await liveWorld({ stamp: call => (call.identity.callId === 'call_start' ? stamp(call) : liveWorkName(call)) });
      const two = await liveWorld({ index: 2, shared: one });
      one.plans.set('call_start', one.startsMotion(M1.tabId, M1.motionId));
      one.plans.set('call_other', one.startsMotion(M2.tabId, M2.motionId));
      one.feed('d_start', 'call_start', 'control_windows');
      one.feed('d_other', 'call_other', 'control_windows');
      await until(() => one.ledger('call_other')?.outcome === 'answered' && one.active(M1.tabId) === true && one.active(M2.tabId) === true);
      // The transport took the stamp off the call, so the executor's request carried no name and the motion has none.
      const start = one.name('call_start');
      expect(one.live.stopTarget(owner, start)).toBeUndefined();
      expect(two.live.stopTarget(owner, start)).toBeUndefined();
      expect(await one.tapping(one.stops, start, randomUUID()).outcome).toBeInstanceOf(ToolRefusal);

      // Dan's own stop of that motion on the device stops it, and neither Live is told; the host reporting it anyway is refused.
      await one.stopped(M1.tabId, G1, M1.stopId, receiptFor(M1));
      expect(one.active(M1.tabId)).toBe(false);
      expect([one.reports, two.reports, one.effectFrames(), two.effectFrames()]).toEqual([[], [], [], []]);
      expect(one.transport.reportEffect(stoppedFor(start, M1.stopId))).toBe('not_stopped');
      expect(one.effectFrames()).toEqual([]);

      // The stamped call's motion is reported against that call alone, whatever stopped before it.
      const other = one.name('call_other');
      const otherStop = randomUUID();
      await one.tapStop(other, otherStop, M2);
      expect(one.reports).toEqual([stoppedFor(other, otherStop)]);
      expect(one.effectFrames()).toEqual([expect.objectContaining({ callId: 'call_other', receiptId: otherStop })]);
      expect(two.reports).toEqual([]);
      expect(one.ledger('call_start')?.effect).not.toBe('device_stopped');
    });
  }
});
