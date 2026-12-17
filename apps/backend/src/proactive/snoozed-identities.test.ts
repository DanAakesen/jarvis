import { describe, expect, it } from 'vitest';
import type { OwnerReminderStore } from './owner-reminder-store.js';
import { readSnoozedIdentities } from './snoozed-identities.js';
import { createMemoryProactiveStore } from './store.js';

const NOW = new Date('2026-11-12T10:00:00.000Z');
type Link = { id: string; taskIdentity: string; itemId?: string; snoozed?: boolean };

function reminders(rows: readonly Link[]): OwnerReminderStore {
  return {
    // A page of 20 is all `list` can ever return; the complete lookups below must not depend on it.
    async list() { throw new Error('the snooze lookup must not page through list()'); },
    async listSnoozed() { return rows.filter((row) => row.snoozed).map(({ id, taskIdentity }) => ({ id, taskIdentity })); },
    async listForItems(itemIds: readonly string[]) {
      return rows.filter((row) => row.itemId && itemIds.includes(row.itemId)).map(({ id, taskIdentity }) => ({ id, taskIdentity }));
    },
  } as unknown as OwnerReminderStore;
}

describe('readSnoozedIdentities', () => {
  it('finds every snoozed reminder beyond the first page of twenty', async () => {
    const rows = Array.from({ length: 45 }, (_, index) => ({ id: `r${index}`, taskIdentity: `p0.md#task-${index}`, snoozed: index >= 30 }));
    const items = createMemoryProactiveStore(undefined, () => NOW).items;
    const identities = await readSnoozedIdentities(NOW, { reminders: reminders(rows), items });
    expect(identities.size).toBe(30);
    expect(identities.has('reminder:r44')).toBe(true);
    expect(identities.has('p0.md#task-30')).toBe(true);
    expect(identities.has('reminder:r29')).toBe(false);
  });

  it('honours a finding snoozed through feedback only through its exact reminder link', async () => {
    const store = createMemoryProactiveStore(undefined, () => NOW);
    const finding = (dedupeKey: string) => store.items.upsertFinding({
      dedupeKey, title: dedupeKey, body: 'Body', category: 'status', suggestionScope: 'unknown', urgency: 'normal',
      dueAt: null, evidence: [], runId: null,
    });
    const snoozed = await finding('linked');
    const unlinked = await finding('unlinked');
    const later = await finding('expired');
    const open = await finding('open');
    await store.items.applyFeedback(snoozed.id, 'snooze', '2026-11-12T12:00:00.000Z');
    await store.items.applyFeedback(unlinked.id, 'snooze', '2026-11-12T12:00:00.000Z');
    await store.items.applyFeedback(later.id, 'snooze', '2026-11-12T09:00:00.000Z');
    const rows = [
      { id: 'a', taskIdentity: 'p0.md#linked', itemId: snoozed.id },
      { id: 'b', taskIdentity: 'p0.md#expired', itemId: later.id },
      { id: 'c', taskIdentity: 'p0.md#open', itemId: open.id },
    ];
    const identities = await readSnoozedIdentities(NOW, { reminders: reminders(rows), items: store.items });
    expect([...identities].sort()).toEqual(['p0.md#linked', 'reminder:a']);
  });
});
