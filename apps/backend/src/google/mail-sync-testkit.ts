import { vi } from 'vitest';
import { GoogleApiError, type GoogleApiClient } from './api-client.js';

/** A small Gmail that keeps threads, labels and a history log, and counts every call, for the durable mirror's tests. */
export interface FakeMessage {
  id: string; threadId: string; labels: string[]; at: number; historyId: number;
  from: string; to: string; subject: string; text: string; file?: { name: string; data: string };
  /** An HTML alternative of the same message. */
  html?: string;
  /** Which body part Gmail returns cut short (its declared size no longer matches its bytes). */
  damage?: 'text' | 'html' | 'both' | 'second';
}
const encoded = (data: string, short = false) => ({ data: Buffer.from(data).toString('base64url'), size: Buffer.byteLength(data) + (short ? 7 : 0) });

export function fakeGmail(initial = 'owner@example.org') {
  let email = initial;
  const threads = new Map<string, FakeMessage[]>();
  const log: { id: number; type: 'messagesAdded' | 'messagesDeleted' | 'labelsAdded' | 'labelsRemoved'; threadId: string;
    message?: FakeMessage; changed?: string[] }[] = [];
  const calls: string[] = [];
  let history = 100;
  let counter = 0;
  let clock = 1_700_000_000_000;
  let expired = false;
  let failure: (() => unknown) | undefined;
  const corrupt = new Set<string>();
  const pinned = new Map<string, number>();
  /** Gmail draft id to the message it currently holds. */
  const drafts = new Map<string, string>();
  const found = (messageId: string) => [...threads.values()].flat().find(m => m.id === messageId);
  /** A draft save or discard deletes its old message for good; an emptied thread goes with it. */
  function dropMessage(messageId: string) {
    const message = found(messageId);
    if (!message) return;
    const rest = threads.get(message.threadId)!.filter(m => m.id !== messageId);
    if (rest.length) threads.set(message.threadId, rest); else threads.delete(message.threadId);
    bump('messagesDeleted', message.threadId);
  }
  const labels = [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'SENT', name: 'SENT', type: 'system' }, { id: 'Label_1', name: 'Receipts', type: 'user' }];

  const bump = (type: typeof log[number]['type'], threadId: string, message?: FakeMessage, changed?: string[]) => {
    log.push({ id: ++history, type, threadId, ...(message ? { message } : {}), ...(changed ? { changed } : {}) });
    return history;
  };
  const lastHistory = (messages: FakeMessage[]) => Math.max(pinned.get(messages[0]!.threadId) ?? 0, ...messages.map(m => m.historyId));
  function render(m: FakeMessage, full: boolean) {
    const headers = [{ name: 'From', value: m.from }, { name: 'To', value: m.to }, { name: 'Subject', value: m.subject }, { name: 'Message-Id', value: `<${m.id}@example.org>` }];
    const base = { id: m.id, threadId: m.threadId, historyId: String(m.historyId), labelIds: [...m.labels], internalDate: String(m.at), snippet: m.text.slice(0, 80) };
    const mimeType = m.file || m.damage === 'second' ? 'multipart/mixed' : 'multipart/alternative';
    if (!full) return { ...base, payload: { mimeType, headers } };
    const cut = (kind: 'text' | 'html') => m.damage === kind || m.damage === 'both';
    const parts = [{ mimeType: 'text/plain', body: encoded(m.text, cut('text')) },
      ...(m.html ? [{ mimeType: 'text/html', body: encoded(m.html, cut('html')) }] : []),
      ...(m.damage === 'second' ? [{ mimeType: 'text/html', body: encoded('<p>second half</p>', true) }] : []),
      ...(m.file ? [{ filename: m.file.name, mimeType: 'application/pdf', body: encoded(m.file.data) }] : [])];
    return { ...base, payload: { mimeType, headers, parts } };
  }
  const listed = (labelId: string | null) => [...threads.entries()]
    .filter(([, messages]) => {
      const all = new Set(messages.flatMap(m => m.labels));
      return labelId ? all.has(labelId) : !all.has('TRASH') && !all.has('SPAM');
    })
    .sort((a, b) => Math.max(...b[1].map(m => m.at)) - Math.max(...a[1].map(m => m.at)) || (a[0] < b[0] ? 1 : -1));

  const call = vi.fn(async (path: string, options?: { method?: string }): Promise<Record<string, unknown>> => {
    const url = new URL('https://gmail.test' + path);
    const [, route = '', id] = url.pathname.split('/');
    calls.push(route + (id ? '/' + id : ''));
    if (failure) throw failure();
    if (options?.method && options.method !== 'GET') throw new GoogleApiError('rejected');
    const full = (url.searchParams.get('format') ?? 'full') === 'full';
    switch (route) {
      case 'profile': return { emailAddress: email, historyId: String(history) };
      case 'settings': return { sendAs: [{ sendAsEmail: email, isPrimary: true }] };
      case 'labels': {
        if (!id) return { labels };
        const found = labels.find(l => l.id === id);
        if (!found) throw new GoogleApiError('not-found');
        return { ...found, messagesUnread: [...threads.values()].flat().filter(m => m.labels.includes('UNREAD') && m.labels.includes(id)).length };
      }
      case 'threads': {
        if (!id) {
          const rows = listed(url.searchParams.get('labelIds'));
          const start = Number(url.searchParams.get('pageToken') ?? 0);
          const size = Number(url.searchParams.get('maxResults') ?? 100);
          const page = rows.slice(start, start + size).map(([threadId, messages]) => ({ id: threadId, historyId: String(lastHistory(messages)) }));
          return { threads: page, ...(start + size < rows.length ? { nextPageToken: String(start + size) } : {}) };
        }
        const messages = threads.get(id);
        if (!messages) throw new GoogleApiError('not-found');
        // A thread whose payload cannot be read as mail at all (not one damaged body), which the engine skips.
        if (corrupt.has(id)) return { id, historyId: String(lastHistory(messages)), messages: [] };
        return { id, historyId: String(lastHistory(messages)), messages: messages.map(m => render(m, full)) };
      }
      case 'messages': {
        const found = [...threads.values()].flat().find(m => m.id === id);
        if (!found) throw new GoogleApiError('not-found');
        return render(found, full);
      }
      case 'history': {
        if (expired) throw new GoogleApiError('not-found');
        const start = Number(url.searchParams.get('startHistoryId'));
        const entries = log.filter(e => e.id > start);
        const key = { messagesAdded: 'messagesAdded', messagesDeleted: 'messagesDeleted', labelsAdded: 'labelsAdded', labelsRemoved: 'labelsRemoved' } as const;
        // Gmail names the message's current labels and, for label changes, the labels changed; a deleted message has neither.
        const record = (e: typeof log[number]) => ({ message: { threadId: e.threadId, ...(e.message ? { labelIds: [...e.message.labels] } : {}) },
          ...(e.changed ? { labelIds: e.changed } : {}) });
        return { historyId: String(history), history: entries.map(e => ({ id: String(e.id), [key[e.type]]: [record(e)] })) };
      }
      case 'drafts': {
        if (id) {
          const messageId = drafts.get(decodeURIComponent(id));
          const message = messageId ? found(messageId) : undefined;
          if (!message) throw new GoogleApiError('not-found');
          return { id: decodeURIComponent(id), message: render(message, full) };
        }
        // Gmail leaves binned drafts out of the list unless it is asked for them.
        const rows = [...drafts].flatMap(([draftId, messageId]) => {
          const message = found(messageId);
          return message && !message.labels.some(l => l === 'TRASH' || l === 'SPAM')
            ? [{ id: draftId, message: { id: message.id, threadId: message.threadId }, at: message.at }] : [];
        }).sort((a, b) => b.at - a.at);
        const start = Number(url.searchParams.get('pageToken') ?? 0);
        const size = Number(url.searchParams.get('maxResults') ?? 100);
        const page = rows.slice(start, start + size).map(({ id, message }) => ({ id, message }));
        // Gmail leaves out an empty list.
        return { ...(page.length ? { drafts: page } : {}), ...(start + size < rows.length ? { nextPageToken: String(start + size) } : {}) };
      }
      default: throw new GoogleApiError('not-found');
    }
  });

  const session = { call, scopes: ['https://www.googleapis.com/auth/gmail.modify'] };
  let grant = 'grant-a';
  let opening: (() => unknown) | undefined;
  const google = { openGmailSession: async () => { if (opening) throw opening(); return { ...session, grantKey: grant, cacheKey: 'token-' + grant }; } } as unknown as GoogleApiClient;
  return {
    google, call, calls, labels,
    get email() { return email; },
    /** The owner links another Google account: a new grant and an empty mailbox, as Gmail answers for it. */
    link(next: string, nextGrant = 'grant-' + next) { email = next; grant = nextGrant; threads.clear(); },
    /** Google refuses the link (`credentials-expired`) or cannot be reached (`unavailable`) when opening a session, until `online`. */
    disconnect() { opening = () => new GoogleApiError('credentials-expired'); },
    offline() { opening = () => new GoogleApiError('unavailable'); },
    online() { opening = undefined; },
    /** Calls to one Gmail route since the last `reset`. */
    count: (route?: string) => route ? calls.filter(c => c === route || c.startsWith(route + '/')).length : calls.length,
    reset: () => { calls.length = 0; call.mockClear(); },
    threads,
    send(threadId: string, patch: Partial<FakeMessage> = {}): FakeMessage {
      const messages = threads.get(threadId) ?? [];
      const id = patch.id ?? `m${++counter}`;
      const message: FakeMessage = { id, threadId, labels: ['INBOX', 'UNREAD'], at: (clock += 60_000), historyId: 0,
        from: 'Friend <friend@example.org>', to: email, subject: `Subject ${threadId}`, text: `Body of ${id}`, ...patch };
      message.historyId = bump('messagesAdded', threadId, message);
      messages.push(message);
      threads.set(threadId, messages);
      return message;
    },
    fill(count: number, prefix = 't') {
      for (let i = 0; i < count; i++) this.send(`${prefix}${String(i).padStart(4, '0')}`, { subject: `Mail ${i}`, text: `Hello number ${i} about invoice${i % 10}` });
    },
    relabel(threadId: string, add: string[] = [], remove: string[] = [], only?: string) {
      const messages = threads.get(threadId)!;
      for (const m of messages.filter(m => !only || m.id === only)) {
        m.labels = [...new Set([...m.labels.filter(l => !remove.includes(l)), ...add])];
        m.historyId = bump(add.length ? 'labelsAdded' : 'labelsRemoved', threadId, m, [...add, ...remove]);
      }
    },
    drop(threadId: string) { threads.delete(threadId); bump('messagesDeleted', threadId); },
    /** Saves a draft in the provider app: a new message replaces the old one under the same draft id. */
    draft(draftId: string, threadId: string, patch: Partial<FakeMessage> = {}): FakeMessage {
      const old = drafts.get(draftId);
      const message = this.send(threadId, { labels: ['DRAFT'], from: email, to: 'friend@example.org', ...patch });
      drafts.set(draftId, message.id);
      if (old) dropMessage(old);
      return message;
    },
    discard(draftId: string) { dropMessage(drafts.get(draftId)!); drafts.delete(draftId); },
    /** A discard after which the thread still reports the history ID it had. */
    discardKeepingHistory(draftId: string) {
      const { threadId } = found(drafts.get(draftId)!)!;
      pinned.set(threadId, lastHistory(threads.get(threadId)!));
      this.discard(draftId);
    },
    /** The next history read fails the way Gmail answers an expired start id. */
    expireHistory(on = true) { expired = on; },
    fail(make: (() => unknown) | undefined) { failure = make; },
    /** Gmail returns this thread with a payload that cannot be read as mail, until `mend`. */
    corrupt(threadId: string) { corrupt.add(threadId); },
    mend(threadId: string) { corrupt.delete(threadId); },
    /** History moves without any change the engine could name, as when the log is simply long. */
    skip(by = 1) { history += by; },
  };
}
export type FakeGmail = ReturnType<typeof fakeGmail>;
