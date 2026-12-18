import type sql from 'mssql';
import { expect, it, vi } from 'vitest';
import { createSqlPriorityPolicyStore } from '../../../database/proactive-priority-store.js';
import { defaultPriorityPolicySettings, priorityNumericFields } from './policy.js';
import { NOW } from './priority.testkit.js';

it('reads only numeric controls and version metadata, without seeding or upgrading historical text', async () => {
  const values = Object.fromEntries(Object.values(priorityNumericFields).map(field => [field.column, field.default]));
  const row = { ...values, version: 12, created_at: NOW, floor_score: 18, policy_text: 'LEGACY_ONLY' };
  const query = vi.fn().mockResolvedValueOnce({ recordset: [row] }).mockResolvedValueOnce({ recordset: [] });
  const pool = { request: () => ({ input: vi.fn().mockReturnThis(), query }) } as unknown as sql.ConnectionPool;
  const store = createSqlPriorityPolicyStore(pool, '00000000-0000-4000-8000-000000000001');
  expect(await store.current()).toEqual({ ...defaultPriorityPolicySettings(), version: 12, updatedAt: NOW, floorScore: 18 });
  expect(await store.current()).toMatchObject({ ...defaultPriorityPolicySettings(), version: 1 });
  expect(query).toHaveBeenCalledTimes(2);
  for (const [command] of query.mock.calls) expect(command).not.toMatch(/policy_text|insert|update|delete/iu);
});
