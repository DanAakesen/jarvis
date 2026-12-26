import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import sql from 'mssql';
import type { LiveUsage, UsageEntry } from '@jarvis/contracts';
import { createUsageStore } from '../database/usage-store.js';
import { getUsageTool, registerUsageRoutes } from './usage.js';
import type { UsageBilling } from './usage-billing.js';
import { audioTranscriptionCosts, foundryTokenCosts, recordedTokenCosts, inputCache } from './usage-pricing.js';

const entry = (costUsd: number, costDkk: number): UsageEntry => ({
  taskId: null, taskTitle: null, projectId: null, projectName: null, agent: 'jarvis', source: 'jarvis_model',
  metric: 'input_tokens', quantity: 1000, costUsd, costDkk, costStatus: 'measured', role: 'chat', model: 'gpt-6.1-terra',
  at: '2026-11-21T10:00:00.000Z', estimated: false,
});

type Spend = { usd: number; dkk: number };

// The shared Live fixture: the exact report bodies the iPhone and Windows Usage overviews are checked against.
type FixtureBody = Record<string, unknown> & { entries: UsageEntry[] };
const liveCases = (JSON.parse(readFileSync(new URL('../../../../packages/contracts/src/live-usage.fixtures.json', import.meta.url), 'utf8')) as {
  cases: { olderBackend: FixtureBody; unavailable: FixtureBody; endedUnconfirmed: FixtureBody & { liveUsage: LiveUsage } };
}).cases;

async function usage(entries: UsageEntry[]) {
  const request = {
    server: { usageStore: { list: async () => ({ entries, totalEntries: String(entries.length) }) } },
  } as unknown as FastifyRequest;
  return await getUsageTool.execute({ period: '7d' }, request, new AbortController().signal) as
    { total: Spend; areas: Spend[]; models: Spend[] };
}

describe('get_usage spend', () => {
  it('excludes an unverified reservation from priced spend without hiding the row', async () => {
    const result = await usage([entry(1, 6), { ...entry(2, 12), costStatus: 'unverified' }]);
    expect(result.total).toMatchObject({ usd: 1, dkk: 6, unverifiedEntries: 1, costStatus: 'unverified' });
  });

  it('reports sums without floating point noise in the total, each area and each model', async () => {
    const report = await usage([entry(0.1, 0.7), entry(0.2, 0.1)]);
    for (const spend of [report.total, report.areas[0], report.models[0]]) expect(spend).toMatchObject({ usd: 0.3, dkk: 0.8 });
  });

  it('keeps small costs visible to four decimals', async () => {
    expect((await usage([entry(0.000123, 0.00084)])).total).toMatchObject({ usd: 0.0001, dkk: 0.0008 });
  });
});

describe('GET /usage calendar reports', () => {
  it.each([
    ['current_month', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'],
    ['current_month', '2026-01-18T10:42:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-18T10:42:00.000Z', '2026-01-18T10:42:00.000Z'],
    ['last_month', '2026-01-18T10:42:00.000Z', '2025-12-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2025-12-31T23:59:59.999Z'],
    ['last_month', '2024-03-01T00:00:00.000Z', '2024-02-01T00:00:00.000Z', '2024-03-01T00:00:00.000Z', '2024-02-29T23:59:59.999Z'],
    ['all', '2026-01-18T10:42:00.000Z', null, '2026-01-18T10:42:00.000Z', '2026-01-18T10:42:00.000Z'],
    ['30d', '2026-01-18T10:42:00.000Z', '2025-12-19T10:42:00.000Z', '2026-01-18T10:42:00.000Z', '2026-01-18T10:42:00.000Z'],
  ] as const)('scopes %s at %s to the correct ledger interval', async (period, now, firstDay, until, cutoff) => {
    const app = Fastify();
    const list = vi.fn(async () => ({ entries: [], totalEntries: '0' }));
    app.decorate('usageStore', { list });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(now));
      await registerUsageRoutes(app);
      const response = await app.inject({ url: '/usage', query: { period } });
      expect(response.statusCode).toBe(200);
      expect(list).toHaveBeenCalledWith(firstDay && new Date(firstDay), new Date(until), period === 'all' ? 'month' : 'day', new Date(now));
      expect(response.json()).toMatchObject({ period, from: firstDay, to: cutoff, pricing: { basis: 'estimate', unverifiedCosts: 'excluded' }, healthToolUsage: { date: now.slice(0, 10) } });
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });
});

describe('GET /usage GPT-Live section', () => {
  const { liveUsage } = liveCases.endedUnconfirmed;

  it('carries the Live section next to, never inside, the priced ledger, and omits it when there were no calls', async () => {
    const app = Fastify();
    const list = vi.fn()
      .mockResolvedValueOnce({ entries: [entry(1, 6)], totalEntries: '1', liveUsage })
      .mockResolvedValueOnce({ entries: [entry(1, 6)], totalEntries: '1' });
    app.decorate('usageStore', { list });
    try {
      await registerUsageRoutes(app);
      const withLive = (await app.inject({ url: '/usage', query: { period: '7d' } })).json();
      expect(withLive.liveUsage).toEqual(liveUsage);
      expect(withLive.roleCoverage).toContainEqual(expect.objectContaining({ role: 'live', usageStatus: 'measured', costStatus: 'estimated' }));
      expect(withLive.roleCoverage).toContainEqual(expect.objectContaining({ role: 'voice' }));
      expect(withLive.entries).toHaveLength(1);
      expect(withLive.healthCostTotals).toEqual([]);
      expect((await app.inject({ url: '/usage', query: { period: '7d' } })).json()).not.toHaveProperty('liveUsage');
    } finally {
      await app.close();
    }
  });
});

describe('GET /usage GPT-Live bill lines', () => {
  const { liveUsage } = liveCases.endedUnconfirmed;
  const bill = {
    from: '2026-12-01', to: '2026-12-26', currency: 'DKK', billedThrough: '2026-12-25', fetchedAt: '2026-12-26T09:00:00.000Z', stale: false,
    total: 1.19, standby: 0, scope: 'rg-example', partial: true, delayed: false,
  };

  it('adds the stored Azure lines for the owner and an Azure period only, and keeps the usage when the billing read fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2026-12-26T10:00:00Z');
    const liveMeters = vi.fn(async () => bill);
    const app = Fastify();
    app.decorate('ownerObjectId', 'owner');
    app.decorate('usageBilling', { liveMeters } as unknown as UsageBilling);
    app.decorate('usageStore', { list: async () => ({ entries: [], totalEntries: '0', liveUsage }) });
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async request => {
      Object.assign(request, { principal: { objectId: request.headers['x-caller'] } });
    });
    try {
      await registerUsageRoutes(app);
      const read = async (period: string, caller = 'owner') =>
        (await app.inject({ url: '/usage', query: { period }, headers: { 'x-caller': caller } })).json().liveUsage;
      expect(await read('current_month')).toEqual({ ...liveUsage, azure: bill });
      expect(liveMeters).toHaveBeenCalledExactlyOnceWith('current_month', new Date());
      expect(await read('current_month', 'someone-else')).toEqual(liveUsage);
      for (const period of ['today', 'all', '7d', '30d', '90d']) {
        expect(await read(period)).toEqual({ ...liveUsage, azure: null });
      }
      expect(liveMeters).toHaveBeenCalledOnce();
      liveMeters.mockResolvedValueOnce({ ...bill, to: '2026-12-27' });
      expect(await read('current_month')).toEqual({ ...liveUsage, azure: null });
      const earlier = { ...bill, to: '2026-12-25', stale: true };
      liveMeters.mockResolvedValueOnce(earlier);
      expect(await read('current_month')).toEqual({ ...liveUsage, azure: earlier });
      liveMeters.mockRejectedValueOnce(new Error('billing down'));
      expect(await read('current_month')).toEqual({ ...liveUsage, azure: null });
      app.ownerObjectId = '';
      expect(await read('current_month')).toEqual(liveUsage);
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });
});

describe('GET /usage when the Live read fails', () => {
  const now = new Date('2026-07-14T12:00:00.000Z');
  const [ordinaryEntry] = liveCases.olderBackend.entries;
  const callRow = {
    providerSessionId: 'sess_internal_id', jarvisSessionId: '7', epoch: 1, startedAt: new Date('2026-07-14T09:00:00.000Z'),
    endedAt: new Date('2026-07-14T09:01:01.000Z'), elapsedSeconds: 61, providerSeconds: 46, providerSecondsFinal: false, closure: 'unconfirmed',
  };

  /** A pool that answers the store's real statements: the ordinary report from the shared fixture, and `live` for the Live table. */
  const poolWith = (live: () => Promise<{ recordset: unknown[] }>, ordinary: () => Promise<{ recordset: unknown[] }> = async () => ({
    recordset: [{ ...ordinaryEntry, at: new Date(ordinaryEntry!.at), totalEntries: '1' }],
  })) => {
    const request = () => {
      const self = {
        input: () => self,
        async query(command: string) {
          if (command.includes('dbo.live_voice_calls')) return live();
          return command.includes('grouped AS') ? ordinary() : { recordset: [] };
        },
      };
      return self;
    };
    return { request } as unknown as sql.ConnectionPool;
  };

  async function serve(pool: sql.ConnectionPool, onLiveUsageError?: (error: unknown) => void) {
    const app = Fastify();
    app.decorate('usageStore', createUsageStore(pool, onLiveUsageError ? { onLiveUsageError } : {}));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now);
      await registerUsageRoutes(app);
      const response = await app.inject({ url: '/usage', query: { period: '30d' } });
      const { pricing, roleCoverage, ...body } = response.json() as Record<string, unknown>;
      return { status: response.statusCode, text: response.body, body, pricing, roleCoverage };
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  }

  it('keeps the ordinary report and says Live is unavailable, which is neither no calls nor zero', async () => {
    const onLiveUsageError = vi.fn();
    const failure = Object.assign(new Error('Invalid object name dbo.live_voice_calls on db-secret.example'), { name: 'RequestError' });
    const served = await serve(poolWith(async () => { throw failure; }), onLiveUsageError);
    expect(served.status).toBe(200);
    expect(served.body).toEqual(liveCases.unavailable);
    expect(served.body).toMatchObject({ liveUsageUnavailable: true, entries: [expect.objectContaining({ role: 'voice', quantity: 3.5 })] });
    expect(served.body).not.toHaveProperty('liveUsage');
    expect(served.pricing).toMatchObject({ basis: 'estimate' });
    expect(served.roleCoverage).toContainEqual(expect.objectContaining({ role: 'voice' }));
    expect(served.text).not.toMatch(/secret|live_voice_calls|RequestError|Invalid object/u);
    expect(onLiveUsageError).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('marks nothing unavailable when the Live read worked, whether it found no calls or some', async () => {
    const quiet = await serve(poolWith(async () => ({ recordset: [] })));
    expect(quiet.body).toEqual(liveCases.olderBackend);
    expect(quiet.body).not.toHaveProperty('liveUsageUnavailable');

    const busy = await serve(poolWith(async () => ({ recordset: [callRow] })));
    expect(busy.body).toMatchObject({ liveUsage: { calls: 1, providerSeconds: 46, unconfirmedCalls: 1, mayStillBeCharging: true } });
    expect(busy.body).not.toHaveProperty('liveUsageUnavailable');
    expect(busy.text).not.toContain('sess_internal_id');
  });

  it('still serves the report when the failure log itself fails, and never hides a failed ordinary read', async () => {
    const live = async () => { throw new Error('live down'); };
    const served = await serve(poolWith(live), () => { throw new Error('logger down'); });
    expect(served.status).toBe(200);
    expect(served.body).toMatchObject({ liveUsageUnavailable: true });

    const onLiveUsageError = vi.fn();
    const broken = await serve(poolWith(async () => ({ recordset: [] }), async () => { throw new Error('ledger down'); }), onLiveUsageError);
    expect(broken.status).toBe(500);
    expect(broken.body).not.toHaveProperty('liveUsageUnavailable');
    expect(onLiveUsageError).not.toHaveBeenCalled();
  });
});

describe('Voice modality pricing (Sweden Central Global)', () => {
  it('prices gpt-realtime-2.1 input/output/cached modalities accurately and refuses unverified missing breakdowns', () => {
    const priced = foundryTokenCosts('gpt-realtime-2.1', 3_000_000, 2_000_000, {
      textInputTokens: 1_000_000,       // $4.00
      cachedTextInputTokens: 500_000,   // $0.20
      audioInputTokens: 500_000,        // $16.00
      cachedAudioInputTokens: 500_000,  // $0.20
      imageInputTokens: 300_000,        // $1.50
      cachedImageInputTokens: 200_000,  // $0.10 -> total input $22.00
      textOutputTokens: 1_000_000,      // $24.00
      audioOutputTokens: 1_000_000,     // $64.00 -> total output $88.00
    });
    expect(priced).not.toBeNull();
    expect(priced!.inputUsd).toBeCloseTo(22.0, 6);
    expect(priced!.outputUsd).toBeCloseTo(88.0, 6);
    expect(priced!.inputDkk).toBeCloseTo(22.0 * 6.5785, 6);
    expect(priced!.outputDkk).toBeCloseTo(88.0 * 6.5785, 6);

    // Missing or incomplete breakdown stays unverified (null) rather than guessing or false-zeroing.
    expect(foundryTokenCosts('gpt-realtime-2.1', 120, 45)).toBeNull();
    expect(foundryTokenCosts('gpt-realtime-2.1', 120, 45, { incomplete: true })).toBeNull();
    // Mismatched totals also fail closed to unverified.
    expect(foundryTokenCosts('gpt-realtime-2.1', 120, 45, {
      textInputTokens: 100,
      audioOutputTokens: 45,
    })).toBeNull();
  });

  it('prices MAI-Transcribe-2-Streaming streamed audio at $0.54/audio hour in DKK and removes gpt-4o-mini-transcribe pricing', () => {
    const oneHour = audioTranscriptionCosts('MAI-Transcribe-2-Streaming', 3600);
    expect(oneHour).not.toBeNull();
    expect(oneHour!.costUsd).toBeCloseTo(0.54, 6);
    expect(oneHour!.costDkk).toBeCloseTo(0.54 * 6.5785, 6);

    const tenMinutes = audioTranscriptionCosts('mai-transcribe-2-streaming', 600);
    expect(tenMinutes).not.toBeNull();
    expect(tenMinutes!.costUsd).toBeCloseTo(0.09, 6);
    expect(tenMinutes!.costDkk).toBeCloseTo(0.09 * 6.5785, 6);

    expect(audioTranscriptionCosts('MAI-Transcribe-2-Streaming', 0)).toBeNull();
    expect(audioTranscriptionCosts('MAI-Transcribe-2-Streaming', -5)).toBeNull();
    expect(audioTranscriptionCosts('unknown-asr-model', 600)).toBeNull();
    expect(foundryTokenCosts('gpt-4o-mini-transcribe', 2_000_000, 1_000_000, {
      audioInputTokens: 1_000_000,
      textInputTokens: 1_000_000,
      textOutputTokens: 1_000_000,
    })).toBeNull();
  });

  it('persists cost_status=unverified with null costs when pricingUnverified is true even if the deployment name matches a priced model', async () => {
    const inputs = new Map<string, unknown>();
    const fakeRequest = {
      input(name: string, _type: unknown, value: unknown) {
        inputs.set(name, value);
        return fakeRequest;
      },
      query: vi.fn(async () => ({ recordset: [] })),
    };
    const beginSpy = vi.spyOn(sql.Transaction.prototype, 'begin').mockResolvedValue(undefined as never);
    const requestSpy = vi.spyOn(sql.Transaction.prototype, 'request').mockReturnValue(fakeRequest as never);
    const commitSpy = vi.spyOn(sql.Transaction.prototype, 'commit').mockResolvedValue(undefined as never);
    try {
      const store = createUsageStore({} as sql.ConnectionPool);
      await store.recordFoundryUsage!({
        role: 'chat',
        model: 'gpt-6-luna',
        inputTokens: 12_000,
        outputTokens: 300,
        eventId: 'pi:turn:unverified-1',
        pricingUnverified: true,
      });
      expect(fakeRequest.query).toHaveBeenCalledOnce();
      expect(inputs.get('model')).toBe('gpt-6-luna');
      expect(inputs.get('inputTokens')).toBe(12_000);
      expect(inputs.get('outputTokens')).toBe(300);
      expect(inputs.get('costStatus')).toBe('unverified');
      expect(inputs.get('inputDkk')).toBeNull();
      expect(inputs.get('outputDkk')).toBeNull();
      expect(inputs.get('inputUsd')).toBeNull();
      expect(inputs.get('outputUsd')).toBeNull();

      const terra = { role: 'chat' as const, model: 'gpt-6.1-terra', inputTokens: 100_000, outputTokens: 2_000 };
      await store.recordFoundryUsage!({ ...terra, eventId: 'fixture-no-split' });
      expect(inputs.get('costStatus')).toBe('unverified');
      expect(inputs.get('inputDkk')).toBeNull();
      await store.recordFoundryUsage!({ ...terra, eventId: 'fixture-cached', cache: { cachedTokens: 95_000 } });
      expect(inputs.get('costStatus')).toBe('estimated');
      expect(inputs.get('inputTokens')).toBe(100_000);
      expect(inputs.get('inputDkk')).toBe(0.0658);
      expect(inputs.get('outputDkk')).toBe(0.067);
    } finally {
      beginSpy.mockRestore();
      requestSpy.mockRestore();
      commitSpy.mockRestore();
    }
  });
});

describe('Terra accounting', () => {
  it('charges each input token once and keeps unknown or inconsistent splits unpriced', () => {
    const price = (cache?: { cachedTokens: number; cacheWriteTokens?: number }) =>
      recordedTokenCosts('gpt-6.1-terra', 1_000_000, 100_000, cache);
    expect(price({ cachedTokens: 800_000, cacheWriteTokens: 100_000 })).toMatchObject({ inputDkk: 1.781, outputDkk: 3.35 });
    expect(price({ cachedTokens: 0 })?.inputDkk).toBe(6.7);
    expect(price({ cachedTokens: 1_000_000 })?.inputDkk).toBe(0.34);
    expect(price({ cachedTokens: 1_000_000, cacheWriteTokens: 1 })).toBeNull();
    expect(price(inputCache({}, 1_000_000).cache)).toBeNull();
    expect(price(inputCache({ cached_tokens: -1 }, 1_000_000).cache)).toBeNull();
  });

  it('reproduces the legacy full-rate estimate without inferring hits from a separate Azure total', () => {
    const input = 103_268_594;
    const output = 354_239;
    expect((input * 6.5785 + output * 32.8925) / 1e6).toBeCloseTo(691.0042519365, 9);
    expect(recordedTokenCosts('gpt-6.1-terra', input, output)).toBeNull();
  });
});
