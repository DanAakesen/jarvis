/** The ownership rules every test verdict store must keep, run against the in-memory store and against SQL. */
import { expect } from 'vitest';
import type { TestVerdictRecord, TestVerdictStore } from './test-verdict-store.js';

const stranger = '00000000-0000-4000-8000-000000000000';

/** Uses issues 100 to 107. `record` makes a new pending verdict; a negative lease has already run out. */
export async function checkVerdictOwnership(
  store: TestVerdictStore, record: (issue: number, change?: Partial<TestVerdictRecord>) => TestVerdictRecord,
): Promise<void> {
  const later = () => new Promise((resolve) => { setTimeout(resolve, 20); });
  const own = async (requestId: string, seconds = 60) => {
    const lease = await store.lease(requestId, seconds);
    expect(lease).toHaveProperty('owner');
    return (lease as { owner: string }).owner;
  };
  const row = async (requestId: string) => store.get(requestId);

  // Only the owner acts, and only while the ownership lasts.
  const first = record(100);
  await store.claim(first);
  const owner = await own(first.requestId);
  expect(await store.lease(first.requestId, 60)).toBe('busy');
  expect(await store.abandon(first.requestId)).toBe(false);
  expect(await store.renew(first.requestId, stranger, 60)).toBe(false);
  expect(await store.complete(first.requestId, stranger)).toBe(false);
  expect(await store.reject(first.requestId, stranger)).toBe(false);
  expect(await store.discard(first.requestId, stranger)).toBe(false);
  await store.release(first.requestId, stranger);
  expect(await row(first.requestId)).toMatchObject({ status: 'pending', attempts: 0 });
  expect(await store.lease(first.requestId, 60)).toBe('busy');
  expect(await store.renew(first.requestId, owner, -5)).toBe(true);

  // Run out: nothing more may be renewed, finished or removed, before anyone else has taken over.
  expect(await store.renew(first.requestId, owner, 60)).toBe(false);
  expect(await store.complete(first.requestId, owner)).toBe(false);
  expect(await store.reject(first.requestId, owner)).toBe(false);
  expect(await store.discard(first.requestId, owner)).toBe(false);
  expect(await row(first.requestId)).toMatchObject({ status: 'pending' });

  // Taken over: the old owner can neither clear the new ownership nor finish the record late.
  const next = await own(first.requestId);
  expect(next).not.toBe(owner);
  await store.release(first.requestId, owner);
  expect(await store.lease(first.requestId, 60)).toBe('busy');
  expect(await store.renew(first.requestId, owner, 60)).toBe(false);
  expect(await store.complete(first.requestId, owner)).toBe(false);
  expect(await store.reject(first.requestId, owner)).toBe(false);
  expect(await store.discard(first.requestId, owner)).toBe(false);
  expect(await row(first.requestId)).toMatchObject({ status: 'pending', attempts: 0 });
  expect(await store.complete(first.requestId, next)).toBe(true);
  expect(await row(first.requestId)).toMatchObject({ status: 'done' });
  expect(await store.lease(first.requestId, 60)).toBe('busy');
  expect(await store.abandon(first.requestId)).toBe(false);
  expect(await store.discard(first.requestId, next)).toBe(false);

  // Workers that race for one verdict get one owner between them.
  const raced = record(101);
  await store.claim(raced);
  const racers = await Promise.all(Array.from({ length: 5 }, () => store.lease(raced.requestId, 60)));
  expect(racers.filter((lease) => typeof lease === 'object')).toHaveLength(1);

  // One writer per issue: a newer answer stops the older one and waits for it to stop.
  const older = record(102);
  await store.claim(older);
  const holding = await own(older.requestId);
  await later();
  const newer = record(102, { revision: 'n'.repeat(32) });
  await store.claim(newer);
  expect(await store.lease(newer.requestId, 60)).toBe('busy');
  expect(await store.renew(older.requestId, holding, 60)).toBe(false);
  await store.release(older.requestId, holding);
  expect(await row(older.requestId)).toMatchObject({ status: 'pending', attempts: 1 });
  expect(await store.lease(older.requestId, 60)).toBe('superseded');
  const current = await own(newer.requestId);
  expect(await store.abandon(older.requestId)).toBe(true);
  expect(await row(older.requestId)).toMatchObject({ status: 'rejected' });
  expect(await store.complete(newer.requestId, current)).toBe(true);

  // A rejected newer answer supersedes nothing, and stays so its request is not taken again.
  const kept = record(103);
  await store.claim(kept);
  await later();
  const dropped = record(103, { revision: 'd'.repeat(32) });
  await store.claim(dropped);
  expect(await store.reject(dropped.requestId, await own(dropped.requestId))).toBe(true);
  const standing = await own(kept.requestId);
  expect(await store.claim(dropped)).toBe('duplicate');
  expect(await row(dropped.requestId)).toMatchObject({ status: 'rejected' });

  // A newer answer saved just before completion stops the older one being recorded.
  await later();
  await store.claim(record(103, { revision: 'e'.repeat(32) }));
  expect(await store.complete(kept.requestId, standing)).toBe(false);
  expect(await row(kept.requestId)).toMatchObject({ status: 'pending' });
  await store.release(kept.requestId, standing);
  expect(await store.lease(kept.requestId, 60)).toBe('superseded');

  // Nothing changed outside Jarvis: the owner removes what it saved.
  const unsent = record(104);
  await store.claim(unsent);
  expect(await store.discard(unsent.requestId, await own(unsent.requestId))).toBe(true);
  expect(await row(unsent.requestId)).toBeNull();

  // A refusal keeps nothing of the note, stays for its request and stands in nobody's way.
  const waiting = record(105);
  await store.claim(waiting);
  await later();
  const refused = record(105);
  expect(await store.refuse(refused)).toMatchObject({ status: 'rejected', note: null, reasons: [], asked: null });
  expect(await store.claim(refused)).toBe('duplicate');
  expect(await store.lease(refused.requestId, 60)).toBe('busy');
  expect(await store.complete(waiting.requestId, await own(waiting.requestId))).toBe(true);
  // A request already saved is returned as it stands.
  expect(await store.refuse(waiting)).toMatchObject({ status: 'done', note: waiting.note, reasons: waiting.reasons });
  const free = record(106);
  await store.refuse(free);
  expect(await store.claim(record(106))).toBe('claimed');
  const racing = record(107);
  const [claimed, held] = await Promise.all([store.claim(racing), store.refuse(racing)]);
  expect(held.status).toBe(claimed === 'claimed' ? 'pending' : 'rejected');
  expect(await row(racing.requestId)).toMatchObject({ status: held.status });
}
