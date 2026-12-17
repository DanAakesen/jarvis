import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import sql from 'mssql';
import type { UsageEntry } from '@jarvis/contracts';
import { createUsageStore } from '../database/usage-store.js';
import { getUsageTool, registerUsageRoutes } from './usage.js';
import { audioTranscriptionCosts, foundryTokenCosts } from './usage-pricing.js';

const entry = (costUsd: number, costDkk: number): UsageEntry => ({
  taskId: null, taskTitle: null, projectId: null, projectName: null, agent: 'jarvis', source: 'jarvis_model',
  metric: 'input_tokens', quantity: 1000, costUsd, costDkk, costStatus: 'measured', role: 'chat', model: 'gpt-6.1-terra',
  at: '2026-11-21T10:00:00.000Z', estimated: false,
});

type Spend = { usd: number; dkk: number };

async function usage(entries: UsageEntry[]) {
  const request = {
    server: { usageStore: { list: async () => ({ entries, totalEntries: String(entries.length) }) } },
  } as unknown as FastifyRequest;
  return await getUsageTool.execute({ period: '7d' }, request, new AbortController().signal) as
    { total: Spend; areas: Spend[]; models: Spend[] };
}

describe('get_usage spend', () => {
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
      expect(response.json()).toMatchObject({ period, from: firstDay, to: cutoff, healthToolUsage: { date: now.slice(0, 10) } });
    } finally {
      vi.useRealTimers();
      await app.close();
    }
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
    } finally {
      beginSpy.mockRestore();
      requestSpy.mockRestore();
      commitSpy.mockRestore();
    }
  });
});
