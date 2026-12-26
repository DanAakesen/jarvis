import { randomUUID } from 'node:crypto';
import type sql from 'mssql';
import { expect, it, vi } from 'vitest';
import { createProactiveStore } from './proactive-store.js';

// Capture the real SQL and bindings. The SQL integration fixture separately exercises locking and decimal precision.
const fake = vi.hoisted(() => {
  const calls: { text: string; args: Map<string, unknown> }[] = [];
  const recorded = new Set<string>();
  class Request {
    args = new Map<string, unknown>();
    input(name: string, _type: unknown, value: unknown) { this.args.set(name, value); return this; }
    async query(text: string) {
      calls.push({ text, args: this.args });
      const id = String(this.args.get('run'));
      const prior = text.includes('SELECT 1 FROM dbo.pi_budget_spend') && recorded.has(id);
      if (text.includes('UPDATE dbo.proactive_event_batches')) recorded.add(id);
      return { recordset: prior ? [{}] : [], rowsAffected: [0] };
    }
  }
  class Transaction {
    async begin() {}
    async commit() {}
    async rollback() {}
  }
  return { calls, Request, Transaction };
});

vi.mock('mssql', async importOriginal => {
  const actual = await importOriginal<typeof import('mssql')>();
  return { ...actual, default: { ...actual.default, Request: fake.Request, Transaction: fake.Transaction } };
});

it('keeps the no-batch reserve separate and gives an existing settled batch priority exactly once', async () => {
  const pool = { request: () => new fake.Request() } as unknown as sql.ConnectionPool;
  const { spend } = createProactiveStore(pool, randomUUID());
  const entry = { runId: randomUUID(), month: '2026-11', kind: 'rehearsal' as const, inputTokens: 1000, outputTokens: 100,
    createdAt: new Date(), estimatedDkk: 0, capAccountedDkk: 0.01005 };
  const capture = async (execute: () => Promise<unknown>) => {
    const start = fake.calls.length;
    await execute();
    return fake.calls.slice(start);
  };
  const standalone = async (input: Parameters<typeof spend.record>[0]) => {
    const calls = await capture(() => spend.record(input));
    expect(calls).toHaveLength(3);
    const [stage, readback, fallback] = calls;
    expect(calls.map(c => c.args.get('run'))).toEqual(Array(3).fill(input.runId));
    expect(stage!.text).toContain('UPDATE dbo.pi_spend_pending');
    expect(stage!.args.get('estimated')).toBe(input.estimatedDkk);
    expect(readback!.text).toContain('FROM dbo.pi_budget_spend');
    expect(fallback!.args.get('kind')).toBe(input.kind);
    expect(fallback!.text).toContain('IF NOT EXISTS');
    expect(fallback!.text).toContain('UPDATE dbo.proactive_event_batches');
    expect(calls.filter(c => c.text.includes('UPDATE dbo.proactive_event_batches'))).toHaveLength(1);
    const replay = await capture(() => spend.record(input));
    expect(replay.map(c => c.args.get('run'))).toEqual(Array(3).fill(input.runId));
    expect(replay[2]!.text).toContain('IF EXISTS (SELECT 1 FROM dbo.pi_spend_pending');
    expect(replay.some(c => c.text.includes('UPDATE dbo.proactive_event_batches'))).toBe(false);
    return fallback!;
  };
  const unpriced = await standalone(entry);
  const priced = await standalone({ ...entry, runId: randomUUID(), kind: 'turn', estimatedDkk: 0.006403, capAccountedDkk: 0.006403,
    cache: { cachedTokens: 600, cacheWriteTokens: 100 } });
  const [cap] = await capture(() => spend.monthTotal(entry.month));
  const [reported] = await capture(() => spend.monthTotal(entry.month, 'reported'));
  const [day] = await capture(() => spend.dayTotals(entry.month, entry.createdAt));
  expect(cap!.text).toContain('FROM dbo.pi_budget_spend');
  expect(reported!.text).toContain('FROM dbo.pi_budget_spend');
  expect(unpriced!.text).toContain('IF NOT EXISTS');
  expect(unpriced!.text).toContain('estimated_input, cap_charge_dkk');
  expect(unpriced!.text).toContain('@estimatedInput, @capOverride');
  expect(unpriced!.text).toContain('actual_dkk IS NULL');
  expect(Object.fromEntries(unpriced!.args)).toMatchObject({
    estimated: 0, capCharge: 0.01005, capOverride: 0.01005, cached: null, cacheWrites: null,
  });
  expect(Object.fromEntries(priced!.args)).toMatchObject({
    estimated: 0.006403, capCharge: 0.006403, capOverride: null, cached: 600, cacheWrites: 100,
  });
  for (const query of [cap, day]) expect(query!.text).toContain('COALESCE(b.actual_dkk, s.cap_charge_dkk, s.estimated_dkk)');
  expect(reported!.text).toContain('SUM(estimated_dkk)');
  expect(reported!.text).not.toContain('cap_charge_dkk');
});
