import type { ReminderActions } from './reminder-actions.js';
import { accepts, reminderFields } from '../push/notification-kind.js';
import { automaticReminderNotificationId, type AutomaticReminderReceipts } from '../database/automatic-reminder-receipts.js';
import type { ApprovalNotificationServices } from '../push/approval-notifications.js';
import { buildPushPayload, reminderBatch, suppressedNativePush, type ReminderResult, type AutomaticReminderOccurrence, type SystemPushOutcome, type SystemPushRequest } from './push-delivery.js';

export async function sendAutomaticReminders(
  owner: string, services: Pick<ApprovalNotificationServices, 'store' | 'sender'>, receipts: AutomaticReminderReceipts,
  request: SystemPushRequest, occurrences: readonly AutomaticReminderOccurrence[], now: Date, signal: AbortSignal,
  actions?: Pick<ReminderActions, 'prepare'>,
): Promise<SystemPushOutcome | undefined> {
  const registrations = await services.store.list(owner);
  const devices = new Map(registrations.filter(device => accepts(device, 'reminder'))
    .map(device => [device.registrationId.toLowerCase(), device]));
  if (registrations.length && !devices.size) return suppressedNativePush();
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
    const { registrationId } = rows[0]!;
    let notificationId = rows[0]!.notificationId;
    const device = devices.get(registrationId);
    if (!device || signal.aborted) {
      await receipts.finish(claim.token, registrationId, notificationId, false, false);
      continue;
    }
    const nextId = automaticReminderNotificationId(rows.map(row => row.reminderId));
    if (nextId !== notificationId) {
      // Reusing an ambiguous batch ID for a different payload could replace the original alert on the phone.
      if (rows.some(row => row.uncertain)) {
        await receipts.finish(claim.token, registrationId, notificationId, false, true);
        continue;
      }
      await receipts.regroup(claim.token, registrationId, notificationId, nextId, rows.length);
      notificationId = nextId;
      if (signal.aborted) {
        await receipts.finish(claim.token, registrationId, notificationId, false, false);
        continue;
      }
    }
    const scoped = reminderBatch(request, rows.map(row => byId.get(row.reminderId)!), now);
    const { itemId, kind } = scoped;
    const { title, body } = JSON.parse(buildPushPayload(scoped, now).toString('utf8'));
    // Never attach a single-task action to a legacy batch, even on a retry after an upgrade.
    const single = rows.length === 1 ? scoped.automaticOccurrences?.[0] : undefined;
    const actionId = device.reminderActions && device.showActions && single?.targetHash
      ? await actions?.prepare(single.id, itemId, single.targetHash) : undefined;
    const payload = Buffer.from(JSON.stringify({ aps: { alert: { title, body }, ...reminderFields(device, actionId) },
      proactiveItemID: itemId, kind, ...(actionId ? { reminderActionID: actionId } : {}) }));
    const result = await services.sender.send(device.deviceToken, payload, now.getTime() + 3_600_000,
      AbortSignal.any([signal, AbortSignal.timeout(6000)]), notificationId).catch(() => undefined);
    if (result?.submitted === false) {
      await receipts.finish(claim.token, registrationId, notificationId, false, false);
      continue;
    }
    attempted++;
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
  const perOccurrence: Record<string, ReminderResult> = {};
  for (const o of occurrences) {
    const rows = claim.rows.filter(row => row.reminderId === o.id.toLowerCase());
    const pending = rows.some(row => !row.accepted && (devices.has(row.registrationId) || row.uncertain));
    if (pending) {
      perOccurrence[o.id] = signal.aborted ? { status: 'skipped', reason: 'aborted', statusCode: null } :
        { status: 'failed', reason: 'provider_unavailable', statusCode: null };
    } else if (rows.some(row => row.accepted)) {
      perOccurrence[o.id] = { status: 'sent', reason: null, statusCode: 200 };
    } else {
      // No current or possibly successful native delivery for this occurrence. Only it may use Web Push.
      perOccurrence[o.id] = { status: 'skipped', reason: 'no_subscription', statusCode: null };
    }
  }
  const results = Object.values(perOccurrence);
  if (results.every(r => r.reason === 'no_subscription')) return undefined;
  const summary = results.find(r => r.status === 'failed') ?? results.find(r => r.status === 'skipped') ?? results[0]!;
  return { ...summary, accepted, attempted, provider: 'apns', perOccurrence };
}
