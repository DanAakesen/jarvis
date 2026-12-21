import {
  mailSyncDetailSchema, mailSyncPageSchema, mailSyncStateSchema,
  type MailMessage, type MailSyncDetail, type MailSyncState, type MailThread, type MailThreadsQuery,
} from '@jarvis/contracts';
import { gapNotes } from './mail-readable.js';

/**
 * In-process read port of the durable Mail mirror. The mirror's owner implements it and registers it as `app.mailSync`;
 * nothing here owns mail, and without it every consumer reads Gmail as before. Results are untrusted `unknown` and are
 * decoded with the mail-sync schemas, because the plain mail schemas are strict and reject mirror-only fields.
 * The account is pinned like the `x-jarvis-mail-account` header: `state` names it, the other reads must repeat it.
 */
export interface MailSyncPort {
  state(signal?: AbortSignal): Promise<unknown>;
  threads(accountId: string, query: MailThreadsQuery, signal?: AbortSignal): Promise<unknown>;
  thread(accountId: string, threadId: string, signal?: AbortSignal): Promise<unknown>;
}

declare module 'fastify' {
  interface FastifyInstance {
    mailSync?: MailSyncPort;
  }
}

/** Gmail's default search covers these folders and not spam or trash; the mirror has no single "all mail" folder. */
const searchFolders = ['inbox', 'archive', 'sent', 'drafts'] as const;
const usablePhases: readonly MailSyncState['phase'][] = ['idle', 'recent', 'history'];
const freshMs = 5 * 60_000;
const bodyCharacters = 6000;
const bodyPageCharacters = 2500;

export interface MirrorCoverage {
  source: 'mirror';
  complete: true;
  stale: false;
  unsupported: [];
  fetchedAt: string;
}

export interface MirrorSearch {
  threads: MailThread[];
  truncated: boolean;
  coverage: MirrorCoverage;
}

export type MirrorBodyState = 'ready' | 'pending' | 'unavailable';

export interface MirrorView {
  /** Exhaustive hits for a Gmail query, or undefined when the mirror cannot vouch for every match. */
  search(query: string, limit: number): Promise<MirrorSearch | undefined>;
  /** A whole thread, or undefined when the mirror lacks it or may be behind. */
  thread(threadId: string): Promise<MailSyncDetail | undefined>;
}

// Any failure except Dan's own cancellation means "ask Gmail", so a broken mirror never becomes a wrong answer.
async function attempt<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

export async function openMirror(
  port: MailSyncPort | undefined,
  signal?: AbortSignal,
  now: () => number = Date.now,
): Promise<MirrorView | undefined> {
  if (!port) return undefined;
  const state = await attempt(signal, async () => mailSyncStateSchema.parse(await port.state(signal)));
  if (!state?.recentReady || !usablePhases.includes(state.phase) || !state.lastSyncedAt ||
      now() - Date.parse(state.lastSyncedAt) > freshMs) return undefined;
  const { accountId } = state;
  return {
    search: (query, limit) => attempt(signal, async () => {
      const pages = await Promise.all(searchFolders.map(async (folder) =>
        mailSyncPageSchema.parse(await port.threads(accountId, { folder, q: query, limit }, signal))));
      // A partial, stale or narrowed answer would read as "no such mail"; only a complete one may stand in for Gmail.
      if (pages.some((page) => !page.complete || page.stale || page.unsupported.length)) return undefined;
      const unique = new Map(pages.flatMap((page) => page.items).map((thread) => [thread.threadId, thread] as const));
      const threads = [...unique.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      return {
        threads: threads.slice(0, limit),
        truncated: threads.length > limit || pages.some((page) => page.nextCursor !== null),
        coverage: {
          source: 'mirror' as const, complete: true as const, stale: false as const, unsupported: [] as [],
          fetchedAt: pages.map((page) => page.fetchedAt).sort()[0]!,
        },
      };
    }),
    thread: (threadId) => attempt(signal, async () => {
      const detail = mailSyncDetailSchema.parse(await port.thread(accountId, threadId, signal));
      // A thread that lists more messages than the mirror holds is still filling; Gmail has the whole conversation.
      return detail.thread.threadId === threadId && detail.messages.length === detail.thread.count ? detail : undefined;
    }),
  };
}

/**
 * The mirror's own verdict on a body: `ready` (whole, or the same content is whole in another format), `unavailable`
 * (damaged for this Gmail revision, final, never retried) or `pending` (not loaded yet or a transient failure, so Gmail
 * is asked). Text is never invented: a `ready` body with no mirrored text and a message without a verdict are `pending`.
 */
export function mirrorBodyState(detail: MailSyncDetail, message: MailMessage): MirrorBodyState {
  const state = detail.bodyStates.find((entry) => entry.messageId === message.messageId)?.state;
  if (state === 'unavailable') return state;
  return state === 'ready' && message.text ? 'ready' : 'pending';
}

/**
 * A message whose body the mirror marked unavailable. Gmail would return the same damage, so it is not read again.
 * Verified partial text is still shown, with the gap and a notice; with none, the entry carries no text, sender or
 * receivedDateTime, so nothing cites it as evidence.
 */
export function mirrorUnavailableEntry(message: MailMessage, fetchedAt: string, bodyOffset?: number) {
  const gap = message.contentGap ? { contentGap: message.contentGap } : {};
  const notes = gapNotes(message);
  if (message.text) {
    const shown = mirrorMessageEntry(message, fetchedAt, bodyOffset);
    return { ...shown, ...gap, contentWarnings: [...notes, ...shown.contentWarnings] };
  }
  return {
    id: message.messageId,
    threadId: message.threadId,
    bodySource: 'unavailable',
    body: '',
    bodyTruncated: false,
    ...gap,
    contentWarnings: notes.length ? notes : ['This message could not be read in full.'],
    source: 'mirror' as const,
  };
}

/** The `mail_search` entry for a mirrored message with text, paged like the Gmail read it replaces. */
export function mirrorMessageEntry(message: MailMessage, fetchedAt: string, bodyOffset?: number) {
  const start = bodyOffset ?? 0;
  const end = start + (bodyOffset === undefined ? bodyCharacters : bodyPageCharacters);
  const text = message.text;
  return {
    id: message.messageId,
    threadId: message.threadId,
    subject: message.subject.slice(0, 300),
    from: 'email' in message.from
      ? { name: (message.from.name ?? '').slice(0, 200), address: message.from.email.slice(0, 254) }
      // The name is display text only; an unknown sender has no address and is never a recipient.
      : { name: (message.from.name ?? '').slice(0, 200), address: '', unknown: true },
    receivedDateTime: message.at,
    body: text.slice(start, end),
    bodySource: 'mirror-text',
    bodyTruncated: text.length > end,
    ...(bodyOffset !== undefined ? { nextBodyOffset: text.length > end ? end : null } : {}),
    contentWarnings: bodyOffset === undefined && text.length > bodyCharacters
      ? [`Message text is truncated at ${bodyCharacters} characters.`] : [],
    source: 'mirror' as const,
    fetchedAt,
  };
}
