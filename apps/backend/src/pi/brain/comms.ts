import { createHash, randomUUID } from 'node:crypto';
import type { ConversationStore } from '../../core/conversation-store.js';
import type { PiProactiveEvidence } from '../store.js';
import { copenhagenDayStart } from '../../proactive/time.js';
import { shouldRedact } from '../../vault/index.js';
import type { PiBrainRun } from '../turns.js';
import { safeProactiveNotificationTitle } from '../../push/reply-notifications.js';

/** An exact guard on how often the brain may speak on its own. A chat message always pushes, so the limit is on messages. */
export const MAX_BRAIN_MESSAGES_PER_DAY = 8;
export const MAX_BRAIN_MESSAGE_CHARACTERS = 1_500;

export class BrainCommsRefusal extends Error {
  /** `duplicate`: Dan already has exactly this today. Anything else is a refusal that may pass later. */
  constructor(message: string, readonly reason: 'duplicate' | 'daily_limit' | 'other' = 'other') {
    super(message);
    this.name = 'BrainCommsRefusal';
  }
}

export interface BrainCommsOptions {
  readonly conversations: Pick<ConversationStore, 'getHistory' | 'getSession' | 'createSession' | 'addMessage'> & {
    readonly addProactiveMessage?: ConversationStore['addProactiveMessage'];
  };
  readonly ownerObjectId: string;
  readonly pushEnabled?: boolean;
  /** The one push path of a finished chat message (iOS push, mirrored to the Watch by the phone). Called exactly once per message. */
  readonly push: (message: { sessionId: string; messageId: string; text: string }) => void;
  /** Tells an open app to refresh its chat history. */
  readonly announce: () => void;
  readonly now: () => Date;
}

const hash = (text: string) => createHash('sha256').update(text.trim().replace(/\s+/gu, ' ').toLowerCase()).digest('hex');

export function safeActionConfirmation(action: {
  readonly tool: string;
  readonly confirmation: string;
  readonly certainty: 'confirmed' | 'reported';
}): string {
  if (!shouldRedact(action.confirmation)) return action.confirmation;
  return action.certainty === 'reported'
    ? `The connected ${action.tool} service reported success, but sensitive result details were withheld.`
    : `${action.tool} completed successfully, but sensitive result details were withheld.`;
}

/**
 * The chat store's atomic write `THROW`s these SQL errors on purpose (database/conversation-store.ts): the situation evidence changed
 * before delivery (51002), or another message held the admission lock too long (51001). Nothing was stored, so the brain is told in
 * words instead of getting a masked failure. (51002 also means "reply notification turn unavailable", which a brain message never asks for.)
 */
function storeRefusal(error: unknown): BrainCommsRefusal | undefined {
  const number = (error as { number?: unknown } | null)?.number;
  if (number === 51002) {
    return new BrainCommsRefusal('The evidence behind this message changed just before delivery. Nothing was sent; check the current situation and try again if it still matters.');
  }
  if (number === 51001) {
    return new BrainCommsRefusal('Another message to Dan was still being delivered. Nothing was sent; try again in a moment.');
  }
  if (number === 51003) {
    return new BrainCommsRefusal('The action notifications were already delivered or claimed elsewhere. Nothing was sent.', 'duplicate');
  }
  return undefined;
}

/**
 * The brain's voice: a chat message from Jarvis, stored in the owner's conversation and pushed. There are no tiers and no
 * second channel: what the brain decides to say is a chat message, and a chat message always pushes. A message that cannot be
 * stored is not pushed, and a failure is reported, never swallowed.
 */
export function createBrainComms(options: BrainCommsOptions) {
  // Admission (the daily count and the repeat check) and recording must not interleave, or parallel sends would all pass.
  let admission: Promise<unknown> = Promise.resolve();
  async function admit(input: {
    readonly text: string;
    readonly notificationTitle?: string;
    readonly evidence?: readonly PiProactiveEvidence[] | Readonly<Record<string, unknown>>;
    readonly followUpIds?: readonly string[];
    readonly notificationEvidence?: Readonly<Record<string, unknown>>;
    /** Receipts whose confirmations are in `text`. They are covered in the same transaction that stores the message. */
    readonly actionIds?: readonly string[];
    /** Set by a recovery delivery that holds the receipts' lease: the write is refused unless every id is still leased to it. */
    readonly actionClaimToken?: string;
    /** A durable-action receipt is mandatory and idempotent per wake, so it is not blocked by the digest quota. */
    readonly actionReceipt?: boolean;
  }, run: PiBrainRun, signal: AbortSignal): Promise<{
    messageId: string; sessionId: string; delivery: 'queued' | 'disabled' | 'existing';
  }> {
    const at = options.now();
    const text = input.text.trim();
    if (!text) throw new BrainCommsRefusal('The message is empty. Nothing was sent.');
    if (Array.from(text).length > MAX_BRAIN_MESSAGE_CHARACTERS) {
      throw new BrainCommsRefusal(`The message is longer than ${MAX_BRAIN_MESSAGE_CHARACTERS} characters. Say less. Nothing was sent.`);
    }
    if (shouldRedact(text)) throw new BrainCommsRefusal('Secrets and credentials are never sent. Nothing was sent.');
    // Owner subscriptions have stable event IDs. A replay or updated wording must reuse the receipt.
    const subscription = /^(?:azure-cost:\d{4}-\d{2}-\d{2}|tibo-reset:[1-9]\d{0,19})$/u.test(run.runId);
    const watchFinding = /^x-watch-finding:[0-9a-f]{32}$/u.test(run.runId);
    // A receipt message is identified by its run and exact action set: a retry reuses it, a later group of the same run is a new message.
    const actionSet = [...new Set((input.actionIds ?? []).map(id => id.toLowerCase()))].sort().join(',');
    const textHash = hash(input.actionReceipt ? `autonomous-actions:${run.runId}:${actionSet}` : subscription || watchFinding ? run.runId : text);
    const evidence = (Array.isArray(input.evidence) ? input.evidence : []).map((entry) => ({
      ...entry,
      origin: entry.origin ?? 'event',
      materialHash: entry.materialHash ?? null,
    }));
    if (!options.conversations.addProactiveMessage) {
      throw new BrainCommsRefusal('The chat continuation ledger is unavailable, so nothing was sent.');
    }

    // The owner has one chat feed: the message goes into the session of the latest message, or into a new one when there is none.
    const latest = (await options.conversations.getHistory({ limit: 1, excludeRuntimeTests: true })).messages[0];
    const session = latest
      ? await options.conversations.getSession(latest.sessionId)
      : await options.conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: options.ownerObjectId });
    if (!session) throw new BrainCommsRefusal('The chat session could not be found. Nothing was sent.');
    let message: Awaited<ReturnType<ConversationStore['addMessage']>>;
    let newlyStored: boolean;
    let delivery: 'queued' | 'disabled' | 'existing' = options.pushEnabled === false ? 'disabled' : 'queued';
    const baseNotificationEvidence: Readonly<Record<string, unknown>> | undefined =
      input.notificationEvidence ??
      (input.evidence !== undefined && !Array.isArray(input.evidence)
        ? input.evidence as Readonly<Record<string, unknown>>
        : undefined);
    const notificationTitle = safeProactiveNotificationTitle(input.notificationTitle);
    const notificationEvidence = notificationTitle === undefined
      ? baseNotificationEvidence
      : { ...baseNotificationEvidence, notificationTitle };
    {
      const atomic = await options.conversations.addProactiveMessage({
        signal,
        sessionId: session.id,
        text,
        model: 'pi',
        language: session.language,
        ownerObjectId: options.ownerObjectId,
        runId: run.runId,
        textHash,
        evidence,
        followUpIds: input.followUpIds ?? [],
        ...(input.actionIds?.length ? {
          actionReceipts: {
            actionIds: input.actionIds,
            ...(input.actionClaimToken === undefined ? {} : { claimToken: input.actionClaimToken }),
          },
        } : {}),
        ...(options.pushEnabled === false ? {} : {
          replyNotification: {
            ownerObjectId: options.ownerObjectId,
            ...(notificationTitle === undefined ? {} : { notificationTitle }),
            ...(notificationEvidence === undefined ? {} : { evidence: notificationEvidence }),
          },
        }),
        at,
        dayStart: copenhagenDayStart(at),
        maxMessages: subscription || input.actionReceipt ? Number.MAX_SAFE_INTEGER : MAX_BRAIN_MESSAGES_PER_DAY,
      }).catch((error: unknown) => { throw storeRefusal(error) ?? error; });
      if (atomic.status === 'daily_limit') {
        throw new BrainCommsRefusal(`I have already messaged Dan ${MAX_BRAIN_MESSAGES_PER_DAY} times today, which is the limit. Nothing was sent; put it in a note for tomorrow.`, 'daily_limit');
      }
      if (atomic.status === 'duplicate') {
        throw new BrainCommsRefusal('Dan was already told exactly this today. Nothing was sent.', 'duplicate');
      }
      if (atomic.status === 'session_missing') {
        throw new BrainCommsRefusal('The chat session could not be found. Nothing was sent.');
      }
      message = atomic.message;
      newlyStored = atomic.status === 'stored';
      if (atomic.status === 'existing') delivery = 'existing';
    }
    if (!message) throw new BrainCommsRefusal('The chat could not store the message. Nothing was sent.');
    if (newlyStored) {
      const eventRefs = [...new Set(evidence.flatMap(entry =>
        entry.origin === 'event' && entry.ref ? [entry.ref] : []))];
      run.sent.push({ title: notificationTitle ?? null, text, messageId: message.id,
        ...(eventRefs.length ? { eventRefs } : {}), ...(input.actionIds?.length ? { actionIds: [...input.actionIds] } : {}) });
      options.announce();
      if (options.pushEnabled !== false) {
        options.push({ sessionId: session.id, messageId: message.id, text });
      }
    }
    return { messageId: message.id, sessionId: session.id, delivery };
  }
  return {
    send(input: {
      readonly text: string;
      readonly notificationTitle?: string;
      readonly evidence?: readonly PiProactiveEvidence[] | Readonly<Record<string, unknown>>;
      readonly followUpIds?: readonly string[];
      readonly notificationEvidence?: Readonly<Record<string, unknown>>;
      readonly actionIds?: readonly string[];
      readonly actionClaimToken?: string;
      readonly actionReceipt?: boolean;
    }, run: PiBrainRun, signal: AbortSignal): Promise<{
      messageId: string; sessionId: string; delivery: 'queued' | 'disabled' | 'existing';
    }> {
      const turn = admission.then(() => admit(input, run, signal), () => admit(input, run, signal));
      admission = turn.catch(() => undefined);
      return turn;
    },
  };
}

export type BrainComms = ReturnType<typeof createBrainComms>;
export const newRunId = () => randomUUID();
