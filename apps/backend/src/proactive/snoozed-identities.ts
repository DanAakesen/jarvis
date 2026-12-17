import type { OwnerReminderStore } from './owner-reminder-store.js';
import type { ProactiveItemsStore } from './store.js';

/**
 * The queue identities Dan has snoozed, so a snoozed topic never lifts the wake spacing. Complete: no page size is involved.
 * Two exact sources, never a fuzzy match, and nothing but identities leaves this function.
 * - A reminder snooze (a pending follow-up that waits for its own fire time): `reminder:<id>` and its task identity.
 * - A finding snoozed in Proactive that was created by a task reminder (`owner_reminder_schedules.item_id`): the same two
 *   identities of that reminder. Findings with no durable link to a queue identity (inbox nudges and sweep findings, which
 *   cite no stored identity) are not honoured here; the legacy limits are listed in docs/architecture.md.
 */
export async function readSnoozedIdentities(
  at: Date,
  stores: { readonly reminders: OwnerReminderStore; readonly items: Pick<ProactiveItemsStore, 'snoozedIds'> },
): Promise<Set<string>> {
  const [snoozedReminders, snoozedItemIds] = await Promise.all([
    stores.reminders.listSnoozed(at),
    stores.items.snoozedIds(at),
  ]);
  const linked = snoozedItemIds.length ? await stores.reminders.listForItems(snoozedItemIds) : [];
  const identities = new Set<string>();
  for (const { id, taskIdentity } of [...snoozedReminders, ...linked]) {
    identities.add(`reminder:${id}`);
    identities.add(taskIdentity);
  }
  return identities;
}
