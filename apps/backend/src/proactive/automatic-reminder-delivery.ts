import type { AutomaticReminderReceipts } from '../database/automatic-reminder-receipts.js';
import type { ApprovalNotificationServices } from '../push/approval-notifications.js';
import { buildPushPayload, type AutomaticReminderOccurrence, type SystemPushOutcome, type SystemPushRequest } from './push-delivery.js';

export async function sendAutomaticReminders(
  owner: string, services: Pick<ApprovalNotificationServices, 'store' | 'sender'>, receipts: AutomaticReminderReceipts,
  request: SystemPushRequest, occurrences: readonly AutomaticReminderOccurrence[], now: Date, signal: AbortSignal,
): Promise<SystemPushOutcome | undefined> {
  const devices = new Map((await services.store.list(owner)).map(device => [device.registrationId.toLowerCase(), device]));
  const claim = await receipts.claim(occurrences, [...devices.keys()], now);
  if (!claim.rows.length) return undefined; // No registered phone for this occurrence. Allow the existing Web Push fallback.
  const byId = new Map(occurrences.map(o => [o.id.toLowerCase(), o]));
  const groups = new Map<string, Array<(typeof claim.rows)[number]>>();
  for (const row of claim.rows) {
    if (!row.claimed) continue;
    const key = row.registrationId + ':' + row.notificationId;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  let attempted = 0;
  let accepted = 0;
  for (const rows of groups.values()) {
    if (signal.aborted) break;
    const { registrationId, notificationId } = rows[0]!;
    const device = devices.get(registrationId);
    if (!device) {
      await receipts.finish(claim.token, registrationId, notificationId, false, false);
      continue;
    }
    const batch = rows.map(row => byId.get(row.reminderId)!).sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || a.id.localeCompare(b.id));
    const kind = request.ownerRequested ? request.kind : batch.every(o => o.dueAt > now) ? 'due_soon' :
      batch.every(o => o.dueAt <= now) ? 'overdue' : 'mixed';
    const itemId = batch[0]!.itemId;
    const scoped = { ...request, kind, count: batch.length, itemId,
      details: batch.slice(0, 3).map(o => ({ title: o.title, dueAt: request.ownerRequested ? null : o.dueAt.toISOString() })) };
    const { title, body } = JSON.parse(buildPushPayload(scoped, now).toString('utf8'));
    const payload = Buffer.from(JSON.stringify({ aps: { alert: { title, body }, sound: 'default',
      category: 'jarvis.proactive', 'thread-id': 'jarvis.proactive' }, proactiveItemID: itemId, kind }));
    attempted++;
    const result = await services.sender.send(device.deviceToken, payload, now.getTime() + 3_600_000,
      AbortSignal.any([signal, AbortSignal.timeout(6000)]), notificationId).catch(() => undefined);
    const uncertain = !result?.accepted && !result?.invalidToken && result?.statusCode === undefined;
    await receipts.finish(claim.token, registrationId, notificationId, result?.accepted === true, uncertain);
    if (uncertain) for (const row of rows) row.uncertain = true;
    if (result?.invalidToken) {
      await services.store.invalidate(owner, device.deviceToken, result.statusCode ?? null);
      devices.delete(registrationId);
    }
    if (result?.accepted) {
      accepted++;
      for (const row of rows) row.accepted = true;
    }
  }
  // A retired device with an unknown provider result may already have displayed its alert.
  if (claim.rows.every(row => !devices.has(row.registrationId) && !row.accepted && !row.uncertain)) return undefined;
  const pending = claim.rows.some(row => !row.accepted && (devices.has(row.registrationId) || row.uncertain));
  const sent = !pending && occurrences.every(o => claim.rows.some(row => row.reminderId === o.id.toLowerCase() && row.accepted));
  return { status: sent ? 'sent' : signal.aborted ? 'skipped' : 'failed',
    reason: sent ? null : signal.aborted ? 'aborted' : 'provider_unavailable',
    accepted, attempted, statusCode: sent ? 200 : null, provider: 'apns' };
}
