import type sql from 'mssql';
import { expect, it, vi } from 'vitest';
import { sqlBriefingStore } from './home-briefing-store.js';

it('cancels the SQL request but waits for the driver to settle an in-flight Home write', async () => {
  const complete = Promise.withResolvers<{ rowsAffected: number[] }>();
  const request = { input: vi.fn().mockReturnThis(), query: vi.fn(() => complete.promise), cancel: vi.fn() };
  const store = sqlBriefingStore({ request: () => request } as unknown as sql.ConnectionPool, '00000000-0000-0000-0000-000000000001');
  const state = { generatedAt: null, pending: false, requestedAt: 0, entries: [], dismissed: [] };
  await expect(store.save(null, state, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(request.query).not.toHaveBeenCalled();

  const controller = new AbortController();
  const settled = vi.fn();
  const saving = store.save(null, state, controller.signal).finally(settled);
  expect(request.query).toHaveBeenCalledTimes(1);
  controller.abort();
  expect(request.cancel).toHaveBeenCalledTimes(1);
  await new Promise(resolve => setImmediate(resolve));
  expect(settled).not.toHaveBeenCalled();
  complete.resolve({ rowsAffected: [1] });
  await expect(saving).resolves.toBe(true);
});
