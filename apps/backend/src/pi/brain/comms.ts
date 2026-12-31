import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as pauseFor } from 'node:timers/promises';
import type { ConversationStore, ProactiveToldCheck } from '../../core/conversation-store.js';
import type { PiProactiveEvidence } from '../store.js';
import { copenhagenDayStart } from '../../proactive/time.js';
import { contentOf } from '../../proactive/events/content.js';
import { effectiveDailyOutreachLimit } from '../../proactive/preferences.js';
import { shouldRedact } from '../../vault/index.js';
import type { MessageNeed, PiBrainRun } from '../turns.js';
import { deliveredActionKey, type PiActionCertainty } from '../../database/pi-action-receipts.js';
import { isTransientSqlTransactionError } from '../../database/sql-error.js';
import { boundedConfirmation } from '../action-outcome.js';
import { safeProactiveNotificationBody, safeProactiveNotificationTitle } from '../../push/reply-notifications.js';

/** An exact guard on how often the brain may speak on its own. Receipts of durable actions are not counted: they are mandatory. */
export const MAX_BRAIN_MESSAGES_PER_DAY = 8;
export const MAX_BRAIN_MESSAGE_CHARACTERS = 1_500;
/** Runs of the message transaction for one send when SQL Server rolls it back for a passing reason (#2527). */
export const MESSAGE_SAVE_ATTEMPTS = 3;
const MESSAGE_SAVE_PAUSE_MS = [100, 400] as const;

export class BrainCommsRefusal extends Error {
  /**
   * `duplicate`: Dan already has exactly this today. `covered`: he was already told what it is about. Anything else is a refusal
   * that may pass later.
   */
  constructor(message: string, readonly reason: 'duplicate' | 'covered' | 'daily_limit' | 'other' = 'other') {
    super(message);
    this.name = 'BrainCommsRefusal';
  }
}

export type BrainPushState = 'sent' | 'queued' | 'refused' | 'failed' | 'no_devices' | 'disabled' | 'existing';

export interface BrainCommsOptions {
  readonly conversations: Pick<ConversationStore, 'getHistory' | 'getSession' | 'createSession' | 'addMessage'> & {
    readonly takeInboxReview?: ConversationStore['takeInboxReview'];
    readonly finishInboxReview?: ConversationStore['finishInboxReview'];
    readonly addProactiveMessage?: ConversationStore['addProactiveMessage'];
  };
  readonly ownerObjectId: string;
  readonly pushEnabled?: boolean;
  /** The one push path of a finished chat message (iOS push, mirrored to the Watch by the phone). Called exactly once per message. */
  readonly push: (
    message: { sessionId: string; messageId: string; text: string },
    signal?: AbortSignal,
  ) => void | Promise<Exclude<BrainPushState, 'disabled' | 'existing'> | void>;
  /** Tells an open app to refresh its chat history. */
  readonly announce: () => void;
  readonly now: () => Date;
  /** Owner's configured daily proactive outreach limit (`0..24`, default 8). Exempts mandatory action receipts and owner subscriptions. */
  readonly dailyOutreachLimit?: () => Promise<number> | number;
  /** Records the real outcome of the push for a PI outreach-history row. Never called for a push that was only queued. */
  readonly recordOutreachDelivery?: (
    outreachId: string,
    delivery: ReadonlyArray<{ channel: string; status: 'sent' | 'failed' | 'skipped'; reason: string | null }>,
    pushedAt: Date | null,
  ) => Promise<void> | void;
  /** The wait between two runs of the message transaction. Tests pass an immediate one. */
  readonly pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const hash = (text: string) => createHash('sha256').update(text.trim().replace(/\s+/gu, ' ').toLowerCase()).digest('hex');

/** The text of a receipt line, with sensitive details replaced by a sentence that still says how sure Jarvis is. It never names a tool. */
export function safeActionConfirmation(action: {
  readonly confirmation: string;
  readonly certainty: PiActionCertainty;
}): string {
  if (!shouldRedact(action.confirmation)) return action.confirmation;
  if (action.certainty === 'reported') return 'A connected service reported success for a change I asked for, and sensitive details were withheld.';
  if (action.certainty === 'unconfirmed') return 'I tried to make a change for you but could not confirm it, and sensitive details were withheld. It may have happened, so please check.';
  if (action.certainty === 'failed') return 'I tried to make a change for you, but it reported an error and sensitive details were withheld.';
  return 'I made a change for you, but sensitive details were withheld.';
}

export const RECENT_ACTION_WINDOW_MS = 24 * 60 * 60_000;

export interface DeliveredActionSnapshot {
  readonly certainty: PiActionCertainty;
  readonly confirmation: string;
  readonly createdAt: Date;
}

/**
 * Reconciles wake action receipts before delivering them:
 * Merges a `failed` receipt that repeats the same action in the same words (within the wake or continuing from a delivered
 * receipt less than 24 hours old) so the owner is told once until the failure changes, recovers, or ages past 24 hours.
 */
export function reconcileWakeActions<T extends { readonly tool: string; readonly certainty: PiActionCertainty;
  readonly confirmation: string; readonly jobKey?: string; readonly operationKey?: string }>(
  actions: readonly T[],
  prior?: ReadonlyMap<string, DeliveredActionSnapshot>,
  now: Date = new Date(),
): { readonly kept: T[]; readonly dropped: T[] } {
  const seen = new Map<string, DeliveredActionSnapshot>();
  if (prior) {
    for (const [key, snapshot] of prior) {
      if (now.getTime() - snapshot.createdAt.getTime() < RECENT_ACTION_WINDOW_MS) {
        seen.set(key, snapshot);
      }
    }
  }
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const action of actions) {
    const key = deliveredActionKey(action);
    if (action.certainty === 'failed') {
      const previous = seen.get(key);
      if (previous?.certainty === 'failed' && previous.confirmation === action.confirmation) {
        dropped.push(action);
        continue;
      }
    }
    kept.push(action);
    seen.set(key, { certainty: action.certainty, confirmation: action.confirmation, createdAt: now });
  }
  return { kept, dropped };
}

function findingVersion(run: PiBrainRun, entry: PiProactiveEvidence) {
  const basis = entry.origin === 'event' && entry.ref ? run.basis?.get(entry.ref) : undefined;
  return JSON.stringify([entry.source, basis?.identity ?? entry.identity ?? entry.ref,
    basis?.version ?? entry.materialHash ?? entry.observedAt ?? entry.ref]);
}

// Only use fields from the cited, current server event. A move can change just
// the location or end time, and a mail subject does not include its snippet.
function serverFact(run: PiBrainRun, entry: PiProactiveEvidence) {
  const id = entry.origin === 'event' && entry.ref;
  const label = entry.label?.trim();
  if (!id) return label;
  if (run.watchChanges?.some(event => event.id === id)) return run.readChanges?.get(id);
  const event = run.changes?.get(id);
  if (!event) return label;
  if (event.source === 'mail' && event.kind === 'message.new') return contentOf(event.detail);
  if (event.source !== 'calendar' || event.kind !== 'event.moved') return label;
  const fields: string[] = [];
  for (const [field, previous, title] of [
    ['start', 'previousStart', 'Start'], ['end', 'previousEnd', 'End'], ['location', 'previousLocation', 'Place'],
  ] as const) {
    const before = event.detail[previous], after = event.detail[field];
    if (before === undefined || before === after) continue;
    if ((before != null && typeof before !== 'string') || (after != null && typeof after !== 'string')) return;
    fields.push(`${title}: ${before || '—'} → ${after || '—'}`);
  }
  return fields.length ? [label, ...fields].join('\n') : undefined;
}

// Only complete facts from the authorized server tuples count as delivered. A
// watch change requires its verified source link, not just the watch title.
export function citedFacts(run: PiBrainRun, evidence: readonly PiProactiveEvidence[], space: number) {
  const rendered: PiProactiveEvidence[] = [];
  const sent = new Set(run.sent.flatMap(message => message.eventRefs ?? []));
  const told = new Set((run.evidence ?? []).filter(e => e.origin === 'event' && e.ref && sent.has(e.ref))
    .map(e => findingVersion(run, e)));
  const facts = new Map<string, string>();
  for (const entry of evidence) {
    const id = entry.origin === 'event' && entry.ref;
    const version = findingVersion(run, entry);
    if (id && (sent.has(id) || told.has(version))) {
      (run.previouslyTold ??= new Set()).add(id);
      continue;
    }
    const fact = serverFact(run, entry);
    if (!fact || shouldRedact(fact) || shouldRedact(JSON.stringify(entry))) continue;
    const key = id || version;
    if (!facts.has(key)) {
      const length = Array.from(fact).length + (facts.size ? 1 : 0);
      if (length > space) continue;
      space -= length;
      facts.set(key, fact);
    }
    rendered.push(entry);
  }
  const included = new Set(rendered.map(entry => entry.ref));
  for (const entry of evidence) {
    if (entry.origin === 'event' && entry.ref && !included.has(entry.ref) && !run.previouslyTold?.has(entry.ref)) {
      (run.pendingFindings ??= new Set()).add(entry.ref);
    }
  }
  return { text: [...facts.values()].join('\n'), evidence: rendered };
}

type ActionReceiptLine = { readonly confirmation: string; readonly certainty: PiActionCertainty };

const succeededCertainty = (certainty: PiActionCertainty) => certainty === 'confirmed' || certainty === 'reported';

/**
 * The chat text of a group of receipts. One change is its line alone, since the line already says whether it is done or to be checked.
 * Several are a short lead and one bullet each. Confirmed and service-acknowledged results lead as done; unconfirmed outcomes still ask to check.
 */
export function actionReceiptText(actions: readonly ActionReceiptLine[]): string {
  const lines = actions.map(action => boundedConfirmation(safeActionConfirmation(action)));
  if (lines.length === 1) return lines[0]!;
  const prefix = actions.every(action => succeededCertainty(action.certainty))
    ? 'What I changed on my own:'
    : actions.some(action => action.certainty === 'unconfirmed')
      ? 'What I did on my own. Please check the lines that say I could not confirm them:'
      : 'What I tried on my own:';
  return `${prefix}\n${lines.map(line => `• ${line}`).join('\n')}`;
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

export interface BrainCommsSend {
  readonly reviewAfter?: 'scheduled' | 'catchup';
  /** A check-in with receipts and its plain fallback share the same atomic delivery key. */
  readonly checkInText?: string;
  readonly text: string;
  readonly notificationTitle?: string;
  /** The lock-screen body. Without it a push shows the message text itself; a receipt always sets a generic one. */
  readonly notificationBody?: string;
  readonly evidence?: readonly PiProactiveEvidence[] | Readonly<Record<string, unknown>>;
  readonly followUpIds?: readonly string[];
  readonly notificationEvidence?: Readonly<Record<string, unknown>>;
  /** Receipts whose confirmations are in `text`. They are covered in the same transaction that stores the message. */
  readonly actionIds?: readonly string[];
  /** Set by a recovery delivery that holds the receipts' lease: the write is refused unless every id is still leased to it. */
  readonly actionClaimToken?: string;
  /** A durable-action receipt is mandatory and idempotent per wake, so it is not blocked by the digest quota or counted in it. */
  readonly actionReceipt?: boolean;
  /** A receipt-based replacement for a mixed report uses the action key but keeps ordinary outreach limits. */
  readonly receiptSummary?: boolean;
  readonly findingReport?: boolean;
  /** A server notice keyed by the resume event. It still counts toward the daily limit. */
  readonly unfinishedAction?: boolean;
  /** The message is always stored. `push: false` sends no push; otherwise the push is queued at once, at any hour. */
  readonly delivery?: { readonly push: boolean };
  /** What the message asks of Dan, recorded on the run so a wake's messages can be counted by it (#2412). */
  readonly needs?: MessageNeed;
  readonly answerOptions?: readonly string[];
  /** Refuses the message when Dan was already told what it is about. */
  readonly toldCheck?: ProactiveToldCheck;
}

export interface BrainCommsSent {
  messageId: string;
  sessionId: string;
  delivery: BrainPushState;
  /** The stored words, when an earlier send under the same key stored other words than these. */
  storedText?: string;
}

/**
 * The brain's voice: a chat message from Jarvis, stored in the owner's conversation and, by default, pushed. There are no tiers and no
 * second channel: what the brain decides to say is a chat message. The message is always stored; the push follows the delivery
 * policy of the caller (`delivery`): none when the brain is switched off, otherwise immediate. A message that
 * cannot be stored is not pushed, and a failure is reported, never swallowed.
 */
export function createBrainComms(options: BrainCommsOptions) {
  // Admission (the daily count and the repeat check) and recording must not interleave, or parallel sends would all pass.
  let admission: Promise<unknown> = Promise.resolve();
  async function admit(input: BrainCommsSend, run: PiBrainRun, signal: AbortSignal): Promise<BrainCommsSent> {
    const at = options.now();
    const text = input.text.trim();
    if (!text) throw new BrainCommsRefusal('The message is empty. Nothing was sent.');
    if (Array.from(text).length > MAX_BRAIN_MESSAGE_CHARACTERS) {
      throw new BrainCommsRefusal(`The message is longer than ${MAX_BRAIN_MESSAGE_CHARACTERS} characters. Say less. Nothing was sent.`);
    }
    if (shouldRedact(text)) throw new BrainCommsRefusal('Secrets and credentials are never sent. Nothing was sent.');
    // Owner subscriptions have stable event IDs. A replay or updated wording must reuse the receipt.
    const subscription = /^(?:azure-cost:\d{4}-\d{2}-\d{2}(?::fallback)?|tibo-reset:[1-9]\d{0,19})$/u.test(run.runId);
    // The amount changes between workers. The month and state identify the notice, without exempting it from outreach limits.
    const budgetNotice = /^budget:\d{4}-\d{2}:(?:warn|exhausted)$/u.test(run.runId);
    const legacyNotice = /^legacy-tasks:(?:Personal|Work)$/u.test(run.runId);
    const watchFinding = /^x-watch-finding:[0-9a-f]{32}$/u.test(run.runId);
    // A receipt message is identified by its run and exact action set: a retry reuses it, a later group of the same run is a new message.
    const actionSet = [...new Set((input.actionIds ?? []).map(id => id.toLowerCase()))].sort().join(',');
    const evidence = (Array.isArray(input.evidence) ? input.evidence : []).map((entry) => ({
      ...entry,
      ...(entry.origin === 'event' && entry.ref && run.workKeys?.has(entry.ref) ? { workKey: run.workKeys.get(entry.ref) } : {}),
      origin: entry.origin ?? 'event',
      materialHash: entry.materialHash ?? null,
    }));
    const versions = input.findingReport ? [...new Set(evidence.map(e => findingVersion(run, e)))].sort() : [];
    const messageHash = hash(input.actionReceipt || (input.receiptSummary && actionSet)
      ? `autonomous-actions:${run.runId}:${actionSet}`
      : subscription || watchFinding || budgetNotice ? run.runId
      : versions.length ? JSON.stringify(['findings', versions]) : input.checkInText?.trim() ?? text);
    // Use the ordinary atomic run/hash receipt. A paraphrase next week still refers to the same uncertainty.
    const subjects = evidence.map(entry => {
      const basis = entry.ref ? run.basis?.get(entry.ref) : undefined;
      return [entry.source, basis?.identity ?? entry.identity ?? entry.ref,
        basis?.version ?? entry.materialHash ?? entry.ref] as const;
    });
    const main = subjects.find(([source]) => source === 'mail') ?? subjects[0];
    const doubt = input.needs === 'unsure' && main?.[1] && !watchFinding && !input.actionIds?.length
      ? createHash('sha256').update(JSON.stringify(['unsure', ...main])).digest('hex') : undefined;
    // pi_message.run_id is char(36). A watch finding's run name is 48 characters, so it is stored in a 36-character form that keeps the
    // whole finding id (#2527); its text hash still comes from the full name.
    const runId = doubt ? 'doubt:' + doubt.slice(0, 30) : watchFinding ? 'xwf:' + run.runId.slice('x-watch-finding:'.length) : run.runId;
    const textHash = input.unfinishedAction ? hash('unfinished:' + run.runId) : doubt ?? messageHash;
    if (!options.conversations.addProactiveMessage) {
      throw new BrainCommsRefusal('The chat continuation ledger is unavailable, so nothing was sent.');
    }

    // The owner has one chat feed: the message goes into the session of the latest message, or into a new one when there is none.
    const latest = (await options.conversations.getHistory({ limit: 1, excludeRuntimeTests: true, omitBlocks: true })).messages[0];
    const previous = latest && await options.conversations.getSession(latest.sessionId);
    if (latest && !previous) throw new BrainCommsRefusal('The chat session could not be found. Nothing was sent.');
    // Chat can display a closed session or a Voice transcript but cannot take a turn there. Place the
    // question itself in a writable conversation in the same feed, so its reply never has to move.
    const question = input.needs === 'decision' || input.needs === 'unsure';
    const session = !previous || (question && (previous.channel !== 'chat' || previous.endedAt || previous.runtimeTest))
      ? await options.conversations.createSession({ channel: 'chat', language: previous?.language ?? 'en', ownerObjectId: options.ownerObjectId })
      : previous;
    let message: Awaited<ReturnType<ConversationStore['addMessage']>>;
    let newlyStored: boolean;
    let pushDeliveries: number | undefined;
    let outreachId: string | undefined;
    const pushAllowed = options.pushEnabled !== false && input.delivery?.push !== false;
    let delivery: BrainPushState = pushAllowed ? 'queued' : 'disabled';
    const baseNotificationEvidence: Readonly<Record<string, unknown>> | undefined =
      input.notificationEvidence ??
      (input.evidence !== undefined && !Array.isArray(input.evidence)
        ? input.evidence as Readonly<Record<string, unknown>>
        : undefined);
    const notificationTitle = safeProactiveNotificationTitle(input.notificationTitle);
    const notificationBody = safeProactiveNotificationBody(input.notificationBody);
    const notificationEvidence = notificationTitle === undefined && notificationBody === undefined
      ? baseNotificationEvidence
      : {
        ...baseNotificationEvidence,
        ...(notificationTitle === undefined ? {} : { notificationTitle }),
        ...(notificationBody === undefined ? {} : { notificationBody }),
      };
    {
      type Save = NonNullable<BrainCommsOptions['conversations']['addProactiveMessage']>;
      const pause = options.pause ?? ((ms: number, wait: AbortSignal) => pauseFor(ms, undefined, { signal: wait }));
      const configuredDailyLimit = options.dailyOutreachLimit
        ? effectiveDailyOutreachLimit({ dailyOutreachLimit: await options.dailyOutreachLimit() })
        : MAX_BRAIN_MESSAGES_PER_DAY;
      await run.work?.delivery(runId, textHash, evidence.flatMap(e => e.origin === 'event' && e.ref ? [e.ref] : []));
      const saveInput = {
        ...(input.reviewAfter ? { reviewAfter: input.reviewAfter } : {}),
        signal,
        sessionId: session.id,
        text,
        model: 'pi',
        ...(question ? { questionOptions: input.answerOptions ?? [] } : {}),
        language: session.language,
        ownerObjectId: options.ownerObjectId,
        runId, textHash,
        evidence,
        followUpIds: input.followUpIds ?? [],
        ...(input.actionIds?.length ? {
          actionReceipts: {
            actionIds: input.actionIds,
            ...(input.actionClaimToken === undefined ? {} : { claimToken: input.actionClaimToken }),
          },
        } : {}),
        ...(pushAllowed ? {
          replyNotification: {
            ownerObjectId: options.ownerObjectId,
            ...(notificationTitle === undefined ? {} : { notificationTitle }),
            ...(notificationEvidence === undefined ? {} : { evidence: notificationEvidence }),
          },
        } : {}),
        ...(input.actionReceipt ? { actionReceipt: true } : {}),
        ...(input.toldCheck ? { toldCheck: input.toldCheck } : {}),
        ...(options.dailyOutreachLimit && !(subscription || legacyNotice || input.actionReceipt)
          ? { dailyLimitFromSettings: true } : {}),
        ...(input.actionReceipt ? {} : {
          outreachHistory: {
            tier: 'medium' as const,
            title: notificationTitle ?? text,
            why: 'Sent by PI after its own review of what matters now.',
            category: 'status',
            eventIds: [...new Set(evidence.flatMap(entry => entry.origin === 'event' && entry.ref ? [entry.ref] : []))],
          },
        }),
        at,
        dayStart: copenhagenDayStart(at),
        maxMessages: subscription || legacyNotice || input.actionReceipt ? Number.MAX_SAFE_INTEGER : configuredDailyLimit,
      } satisfies Parameters<Save>[0];
      // The store runs the whole message transaction and rolls it back on any error, so running it again is a fresh attempt. Its first
      // read finds the run and text hash receipt of an attempt that did commit, so a retry never stores the message twice.
      let atomic: Awaited<ReturnType<Save>>;
      for (let attempt = 1; ; attempt++) {
        try {
          if (attempt > 1 && run.holdsLease && !await run.holdsLease()) throw new Error('PI delivery no longer owned');
          atomic = await options.conversations.addProactiveMessage(saveInput);
          break;
        } catch (error) {
          const refusal = storeRefusal(error);
          if (refusal) throw refusal;
          // A journalled send still has the finding in memory. Give an unknown admission
          // reply one same-receipt lookup/retry before falling back to delivery_failed.
          const retryAdmission = run.work && attempt === 1;
          if (attempt >= MESSAGE_SAVE_ATTEMPTS || signal.aborted || (!retryAdmission && !isTransientSqlTransactionError(error))) throw error;
          await pause(MESSAGE_SAVE_PAUSE_MS[attempt - 1] ?? MESSAGE_SAVE_PAUSE_MS.at(-1)!, signal);
        }
      }
      if (atomic.status === 'daily_limit') {
        const limit = atomic.limit ?? configuredDailyLimit;
        if (limit === 0) {
          throw new BrainCommsRefusal('Proactive outreach messages are disabled by the daily outreach limit (0). Nothing was sent.', 'daily_limit');
        }
        throw new BrainCommsRefusal(`I have already messaged Dan ${limit} times today, which is the limit. Nothing was sent; put it in a note for tomorrow.`, 'daily_limit');
      }
      if (atomic.status === 'duplicate') {
        throw new BrainCommsRefusal('Dan was already told exactly this today. Nothing was sent; send a message only if it says something new.', 'duplicate');
      }
      if (atomic.status === 'already_told') {
        throw new BrainCommsRefusal(`Message ${atomic.earlier.ids[0]} was already delivered. Nothing was repeated.`, 'covered');
      }
      if (atomic.status === 'session_missing') {
        throw new BrainCommsRefusal('The chat session could not be found. Nothing was sent.');
      }
      message = atomic.message;
      newlyStored = atomic.status === 'stored';
      if (atomic.status === 'stored') {
        pushDeliveries = atomic.pushDeliveries;
        outreachId = atomic.outreachId;
      }
      if (atomic.status === 'existing') {
        delivery = 'existing';
        // A receipt key can be reused with a different set of accompanying
        // findings. The committed evidence alone owns those versions.
        const stored = atomic.evidence ?? [];
        for (const entry of evidence) {
          if (entry.origin !== 'event' || !entry.ref || !entry.workKey) continue;
          if (!stored.some(saved => saved.workKey === entry.workKey)) (run.pendingFindings ??= new Set()).add(entry.ref);
        }
      }
    }
    if (!message) throw new BrainCommsRefusal('The chat could not store the message. Nothing was sent.');
    if (newlyStored) {
      const eventRefs = [...new Set(evidence.flatMap(entry =>
        entry.origin === 'event' && entry.ref ? [entry.ref] : []))];
      run.sent.push({ title: notificationTitle ?? null, text, messageId: message.id,
        ...(eventRefs.length ? { eventRefs } : {}), ...(input.actionIds?.length ? { actionIds: [...input.actionIds] } : {}),
        ...(input.needs ? { needs: input.needs } : {}) });
      options.announce();
      if (pushAllowed) {
        if (pushDeliveries === 0) {
          delivery = 'no_devices';
        } else {
          try {
            const pushed = await options.push({ sessionId: session.id, messageId: message.id, text }, signal);
            if (typeof pushed === 'string') delivery = pushed;
          } catch {
            delivery = 'failed';
          }
        }
        if (outreachId !== undefined && options.recordOutreachDelivery && delivery !== 'queued') {
          const status = delivery === 'sent' ? 'sent' : delivery === 'failed' || delivery === 'refused' ? 'failed' : 'skipped';
          try {
            await options.recordOutreachDelivery(
              outreachId,
              [{ channel: 'push', status, reason: status === 'sent' ? null : delivery }],
              status === 'sent' ? options.now() : null,
            );
          } catch { /* The message and its push are final; a missing history delivery note must not fail the run. */ }
        }
      }
    }
    // Only a key made from the words (a check-in's, with or without receipts) can find other words than these. A run or event key
    // expects new wording on a replay.
    const keyedByWords = textHash === hash(input.checkInText?.trim() ?? text);
    return { messageId: message.id, sessionId: session.id, delivery,
      ...(keyedByWords && !newlyStored && message.text !== text ? { storedText: message.text } : {}) };
  }
  return {
    ...(options.conversations.takeInboxReview && options.conversations.finishInboxReview ? {
      takeReview: (token: string, runId?: string) => options.conversations.takeInboxReview!(options.ownerObjectId, token, runId),
      finishReview: (token: string, runId: string, deferred = false) =>
        options.conversations.finishInboxReview!(options.ownerObjectId, token, runId, deferred),
    } : {}),
    send(input: BrainCommsSend, run: PiBrainRun, signal: AbortSignal): Promise<BrainCommsSent> {
      const turn = admission.then(() => admit(input, run, signal), () => admit(input, run, signal));
      admission = turn.catch(() => undefined);
      return turn;
    },
  };
}

export type BrainComms = ReturnType<typeof createBrainComms>;
export const newRunId = () => randomUUID();
