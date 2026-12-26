import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import sql from 'mssql';
import type { LiveUsage } from '@jarvis/contracts';
import { createLiveUsageStore } from '../database/live-usage-store.js';
import {
  applyLiveObservation,
  createLiveUsageRecorder,
  liveObservationFromLifecycle,
  liveObservationFromOrphan,
  summarizeLiveUsage,
  type LiveCallObservation,
  type LiveCallRow,
} from './live-usage.js';

const base = Date.UTC(2026, 6, 14, 9, 0, 0);
const at = (seconds: number) => new Date(base + seconds * 1000);

/** A tiny in-memory stand-in for dbo.live_voice_calls: it answers the store's statements and keeps one row per provider session. */
function fakeDatabase() {
  const rows = new Map<string, Record<string, unknown>>();
  const request = () => {
    const inputs = new Map<string, unknown>();
    const self = {
      input(name: string, _type: unknown, value: unknown) {
        inputs.set(name, value);
        return self;
      },
      async query(command: string) {
        const key = inputs.get('provider') as string;
        if (command.startsWith('SELECT TOP')) {
          const from = inputs.get('from') as Date | null;
          const to = inputs.get('to') as Date;
          return { recordset: [...rows.values()].filter(row =>
            (row.startedAt as Date) < to && (from === null || (row.startedAt as Date) >= from)) };
        }
        if (command.startsWith('SELECT')) return { recordset: rows.has(key) ? [rows.get(key)!] : [] };
        if (command.startsWith('INSERT') && rows.has(key)) throw new Error('duplicate key');
        rows.set(key, {
          providerSessionId: key,
          jarvisSessionId: inputs.get('session'),
          epoch: inputs.get('epoch'),
          startedAt: inputs.get('startedAt'),
          endedAt: inputs.get('endedAt'),
          elapsedSeconds: inputs.get('elapsed'),
          providerSeconds: inputs.get('provider_seconds'),
          providerSecondsFinal: inputs.get('final'),
          closure: inputs.get('closure'),
        });
        return { recordset: [] };
      },
    };
    return self;
  };
  const spies = [
    vi.spyOn(sql.Transaction.prototype, 'begin').mockResolvedValue(undefined as never),
    vi.spyOn(sql.Transaction.prototype, 'request').mockImplementation(request as never),
    vi.spyOn(sql.Transaction.prototype, 'commit').mockResolvedValue(undefined as never),
    vi.spyOn(sql.Transaction.prototype, 'rollback').mockResolvedValue(undefined as never),
  ];
  return { rows, pool: { request } as unknown as sql.ConnectionPool, restore: () => spies.forEach(spy => spy.mockRestore()) };
}

afterEach(() => vi.restoreAllMocks());

type CaseName = 'olderBackend' | 'unavailable' | 'endedUnconfirmed' | 'providerConfirmed' | 'partlyReported' | 'neverReported' | 'orphanUnconfirmed' | 'estimated';
interface FixtureCase { entries: { agent: string; source: string; metric: string }[]; liveUsage?: LiveUsage; [key: string]: unknown }
const fixture = JSON.parse(readFileSync(new URL('../../../../packages/contracts/src/live-usage.fixtures.json', import.meta.url), 'utf8')) as {
  cases: Record<CaseName, FixtureCase>;
};
const [callA, callB] = fixture.cases.endedUnconfirmed.liveUsage!.recent.map(item => item.jarvisSessionId).reverse() as [string, string];
const orphanCall = fixture.cases.orphanUnconfirmed.liveUsage!.recent[0]!.jarvisSessionId;

/**
 * The host's clocks for the recorder: a test moves them to the second it wants an event to happen at. As in production, `now` is
 * monotonic from process start (durations only) and `wallNow` is the time of day a row is dated with.
 */
function hostClock() {
  let now = 0;
  return { now: () => now, wallNow: () => base + now, at: (seconds: number) => { now = seconds * 1000; } };
}

describe('GPT-Live usage ledger', () => {
  it('shows two ended sessions with no provider receipt as 262 provider seconds, unpriced and possibly still charging', async () => {
    const database = fakeDatabase();
    const store = createLiveUsageStore(database.pool);
    const clock = hostClock();
    const recorderFor = (jarvisSessionId: string) => createLiveUsageRecorder({ sink: store, jarvisSessionId, ...clock });
    // Each call: ready, the provider's cumulative snapshots, then the host's own end. Foundry never sends session.closed.
    const call = async (jarvisSessionId: string, providerSessionId: string, start: number, snapshots: number[], elapsed: number) => {
      const recorder = recorderFor(jarvisSessionId);
      clock.at(start);
      recorder.lifecycle({ kind: 'ready', epoch: 1, providerSessionId });
      for (const seconds of snapshots) {
        clock.at(start + seconds);
        recorder.lifecycle({ kind: 'usage', epoch: 1, usage: { seconds } });
      }
      clock.at(start + elapsed);
      recorder.lifecycle({ kind: 'ended', epoch: 1 });
      await recorder.idle();
      return recorder;
    };
    try {
      const recorderA = await call(callA, 'sess_a', 0, [60, 140, 216], 230.4);
      const recorderB = await call(callB, 'sess_b', 400, [46], 61);
      // A replayed or late snapshot, and a repeated end, must not add time.
      clock.at(600);
      recorderA.lifecycle({ kind: 'usage', epoch: 1, usage: { seconds: 140 } });
      clock.at(700);
      recorderB.lifecycle({ kind: 'ended', epoch: 1 });
      await Promise.all([recorderA.idle(), recorderB.idle()]);

      // The shared fixture is exactly what the route serves for these two calls: 262 provider seconds, elapsed kept apart at 291.4 s, no amount.
      const report = await store.liveUsage(at(-60), at(3600));
      expect(report).toEqual(fixture.cases.endedUnconfirmed.liveUsage);
      expect(report?.cost).toEqual({ status: 'unverified', usd: null, dkk: null });
      expect(await store.liveUsage(at(3600), at(7200))).toBeUndefined();

      // The provider's receipts arrive later, through either path, once per provider session: only then does the warning clear.
      clock.at(900);
      recorderB.lifecycle({ kind: 'usage', epoch: 1, closeReason: 'client_closed', usage: { seconds: 46 } });
      await recorderB.idle();
      expect(await store.liveUsage(at(-60), at(3600))).toMatchObject({ providerSeconds: 262, unconfirmedCalls: 1, mayStillBeCharging: true });
      clock.at(1000);
      recorderA.orphanSettled('sess_a', { status: 'closed', usage: { seconds: 216 } });
      await recorderA.idle();
      expect(await store.liveUsage(at(-60), at(3600))).toEqual(fixture.cases.providerConfirmed.liveUsage);
      expect(database.rows.size).toBe(2);
    } finally {
      database.restore();
    }
  });

  it('records a provider session once when session_closed and orphan_closed both report it, in either order', async () => {
    for (const orphanFirst of [false, true]) {
      const database = fakeDatabase();
      const store = createLiveUsageStore(database.pool);
      const clock = hostClock();
      const recorder = createLiveUsageRecorder({ sink: store, jarvisSessionId: callA, ...clock });
      try {
        recorder.lifecycle({ kind: 'ready', epoch: 1, providerSessionId: 'sess_a' });
        clock.at(120);
        recorder.lifecycle({ kind: 'usage', epoch: 1, usage: { seconds: 100 } });
        recorder.lifecycle({ kind: 'ended', epoch: 1 });
        const closedBySideband = () => recorder.lifecycle({ kind: 'usage', epoch: 1, closeReason: 'client_closed', usage: { seconds: 216 } });
        const closedByHost = () => recorder.orphanSettled('sess_a', { status: 'closed', usage: { seconds: 216 } });
        for (const report of orphanFirst ? [closedByHost, closedBySideband] : [closedBySideband, closedByHost]) {
          clock.at(300);
          report();
        }
        // A late close with another figure, and an unconfirmed retry, change nothing.
        recorder.orphanSettled('sess_a', { status: 'closed', usage: { seconds: 300 } });
        recorder.orphanSettled('sess_a', { status: 'unconfirmed' });
        await recorder.idle();
        expect(database.rows.size).toBe(1);
        expect(await store.liveUsage(null, at(3600))).toMatchObject({
          calls: 1, providerSeconds: 216, elapsedSeconds: 120, unconfirmedCalls: 0, mayStillBeCharging: false,
          recent: [{ epoch: 1, providerSeconds: 216, providerSecondsFinal: true, closure: 'confirmed' }],
        });
      } finally {
        database.restore();
      }
    }
  });

  it('keeps a provider session nobody could close as unconfirmed with no provider seconds, never as zero', async () => {
    const database = fakeDatabase();
    const store = createLiveUsageStore(database.pool);
    const clock = hostClock();
    const recorder = createLiveUsageRecorder({ sink: store, jarvisSessionId: orphanCall, ...clock });
    try {
      clock.at(900);
      recorder.orphanReported('sess_orphan');
      await recorder.idle();
      // Recorded when the host takes the orphan over, so a restart before the close settles cannot hide a session that may be charging.
      expect(await store.liveUsage(null, at(3600))).toMatchObject({ calls: 1, unconfirmedCalls: 1, mayStillBeCharging: true });
      clock.at(960);
      recorder.orphanSettled('sess_orphan', { status: 'unconfirmed' });
      await recorder.idle();
      const report = await store.liveUsage(null, at(3600));
      expect(report).toEqual(fixture.cases.orphanUnconfirmed.liveUsage);
      expect(report?.recent[0]).toMatchObject({ epoch: null, providerSeconds: null, elapsedSeconds: null, endedAt: null });
      expect(report).toMatchObject({ providerSeconds: null, elapsedSeconds: null, unreportedCalls: 1 });
      expect(report?.cost).toEqual({ status: 'unverified', usd: null, dkk: null });

      // The provider's receipt arrives on a later retry: the same row is confirmed, with its seconds.
      clock.at(1200);
      recorder.orphanSettled('sess_orphan', { status: 'closed', usage: { seconds: 75 } });
      await recorder.idle();
      expect(database.rows.size).toBe(1);
      expect(await store.liveUsage(null, at(3600))).toMatchObject({
        providerSeconds: 75, unreportedCalls: 0, unconfirmedCalls: 0, mayStillBeCharging: false,
      });
    } finally {
      database.restore();
    }
  });

  it('keeps the shared fixture honest: calls with no provider figure, a lower bound, and older clients seeing the report without the Live section', () => {
    for (const name of ['partlyReported', 'neverReported', 'orphanUnconfirmed', 'estimated'] as const) {
      // The bill's lines come from the billing reader, not from the call rows.
      const expected = { ...fixture.cases[name].liveUsage!, azure: undefined };
      const rows = expected.recent.map(item => {
        const call = {
          providerSessionId: `sess_${item.jarvisSessionId}`, jarvisSessionId: item.jarvisSessionId,
          ...(item.epoch !== null ? { epoch: item.epoch } : {}),
        };
        const seen = applyLiveObservation(undefined, { ...call, at: new Date(item.startedAt) });
        return item.endedAt === null ? seen : applyLiveObservation(seen, {
          ...call, at: new Date(item.endedAt), ended: true, ...(item.elapsedSeconds !== null ? { elapsedSeconds: item.elapsedSeconds } : {}),
          ...(item.providerSeconds !== null ? { providerSeconds: item.providerSeconds, providerSecondsFinal: item.providerSecondsFinal } : {}),
          closure: item.closure,
        });
      });
      expect(summarizeLiveUsage(rows)).toEqual(expected);
    }
    // One call reported and one did not: the total is only what the provider reported, and says so.
    expect(fixture.cases.partlyReported.liveUsage).toMatchObject({ providerSeconds: 216, unreportedCalls: 1, mayStillBeCharging: true });
    const withoutLive: Partial<FixtureCase> = { ...fixture.cases.endedUnconfirmed };
    delete withoutLive.liveUsage;
    expect(withoutLive).toEqual(fixture.cases.olderBackend);
    // A failed Live read is the same body plus one flag, never an empty or zeroed liveUsage; it is not the same body as no calls.
    expect(fixture.cases.unavailable).toEqual({ ...fixture.cases.olderBackend, liveUsageUnavailable: true });
    // The older iPhone drops a whole report for a source, metric or agent it does not know, so Live must never add one to entries.
    for (const testCase of Object.values(fixture.cases)) {
      for (const entry of testCase.entries) {
        expect(['codex', 'copilot', 'jarvis']).toContain(entry.agent);
        expect(['sandbox', 'jarvis_model', 'voice', 'codex', 'copilot']).toContain(entry.source);
        expect(['minutes', 'input_tokens', 'output_tokens', 'turns', 'premium_requests', 'screen_frames']).toContain(entry.metric);
      }
    }
  });

  it('keeps a call with no provider seconds as unknown instead of counting it as zero, and never fills it from elapsed time', () => {
    const call = { providerSessionId: 'sess_c', jarvisSessionId: 'call-c', epoch: 1, at: at(0) };
    let row = applyLiveObservation(undefined, call);
    const oversize = 24 * 60 * 60 + 1;
    for (const providerSeconds of [-5, Number.NaN, Number.POSITIVE_INFINITY, oversize, '30' as unknown as number]) {
      row = applyLiveObservation(row, { ...call, providerSeconds });
    }
    expect(row.providerSeconds).toBeNull();
    row = applyLiveObservation(row, { ...call, ended: true, elapsedSeconds: 61 });
    // Elapsed time is known, provider seconds are not: the total stays null, not 0 and not 61.
    expect(summarizeLiveUsage([row])).toMatchObject({
      calls: 1, providerSeconds: null, unreportedCalls: 1, elapsedSeconds: 61, unconfirmedCalls: 1,
    });
    row = applyLiveObservation(row, { ...call, providerSeconds: 24 * 60 * 60 });
    expect(summarizeLiveUsage([row])).toMatchObject({ providerSeconds: 86_400, unreportedCalls: 0, elapsedSeconds: 61 });
    // A provider report of exactly zero is a real figure, unlike no report.
    const zero = applyLiveObservation(undefined, { ...call, providerSeconds: 0 });
    expect(summarizeLiveUsage([zero])).toMatchObject({ providerSeconds: 0, unreportedCalls: 0 });
  });

  it('takes the latest cumulative figure, lets the provider\'s final figure win once, and never takes a receipt back', () => {
    const call = { providerSessionId: 'sess_d', jarvisSessionId: 'call-d', epoch: 2, at: at(0) };
    let row: LiveCallRow | undefined;
    const apply = (observation: Partial<LiveCallObservation>) => (row = applyLiveObservation(row, { ...call, ...observation }));
    apply({ providerSeconds: 216 });
    apply({ providerSeconds: 120 });
    expect(row!.providerSeconds).toBe(216);
    apply({ providerSeconds: 215, providerSecondsFinal: true, closure: 'confirmed' });
    expect(row).toMatchObject({ providerSeconds: 215, providerSecondsFinal: true, closure: 'confirmed' });
    apply({ providerSeconds: 300 });
    apply({ providerSeconds: 10, providerSecondsFinal: true });
    apply({ ended: true, closure: 'unconfirmed' });
    expect(row).toMatchObject({ providerSeconds: 215, providerSecondsFinal: true, closure: 'confirmed' });
  });

  it('keeps the first epoch and earliest start when the orphan path and the lifecycle path both see a provider session', () => {
    const call = { providerSessionId: 'sess_e', jarvisSessionId: 'call-e' };
    const orphanFirst = applyLiveObservation(applyLiveObservation(undefined, { ...call, at: at(50) }), { ...call, epoch: 3, at: at(10) });
    expect(orphanFirst).toMatchObject({ epoch: 3, startedAt: at(10) });
    const readyFirst = applyLiveObservation(applyLiveObservation(undefined, { ...call, epoch: 3, at: at(10) }), { ...call, at: at(50) });
    expect(readyFirst).toMatchObject({ epoch: 3, startedAt: at(10) });
  });

  it('confirms a close only from the provider: the host\'s own end and an unconfirmed orphan never do', () => {
    const call = { providerSessionId: 'sess_f', jarvisSessionId: 'call-f', at: at(10) };
    expect(liveObservationFromLifecycle({ kind: 'ended', epoch: 1 }, call)?.closure).toBeUndefined();
    expect(liveObservationFromLifecycle({ kind: 'usage', epoch: 1, usage: { seconds: 5 } }, call)?.closure).toBeUndefined();
    expect(liveObservationFromLifecycle({ kind: 'usage', epoch: 1, closeReason: 'unknown' }, call)).toMatchObject({ closure: 'confirmed' });
    expect(liveObservationFromLifecycle({ kind: 'error', epoch: 1 }, call)).toBeUndefined();
    expect(liveObservationFromLifecycle({ kind: 'ended' }, call)).toBeUndefined();
    const orphan = { providerSessionId: 'sess_f', jarvisSessionId: 'call-f', at: at(20) };
    expect(liveObservationFromOrphan({ status: 'unconfirmed' }, orphan)).toEqual(orphan);
    expect(liveObservationFromOrphan({ status: 'closed' }, orphan)).toEqual({ ...orphan, closure: 'confirmed' });
  });

  it('lets the host hook fail without touching the call: unusable ids and failed writes are reported and later writes still land', async () => {
    const written: string[] = [];
    const errors: unknown[] = [];
    let failNext = true;
    const sink = {
      async recordLiveCall(observation: LiveCallObservation) {
        if (failNext) {
          failNext = false;
          throw new Error('database unavailable');
        }
        written.push(observation.providerSessionId);
      },
    };
    const clock = hostClock();
    const recorder = createLiveUsageRecorder({ sink, jarvisSessionId: 'call-g', ...clock, onError: error => errors.push(error) });
    recorder.lifecycle({ kind: 'usage', epoch: 1, usage: { seconds: 5 } });
    recorder.lifecycle({ kind: 'ready', epoch: 1 });
    recorder.orphanReported('');
    recorder.orphanReported('x'.repeat(129));
    expect(errors).toHaveLength(3);
    recorder.lifecycle({ kind: 'ready', epoch: 2, providerSessionId: 'sess_g' });
    recorder.orphanReported('sess_h');
    await recorder.idle();
    expect(errors).toHaveLength(4);
    expect(written).toEqual(['sess_h']);
    const silent = createLiveUsageRecorder({ sink: undefined, jarvisSessionId: 'call-g', ...clock, onError: error => errors.push(error) });
    silent.lifecycle({ kind: 'ready', epoch: 1 });
    silent.orphanReported('sess_i');
    await silent.idle();
    expect(errors).toHaveLength(4);
  });

  it('lists the newest 20 calls and still counts every call in the totals', () => {
    const rows = Array.from({ length: 25 }, (_, index): LiveCallRow => ({
      providerSessionId: `sess_${index}`, jarvisSessionId: `call-${index}`, epoch: 1, startedAt: at(index * 60), endedAt: at(index * 60 + 30),
      elapsedSeconds: 30, providerSeconds: 10, providerSecondsFinal: true, closure: 'confirmed',
    }));
    const summary = summarizeLiveUsage(rows)!;
    expect(summary).toMatchObject({ calls: 25, providerSeconds: 250, elapsedSeconds: 750, mayStillBeCharging: false });
    expect(summary.recent).toHaveLength(20);
    expect(summary.recent[0]!.jarvisSessionId).toBe('call-24');
    expect(summarizeLiveUsage([])).toBeUndefined();
  });
});

describe('GPT-Live list-price estimate', () => {
  const december = new Date('2026-12-26T09:00:00.000Z');
  const row = (over: Partial<LiveCallRow> = {}): LiveCallRow => ({
    providerSessionId: 'sess_1', jarvisSessionId: 'call-1', epoch: 1, startedAt: december, endedAt: december,
    elapsedSeconds: 230, providerSeconds: 216, providerSecondsFinal: true, closure: 'confirmed', ...over,
  });
  const amount = (usd: number, lowUsd: number) => ({ usd, dkk: Number((usd * 6.5785).toFixed(8)), lowUsd, lowDkk: Number((lowUsd * 6.5785).toFixed(8)) });

  it('prices provider seconds at the active rate, bounds them by standby and applies the 15 second minimum per session', () => {
    const [full, short, zero] = summarizeLiveUsage([
      row(),
      row({ providerSessionId: 'sess_2', providerSeconds: 9, startedAt: new Date(december.getTime() - 1000) }),
      row({ providerSessionId: 'sess_3', providerSeconds: 0, startedAt: new Date(december.getTime() - 2000) }),
    ])!.recent.map(call => call.estimate);
    expect(full).toEqual({ ...amount(0.18, 0.072), billedSeconds: 216 });
    expect(short).toEqual({ ...amount(0.0125, 0.005), billedSeconds: 15 });
    expect(zero).toEqual(short);
  });

  it('counts each reconnect session once, flags figures that are not final and never adds a replayed snapshot', () => {
    const call = { providerSessionId: 'sess_1', jarvisSessionId: 'call-1', epoch: 1, at: december };
    let first = applyLiveObservation(undefined, { ...call, providerSeconds: 216 });
    for (const providerSeconds of [216, 140, 216]) first = applyLiveObservation(first, { ...call, providerSeconds });
    const reconnect = applyLiveObservation(undefined, { ...call, providerSessionId: 'sess_2', epoch: 2, providerSeconds: 36 });
    expect(summarizeLiveUsage([first, reconnect])!.estimate).toMatchObject({
      ...amount(0.21, 0.084), pricedCalls: 2, unpricedCalls: 0, notFinalCalls: 2,
    });
  });

  it('leaves a call with no provider seconds unpriced instead of zero, never using elapsed time', () => {
    const silent = row({ providerSeconds: null, elapsedSeconds: 3600, providerSecondsFinal: false });
    expect(summarizeLiveUsage([silent])).toMatchObject({ estimate: null, recent: [{ estimate: null }] });
    expect(summarizeLiveUsage([silent, row({ providerSessionId: 'sess_2' })])!.estimate).toMatchObject({
      ...amount(0.18, 0.072), pricedCalls: 1, unpricedCalls: 1, notFinalCalls: 0,
    });
  });

  it('prices nothing that began before the first published rate, including a row with no known start', () => {
    for (const startedAt of [new Date('2026-11-30T23:59:59.999Z'), new Date(0)]) {
      expect(summarizeLiveUsage([row({ startedAt })])).toMatchObject({ estimate: null, recent: [{ estimate: null }] });
    }
    expect(summarizeLiveUsage([row({ startedAt: new Date('2026-12-01T00:00:00.000Z') })])!.estimate).toMatchObject({ pricedCalls: 1 });
  });
});
