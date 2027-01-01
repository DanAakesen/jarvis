import { generateVapidKeyPair, sendWebPush, type PushSendOrigin, type VapidKeyPair, type WebPushResult, type WebPushTransport } from '../push/webpush.js';
import type { ItemDeliveryStore, PushStore, StoredPushSubscription } from '../database/push-store.js';
import type {
  OwnerReminderDeliverySummary,
  OwnerReminderProvider,
  OwnerReminderProviderOutcome,
} from './owner-reminder-store.js';
import { copenhagenDayStart, dayKey, localTimeLabel } from './time.js';

export type SystemPushKind = 'alert' | 'due_soon' | 'overdue' | 'mixed' | 'owner_reminder' | 'insight';

export interface AutomaticReminderOccurrence { targetHash?: string; id: string; itemId: string; title: string; dueAt: Date; leaseUntil: Date }

export interface SystemPushRequest {
  automaticOccurrences?: readonly AutomaticReminderOccurrence[];
  kind: SystemPushKind;
  /** Set only after server-side verification of an explicit timed reminder. */
  ownerRequested?: true;
  count: number;
  itemId: string;
  origin: 'proactive_alert' | 'proactive_reminder';
  /** The owner's phone handles night itself (Do Not Disturb), so event outreach is never held back. */
  bypassQuietHours?: true;
  details?: readonly { title: string; body?: string; dueAt: string | null }[];
  ownerReminderDelivery?: {
    targetHash?: string;
    scheduleId: string;
    claimToken: string;
    occurrenceAt: Date;
    notificationId: string;
    expiresAt: Date;
  };
  /** An alert before a calendar event (#2413): its own plain-text title and body, and the event a tap opens. */
  eventAlert?: {
    title: string;
    body: string;
    calendarId: string;
    eventId: string;
  };
}

export function reminderBatch(request: SystemPushRequest, occurrences: readonly AutomaticReminderOccurrence[], now: Date): SystemPushRequest {
  const rows = [...occurrences].sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || a.id.localeCompare(b.id));
  const kind = request.ownerRequested ? request.kind : rows.every(o => o.dueAt > now) ? 'due_soon' :
    rows.every(o => o.dueAt <= now) ? 'overdue' : 'mixed';
  return { ...request, automaticOccurrences: rows, kind, count: rows.length, itemId: rows[0]!.itemId,
    details: rows.slice(0, 3).map(o => ({ title: o.title, dueAt: request.ownerRequested ? null : o.dueAt.toISOString() })) };
}

export type ReminderResult = Pick<SystemPushOutcome, 'status' | 'reason' | 'statusCode'>;
export interface SystemPushOutcome {
  /** Independent ticker updates for a grouped automatic task reminder. */
  perOccurrence?: Record<string, ReminderResult>;
  status: 'sent' | 'failed' | 'skipped';
  reason: string | null;
  attempted: number;
  accepted: number;
  statusCode: number | null;
  deliveryEvidence?: OwnerReminderDeliverySummary;
  providerOutcome?: OwnerReminderProviderOutcome;
  provider?: OwnerReminderProvider;
}

/** No registration subscribes to this kind. Returning undefined would instead opt into Web Push. */
export function suppressedNativePush(): SystemPushOutcome {
  return { status: 'skipped', reason: 'no_subscription', attempted: 0, accepted: 0, statusCode: null, provider: 'apns' };
}

export interface SystemPushLogger {
  info?: (data: Record<string, string | number>, message: string) => void;
  warn?: (data: Record<string, string | number>, message: string) => void;
}

type PushDeliveryStore = Pick<PushStore, 'readVapidKey' | 'insertVapidKey' | 'removeSubscription' | 'recordSubscriptionResult'>;
type PushSend = (
  subscription: StoredPushSubscription,
  payload: Buffer,
  keys: VapidKeyPair,
  publicOrigin: string,
  origin: PushSendOrigin,
  transport: WebPushTransport,
  signal?: AbortSignal,
) => Promise<WebPushResult>;

function shorten(value: string, limit: number): string {
  const points = Array.from(value);
  return points.length <= limit ? value : `${points.slice(0, limit - 1).join('')}…`;
}

function singleLine(value: string): string {
  return value.replace(/\s/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').replace(/ +/gu, ' ').trim();
}

function countHeadline(request: SystemPushRequest): string {
  const { kind, count } = request;
  switch (kind) {
    case 'insight': return '';
    case 'owner_reminder': return 'Reminder';
    case 'alert': return count === 1 ? '1 time-critical item needs you' : `${count} time-critical items need you`;
    case 'due_soon': return count === 1 ? 'A todo is due within the hour' : `${count} todos are due within the hour`;
    case 'overdue': return count === 1 ? 'A todo is overdue' : `${count} todos are overdue`;
    case 'mixed': return `${count} todos need your attention`;
  }
}

export function buildPushPayload(request: SystemPushRequest, now = new Date()): Buffer {
  if (request.eventAlert) {
    const { title, body, calendarId, eventId } = request.eventAlert;
    // The main calendar is `primary` and is left out: its real id is the owner's e-mail address.
    return Buffer.from(JSON.stringify({ v: 2, title: shorten(singleLine(title), 60), body: shorten(singleLine(body), 80),
      itemId: request.itemId, kind: request.kind, count: request.count, calendarEventId: eventId,
      ...(calendarId === 'primary' ? {} : { calendarId }) }));
  }
  if (request.kind === 'insight') {
    const detail = request.details?.[0];
    return Buffer.from(JSON.stringify({ v: 2, title: shorten(singleLine(detail?.title ?? ''), 80),
      body: shorten(singleLine(detail?.body ?? ''), 400), itemId: request.itemId, kind: request.kind,
      count: request.count }));
  }
  const details = (request.details ?? []).slice(0, 3).map((detail) => ({
    title: singleLine(detail.title),
    due: detail.dueAt === null ? null : new Date(detail.dueAt),
  })).map((detail) => ({
    ...detail,
    due: detail.due && Number.isFinite(detail.due.getTime()) ? detail.due : null,
  }));
  if (request.kind !== 'alert') {
    details.sort((left, right) =>
      (left.due?.getTime() ?? Infinity) - (right.due?.getTime() ?? Infinity));
  }
  const visible = details.filter(({ title }) => title.length > 0).slice(0, Math.min(3, request.count));
  let title = countHeadline(request);
  let body: string;
  if (request.count === 1) {
    const detail = visible[0];
    if (request.kind === 'alert' && detail) {
      title = 'Time-critical';
    } else if (detail?.due) {
      const time = localTimeLabel(detail.due);
      if (detail.due.getTime() > now.getTime()) {
        title = `Todo due at ${time}`;
      } else if (dayKey(detail.due) === dayKey(new Date(copenhagenDayStart(now).getTime() - 1))) {
        title = `Todo was due yesterday at ${time}`;
      } else {
        title = `Todo was due at ${time}`;
      }
    }
    const suffix = request.kind === 'alert' && detail?.due ? ` · ${localTimeLabel(detail.due)}` : '';
    body = detail ? `${shorten(detail.title, 80 - Array.from(suffix).length)}${suffix}` : '';
  } else {
    const lines = visible.map((detail) => shorten(
      `${detail.due ? `${localTimeLabel(detail.due)} ` : ''}${detail.title}`, 80,
    ));
    const remaining = request.count - visible.length;
    const overflow = visible.length > 0 && remaining > 0 ? `+${remaining} more` : '';
    // Reserve the overflow line before fitting detail lines to the total body budget.
    let budget = 240 - (overflow ? Array.from(overflow).length + lines.length : Math.max(0, lines.length - 1));
    body = [...lines.map((line, index) => {
      const fitted = shorten(line, Math.min(80, budget - (lines.length - index - 1)));
      budget -= Array.from(fitted).length;
      return fitted;
    }), ...(overflow ? [overflow] : [])].join('\n');
  }
  return Buffer.from(JSON.stringify({
    v: 2,
    title: shorten(singleLine(title), 60),
    body,
    itemId: request.itemId,
    kind: request.kind,
    count: request.count,
  }));
}

export function createVapidKeyLoader(
  store: Pick<PushDeliveryStore, 'readVapidKey' | 'insertVapidKey'>,
  generateKeys: () => VapidKeyPair = generateVapidKeyPair,
): () => Promise<VapidKeyPair> {
  let keyPromise: Promise<VapidKeyPair> | undefined;
  return () => {
    if (keyPromise) return keyPromise;
    const pending = (async () => {
      const stored = await store.readVapidKey();
      if (stored) return stored;
      const generated = generateKeys();
      try {
        await store.insertVapidKey(generated);
      } catch {
        // A concurrent process may have inserted the singleton key first.
      }
      const winner = await store.readVapidKey();
      if (!winner) throw new Error('Push signing key is unavailable');
      return winner;
    })().catch((error: unknown) => {
      if (keyPromise === pending) keyPromise = undefined;
      throw error;
    });
    keyPromise = pending;
    return pending;
  };
}

export async function deliverToSubscriptions(input: {
  store: Pick<PushDeliveryStore, 'removeSubscription' | 'recordSubscriptionResult'>;
  subscriptions: readonly StoredPushSubscription[];
  payload: Buffer;
  keys: VapidKeyPair;
  publicOrigin: string;
  origin: PushSendOrigin;
  transport: WebPushTransport;
  send: PushSend;
  signal?: AbortSignal;
}): Promise<WebPushResult[]> {
  return Promise.all(input.subscriptions.map(async (subscription) => {
    if (input.signal?.aborted) return { attempted: 0, accepted: false, statusCode: null, removed: false };
    const result = await input.send(
      subscription, input.payload, input.keys, input.publicOrigin, input.origin, input.transport, input.signal,
    );
    if (result.removed) await input.store.removeSubscription(subscription.id);
    else await input.store.recordSubscriptionResult(subscription.id, result.accepted);
    return result;
  }));
}

export interface SystemPushDelivery {
  hasRecipients(): Promise<boolean>;
  send(request: SystemPushRequest, signal: AbortSignal): Promise<SystemPushOutcome>;
}

export type ProactivePush = SystemPushDelivery & Pick<ItemDeliveryStore, 'updateItemDelivery'>;

export function createSystemPushDelivery(dependencies: {
  native?: {
    hasRecipients(): Promise<boolean>;
    send(request: SystemPushRequest, signal: AbortSignal): Promise<SystemPushOutcome | undefined>;
  };
  web?: {
    store: PushDeliveryStore & Pick<PushStore, 'listSubscriptions'>;
    ownerObjectId: string;
    publicOrigin: string;
    transport?: WebPushTransport;
    generateKeys?: () => VapidKeyPair;
    send?: PushSend;
  };
  now?: () => Date;
  logger?: SystemPushLogger;
}): SystemPushDelivery {
  const now = dependencies.now ?? (() => new Date());
  const { native, web } = dependencies;
  const getKeys = web && createVapidKeyLoader(web.store, web.generateKeys);
  async function hasRecipients() {
    // A browser subscription lookup must never block a registered phone.
    if (await native?.hasRecipients()) return true;
    return !!web && (await web.store.listSubscriptions(web.ownerObjectId)).length > 0;
  }
  const log = (level: 'info' | 'warn', data: Record<string, string | number>) => {
    try { dependencies.logger?.[level]?.(data, 'push.system'); } catch { /* Logging cannot change delivery. */ }
  };

  async function send(request: SystemPushRequest, signal: AbortSignal): Promise<SystemPushOutcome> {
    const startedAt = now().getTime();
    const outcome = (status: SystemPushOutcome['status'], reason: string | null,
      attempted = 0, accepted = 0, statusCode: number | null = null,
      delivery: Pick<SystemPushOutcome, 'deliveryEvidence' | 'providerOutcome' | 'provider' | 'perOccurrence'> = {}): SystemPushOutcome => {
      log(status === 'failed' ? 'warn' : 'info', {
        reason: reason ?? 'none', attempted, accepted,
        durationMs: Math.max(0, now().getTime() - startedAt),
      });
      return { status, reason, attempted, accepted, statusCode, ...delivery };
    };

    if (signal.aborted) return outcome('skipped', 'aborted');
    async function sendWeb(request: SystemPushRequest) {
      if (!web || !getKeys) return outcome('skipped', 'no_subscription');
      const subscriptions = await web.store.listSubscriptions(web.ownerObjectId);
      if (subscriptions.length === 0) return outcome('skipped', 'no_subscription');
      if (signal.aborted) return outcome('skipped', 'aborted');
      const keys = await getKeys();
      if (signal.aborted) return outcome('skipped', 'aborted');
      const deliveries = await deliverToSubscriptions({
        store: web.store,
        subscriptions,
        payload: buildPushPayload(request, now()),
        keys,
        publicOrigin: web.publicOrigin,
        origin: request.origin,
        transport: web.transport ?? {
          fetch,
          now: () => now().getTime(),
          sleep: (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
        },
        send: web.send ?? sendWebPush,
        signal,
      });
      const accepted = deliveries.filter(({ accepted: didAccept }) => didAccept).length;
      const attempted = deliveries.reduce((total, delivery) => total + delivery.attempted, 0);
      const statusCode = deliveries.find(({ accepted: didAccept }) => didAccept)?.statusCode ??
        deliveries.find(({ statusCode: status }) => status !== null)?.statusCode ?? null;
      if (accepted > 0) return outcome('sent', null, attempted, accepted, statusCode, { provider: 'web_push' });
      if (signal.aborted) return outcome('skipped', 'aborted', attempted, accepted, statusCode);
      if (deliveries.length > 0 && deliveries.every(({ removed }) => removed)) {
        return outcome('skipped', 'no_subscription', attempted, accepted, statusCode, { provider: 'web_push' });
      }
      const rejected = deliveries.some(({ statusCode: status }) =>
        status !== null && status !== 404 && status !== 410 && status !== 429 && status < 500);
      return outcome(
        'failed',
        rejected ? 'provider_rejected' : 'provider_unavailable',
        attempted,
        accepted,
        statusCode,
        { provider: 'web_push' },
      );
    }
    try {
      const result = await native?.send(request, signal);
      if (!result) return await sendWeb(request);
      const perOccurrence = result.perOccurrence;
      const fallback = request.automaticOccurrences?.filter(o => perOccurrence?.[o.id]?.reason === 'no_subscription') ?? [];
      if (web && perOccurrence && fallback.length) {
        const webResult = await sendWeb(reminderBatch(request, fallback, now())).catch(() => outcome('failed', 'provider_unavailable'));
        for (const o of fallback) perOccurrence[o.id] = { status: webResult.status, reason: webResult.reason, statusCode: webResult.statusCode };
        const results = Object.values(perOccurrence);
        const summary = results.find(r => r.status === 'failed') ?? results.find(r => r.status === 'skipped') ?? results[0]!;
        return outcome(summary.status, summary.reason, result.attempted + webResult.attempted, result.accepted + webResult.accepted,
          summary.statusCode, { perOccurrence });
      }
      return outcome(result.status, result.reason, result.attempted, result.accepted, result.statusCode, {
        ...(perOccurrence ? { perOccurrence } : {}),
        ...(result.deliveryEvidence ? { deliveryEvidence: result.deliveryEvidence } : {}),
        ...(result.providerOutcome ? { providerOutcome: result.providerOutcome } : {}),
        ...(result.provider ? { provider: result.provider } : {}),
      });
    } catch {
      return request.ownerReminderDelivery
        ? outcome('skipped', 'delivery_evidence_unavailable')
        : outcome('failed', 'provider_unavailable');
    }
  }
  return { hasRecipients, send };
}
