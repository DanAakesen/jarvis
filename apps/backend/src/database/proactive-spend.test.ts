import { randomUUID } from 'node:crypto';
import type sql from 'mssql';
import { expect, it, vi } from 'vitest';
import { createProactiveStore } from './proactive-store.js';

// Capture the real SQL and bindings. The SQL integration fixture separately exercises locking and decimal precision.
const fake = vi.hoisted(() => {
  const calls: { text: string; args: Map<string, unknown> }[] = [];
  class Request {
    args = new Map<string, unknown>();
    input(name: string, _type: unknown, value: unknown) { this.args.set(name, value); return this; }
    async query(text: string) { calls.push({ text, args: this.args }); return { recordset: [], rowsAffected: [0] }; }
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
  await spend.record(entry);
  await spend.record({ ...entry, kind: 'turn', estimatedDkk: 0.006403, capAccountedDkk: 0.006403,
    cache: { cachedTokens: 600, cacheWriteTokens: 100 } });
  await spend.monthTotal(entry.month);
  await spend.monthTotal(entry.month, 'reported');
  await spend.dayTotals(entry.month, entry.createdAt);
  const [stage, readback, unpriced, priced, cap, reported, day] = fake.calls;
  expect(stage!.text).toContain('UPDATE dbo.pi_spend_pending');
  expect(readback!.text).toContain('FROM dbo.pi_budget_spend');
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
