import { notificationFields } from './notification-kind.js';
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { shouldRedact } from '../vault/index.js';
import type {
  ClaimedReplyNotificationDelivery,
  ReplyNotificationMessageState,
  ReplyNotificationStore,
} from '../database/reply-notification-store.js';
import type { ApprovalNotificationSender } from './approval-notifications.js';
import { markdownToPlainText, shortenAtWord } from './notification-text.js';

const replyCategory = 'jarvis.reply';
const redactedReply = 'New reply from Jarvis';
const previewTail = /[ \u200d]+$/u;
const retryBackoffMs = [1_000, 5_000, 20_000, 60_000] as const;
const maxApnsPayloadBytes = 4_096;
export const replyNotificationMaxAttempts = 5;

export interface ReplyNotificationInput {
  readonly sessionId: string;
  readonly messageId: string;
  /** Retained for older callers; durable delivery never reconstructs content from this callback. */
  readonly text?: string;
}

export interface ReplyNotificationWorker {
  readonly notify: (reply: ReplyNotificationInput) => void;
  /** Runs one bounded delivery pass and returns the recorded push state of `messageId`. */
  readonly deliverMessage?: (messageId: string, signal?: AbortSignal) => Promise<ReplyNotificationMessageState>;
  runOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

export interface ReplyNotificationWorkerOptions {
  readonly now?: () => number;
  readonly intervalMs?: number;
  readonly leaseMs?: number;
  readonly batchSize?: number;
}

function previewLine(text: string): string {
  return Array.from(markdownToPlainText(text), (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined &&
      (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f))
      ? ' '
      : character;
  }).join('').replace(/\s+/gu, ' ').trim();
}

function clipPreview(line: string, limit: number): string {
  const cleaned = line.replace(previewTail, '');
  return shortenAtWord(cleaned, (candidate) => Array.from(candidate).length <= limit) || redactedReply;
}

export function safeReplyNotificationPreview(text: string): string {
  const line = previewLine(text);
  return !line || shouldRedact(line) ? redactedReply : clipPreview(line, 160);
}

export function safeProactiveNotificationTitle(text: string | null | undefined): string | undefined {
  if (text == null) return undefined;
  const line = previewLine(text);
  return !line || shouldRedact(line) ? undefined : clipPreview(line, 60);
}

/** A push body that replaces the message text on the lock screen, for a message whose details belong in Chat only. */
export function safeProactiveNotificationBody(text: string | null | undefined): string | undefined {
  if (text == null) return undefined;
  const line = previewLine(text);
  return !line || shouldRedact(line) ? undefined : clipPreview(line, 100);
}

function fallbackProactiveTitle(input: {
  readonly notificationTitle?: string | null;
  readonly proactiveRunId?: string | null;
  readonly proactiveCategory?: string | null;
  readonly morningCheckIn?: boolean;
  readonly subscriptionSummary?: string | null;
}): string {
  const title = safeProactiveNotificationTitle(input.notificationTitle);
  if (title) return title;
  if (input.morningCheckIn) return 'Morning check-in';
  if (input.proactiveRunId?.startsWith('azure-cost:') || input.subscriptionSummary) return 'Azure costs';
  if (input.proactiveRunId?.startsWith('tibo-reset:')) return 'X account update';
  if (input.proactiveRunId === 'budget') return 'Proactive budget';
  const categoryTitles: Readonly<Record<string, string>> = {
    deadline: 'Deadline approaching',
    clash: 'Calendar conflict',
    travel: 'Travel update',
    todo: 'Task update',
    prep: 'Preparation update',
    news: 'News update',
    weather: 'Weather update',
    status: 'Status update',
    suggestion: 'Personal suggestion',
  };
  return input.proactiveCategory && Object.hasOwn(categoryTitles, input.proactiveCategory)
    ? categoryTitles[input.proactiveCategory]!
    : 'Proactive update';
}

function proactiveAlert(text: string, context: Parameters<typeof fallbackProactiveTitle>[0]): { title: string; body: string } {
  const body = markdownToPlainText(text)
    // Keep line breaks for APNs while removing non-display control characters.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, ' ')
    .trim();
  return { title: fallbackProactiveTitle(context), body: !body || shouldRedact(body) ? redactedReply : body };
}

type Presentation = Pick<ClaimedReplyNotificationDelivery,
  'reminderActions' | 'factory' | 'morningCheckIn' | 'interactive' | 'questionId' | 'undoId'>;

function replyPayload(input: Presentation & {
  readonly sessionId: string;
  readonly messageId: string;
  readonly alert: { readonly title: string; readonly body: string };
  readonly proactive?: boolean;
}): Buffer {
  const actionable = input.interactive && input.proactive && !input.factory && input.alert.body !== redactedReply;
  const questionId = actionable && input.questionId;
  const undoId = actionable && !questionId && input.undoId;
  return Buffer.from(JSON.stringify({
    aps: {
      alert: questionId || undoId ? { ...input.alert, subtitle: questionId ? 'Needs you' : 'Done for you' } : input.alert,
      category: questionId ? 'jarvis.question' : undoId ? 'jarvis.done' : replyCategory,
      ...notificationFields(input.factory ? 'factory' : input.morningCheckIn ? 'morning'
        : input.proactive ? 'proactive' : 'reply', input.reminderActions),
      // Answering a proactive message changes its group and buttons, never its original Focus or sound policy.
      ...(questionId ? { 'thread-id': 'jarvis.approval' } : {}),
      // A best-effort background wake so the app can recount its own icon badge; the server sends no number.
      'content-available': 1,
    },
    kind: 'reply',
    ...(questionId ? { questionID: questionId } : {}),
    ...(undoId ? { undoID: undoId } : {}),
    // Lets the app show the banner of a message Jarvis started, while it is open on another screen.
    ...(input.proactive ? { proactive: true } : {}),
    sessionID: input.sessionId,
    messageID: input.messageId,
  }));
}

function boundedProactivePayload(input: Presentation & {
  readonly sessionId: string;
  readonly messageId: string;
  readonly alert: { readonly title: string; readonly body: string };
}): Buffer {
  const fullPayload = replyPayload({ ...input, proactive: true });
  if (fullPayload.length <= maxApnsPayloadBytes) return fullPayload;

  const body = shortenAtWord(input.alert.body, (candidate) =>
    replyPayload({ ...input, proactive: true, alert: { ...input.alert, body: candidate } }).length <= maxApnsPayloadBytes);
  return replyPayload({ ...input, proactive: true, alert: { ...input.alert, body } });
}

export function serializeReplyNotificationEvidence(
  evidence: Readonly<Record<string, unknown>> | undefined,
): string | null {
  if (evidence === undefined) return null;
  const serialized = JSON.stringify(evidence);
  if (serialized === undefined || Buffer.byteLength(serialized) > 8192 || shouldRedact(serialized)) {
    throw new TypeError('Invalid reply notification evidence');
  }
  return serialized;
}

export function replyNotificationPayload(
  input: Pick<ClaimedReplyNotificationDelivery, 'sessionId' | 'messageId'> & Presentation & {
    readonly preview?: string;
    readonly text?: string;
    readonly proactiveText?: string | null;
    readonly subscriptionSummary?: string | null;
    readonly notificationTitle?: string | null;
    /** A privacy-safe push body chosen by the sender; the message text then stays in Chat. */
    readonly notificationBody?: string | null;
    readonly proactiveRunId?: string | null;
    readonly proactiveCategory?: string | null;
  },
): Buffer {
  const preview = input.preview ?? safeReplyNotificationPreview(input.text ?? '');
  if (!validId(input.sessionId) || !validId(input.messageId) || !preview.trim() || [...preview].length > 160) {
    throw new TypeError('Invalid reply notification');
  }
  if (input.proactiveText) {
    return boundedProactivePayload({
      ...input,
      alert: proactiveAlert(safeProactiveNotificationBody(input.notificationBody) ?? input.proactiveText, input),
    });
  }
  const alert = {
    title: input.subscriptionSummary ? 'Azure costs' : 'Jarvis',
    body: input.subscriptionSummary
      ? safeReplyNotificationPreview(input.subscriptionSummary)
      : preview,
  };
  return replyPayload({ ...input, alert });
}

/** The lock-screen alert a proactive message would get, built by the same payload code the worker uses. Only a rehearsal reads it. */
export function proactiveNotificationAlert(input: {
  readonly text: string;
  readonly notificationTitle?: string | null;
  readonly notificationBody?: string | null;
  readonly proactiveRunId?: string | null;
  readonly proactiveCategory?: string | null;
}): { readonly title: string; readonly body: string } {
  const payload = replyNotificationPayload({
    ...input, sessionId: '1', messageId: '1', preview: safeReplyNotificationPreview(input.text), proactiveText: input.text,
  });
  return (JSON.parse(payload.toString('utf8')) as { aps: { alert: { title: string; body: string } } }).aps.alert;
}

function validId(value: string): boolean {
  return /^[1-9]\d{0,18}$/u.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n;
}

export function replyNotificationRetryAt(attemptCount: number, now: number, expiresAt: number): number | null {
  if (!Number.isInteger(attemptCount) || attemptCount < 1 || attemptCount >= replyNotificationMaxAttempts) return null;
  return Math.min(now + retryBackoffMs[attemptCount - 1]!, expiresAt);
}

export function createReplyNotificationWorker(
  owner: string,
  services: {
    readonly store: ReplyNotificationStore;
    readonly sender: ApprovalNotificationSender;
  },
  logger: Pick<FastifyBaseLogger, 'info' | 'warn'>,
  options: ReplyNotificationWorkerOptions = {},
): ReplyNotificationWorker {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? 5_000;
  const batchSize = options.batchSize ?? 20;
  const leaseMs = options.leaseMs ?? Math.max(150_000, batchSize * 7_000);
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let rerun = false;
  let stopping = false;
  let controller = new AbortController();

  const runOnce = async (): Promise<number> => {
    const startedAt = now();
    const claimToken = randomUUID();
    const deliveries = await services.store.claimDue(
      owner,
      claimToken,
      new Date(startedAt),
      new Date(startedAt + leaseMs),
      batchSize,
    );
    let completed = 0;
    const invalidRegistrations = new Set<string>();
    for (const delivery of deliveries) {
      if (controller.signal.aborted) break;
      if (invalidRegistrations.has(delivery.registrationId)) continue;
      const payload = replyNotificationPayload(delivery);
      const expiresAt = delivery.expiresAt.getTime();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]);
      let outcome: 'accepted' | 'retry' | 'failed' | 'expired' | 'invalid_token' = 'failed';
      let result: Awaited<ReturnType<ApprovalNotificationSender['send']>>;
      try {
        result = await services.sender.send(
          delivery.deviceToken,
          payload,
          expiresAt,
          signal,
          delivery.notificationId,
        );
      } catch {
        if (controller.signal.aborted) break;
        result = { accepted: false, invalidToken: false, retryable: true };
      }
      const statusCode = result.statusCode ?? null;
      try {
        if (result.invalidToken) {
          await services.store.invalidateRegistration(
            owner,
            delivery.registrationId,
            delivery.id,
            delivery.claimToken,
            delivery.deviceToken,
            statusCode,
          );
          invalidRegistrations.add(delivery.registrationId);
          outcome = 'invalid_token';
        } else if (result.accepted) {
          await services.store.accepted(delivery.id, delivery.claimToken, statusCode);
          outcome = 'accepted';
        } else if (expiresAt <= now()) {
          await services.store.expired(delivery.id, delivery.claimToken, statusCode);
          outcome = 'expired';
        } else if (result.retryable) {
          const retryAt = replyNotificationRetryAt(delivery.attemptCount, now(), expiresAt);
          if (retryAt === null) {
            await services.store.failed(
              delivery.id, delivery.claimToken, 'retry_exhausted', statusCode,
            );
          } else {
            await services.store.retry(
              delivery.id, delivery.claimToken, new Date(retryAt), statusCode,
            );
            outcome = 'retry';
          }
        } else {
          await services.store.failed(
            delivery.id, delivery.claimToken, 'provider_rejected', statusCode,
          );
        }
      } catch {
        logger.warn('reply_notification.persistence_unavailable');
        continue;
      }
      completed += 1;
      logger.info({
        outcome,
        attempt: delivery.attemptCount,
        ...(statusCode === null ? {} : { statusCode }),
      }, 'reply_notification.delivery_outcome');
    }
    return completed;
  };

  const run = (): void => {
    if (running) {
      rerun = true;
      return;
    }
    running = (async () => {
      try { await runOnce(); }
      catch { logger.warn('reply_notification.delivery_unavailable'); }
    })()
      .finally(() => {
        running = undefined;
        if (rerun && !stopping) {
          rerun = false;
          run();
        }
      });
  };

  return {
    notify: () => { if (!stopping) run(); },
    async deliverMessage(messageId: string, signal?: AbortSignal): Promise<ReplyNotificationMessageState> {
      const read = (): Promise<ReplyNotificationMessageState> => services.store.messageDeliveryState
        ? services.store.messageDeliveryState(owner, messageId, signal).catch(() => 'queued' as const)
        : Promise.resolve('queued' as const);
      if (stopping || signal?.aborted) return read();
      const wait = (async () => {
        if (running) await running.catch(() => undefined);
        if (!stopping && !signal?.aborted) {
          run();
          await running?.catch(() => undefined);
        }
      })();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          wait,
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, 4_000);
            timeout.unref();
            if (signal) {
              onAbort = () => { resolve(); };
              signal.addEventListener('abort', onAbort, { once: true });
            }
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      }
      return read();
    },
    runOnce,
    start() {
      if (timer || stopping) return;
      controller = new AbortController();
      timer = setInterval(run, intervalMs);
      timer.unref();
      run();
    },
    async stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      controller.abort();
      await running;
      stopping = false;
    },
  };
}
