import { createHash } from 'node:crypto';
import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { GoogleChangePosition, GoogleChangeSnapshot, GoogleChangeStore } from '../../database/google-change-store.js';
import { GoogleApiError, type GoogleApiClient, type GoogleReadSession } from '../../google/api-client.js';
import { gmailHeaders } from '../../google/tools.js';
import { cleanSourceText } from '../sources/shared.js';
import { EVENT_DETAIL_MAX_BYTES, type ProactiveEventSink } from './types.js';

type Row = Record<string, unknown>;
type Get = GoogleReadSession['get'];
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Google change record');
  return value as Row;
}
function rows(value: unknown): Row[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Invalid Google change page');
  return value.map(row);
}
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || Buffer.byteLength(value) > 1024 ||
    /[\p{Cc}\s"\\]/u.test(value)) throw new Error('Invalid Google change identifier');
  return value;
}
function safeText(value: string, limit: number, fallback: string): string {
  return hasCredentialMarker(value) ? fallback : cleanSourceText(value, limit) || fallback;
}
function token(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Missing Google sync token');
  return value;
}
function labels(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(label => typeof label === 'string')) throw new Error('Invalid Gmail labels');
  return value as string[];
}
function instant(value: unknown): string | undefined {
  if (!value) return undefined;
  const { dateTime, date } = row(value);
  const text = dateTime ?? date;
  return typeof text === 'string' && text.length <= 40 && /^\d{4}-\d{2}-\d{2}(T[\d:.+-]+Z?)?$/iu.test(text)
    && Number.isFinite(Date.parse(text)) ? text : undefined;
}
function status(error: unknown, code: number): boolean {
  return error instanceof GoogleApiError && error.statusCode === code;
}

interface MailChange { id: string; thread?: string; added: string[]; removed: string[]; labels: string[]; received: boolean; deleted: boolean }
function mailChanges(history: Row): MailChange[] {
  const grouped = new Map<string, MailChange>();
  for (const field of ['messagesAdded', 'labelsAdded', 'labelsRemoved', 'messagesDeleted'] as const) {
    for (const item of rows(history[field])) {
      const message = row(item.message);
      const id = identifier(message.id);
      const change: MailChange = grouped.get(id) ?? { id, added: [], removed: [],
        labels: [], received: false, deleted: false };
      if (message.threadId) change.thread = identifier(message.threadId);
      if (field === 'messagesAdded') change.received = true;
      if (field === 'messagesDeleted') change.deleted = true;
      if (field === 'labelsAdded') change.added.push(...labels(item.labelIds));
      if (field === 'labelsRemoved') change.removed.push(...labels(item.labelIds));
      change.labels.push(...labels(message.labelIds));
      grouped.set(id, change);
    }
  }
  return [...grouped.values()];
}

export function createGoogleChanges(options: {
  google: GoogleApiClient; store: GoogleChangeStore; sink: ProactiveEventSink; now: () => Date;
  warn: (source: 'mail' | 'calendar', reason: string) => void;
}) {
  const { store, sink } = options;
  async function mail(get: Get, generation: string) {
    // Pin the account and starting history ID to the same OAuth read session used for every page.
    const profile = await get('/users/me/profile?fields=emailAddress,historyId');
    const stream = hash(['mail', identifier(profile.emailAddress).toLowerCase(), generation]);
    let { position, revision } = await store.read(stream);
    if (!position.baseline && !position.page && position.token === profile.historyId) return;
    if (position.baseline && !position.token) {
      position = { baseline: true, token: token(profile.historyId) };
      if (!await store.commit(stream, revision, position, new Map())) return;
      revision++;
    }
    // Checkpoint each page. A large bootstrap or backlog continues on the next regular poll.
    for (let page = 0; page < 4; page++) {
      const query = new URLSearchParams(position.baseline ? { labelIds: 'INBOX', maxResults: '500', fields: 'messages(id,threadId),nextPageToken' }
        : { startHistoryId: token(position.token), maxResults: '100',
          fields: 'historyId,nextPageToken,history(id,messagesAdded(message(id,threadId,labelIds)),messagesDeleted(message(id,threadId,labelIds)),labelsAdded(message(id,threadId,labelIds),labelIds),labelsRemoved(message(id,threadId,labelIds),labelIds))' });
      if (position.page) query.set('pageToken', position.page);
      let payload: Row;
      try { payload = await get('/users/me/' + (position.baseline ? 'messages?' : 'history?') + query); }
      catch (error) {
        if (!status(error, 404) || position.baseline) throw error;
        if (await store.commit(stream, revision, { baseline: true }, new Map(), true)) options.warn('mail', 'cursor_expired');
        return;
      }
      const updates = new Map<string, GoogleChangeSnapshot | null>();
      if (position.baseline) {
        for (const item of rows(payload.messages)) {
          updates.set(identifier(item.id), item.threadId ? { thread: identifier(item.threadId) } : {});
        }
      } else {
        const changes = rows(payload.history).map(history => ({ version: token(history.id), changes: mailChanges(history) }));
        const known = await store.items(stream, [...new Set(changes.flatMap(group => group.changes.map(change => change.id)))]);
        // Metadata is current. A later archive on this page is also evidence that a
        // newly arrived message had been in the inbox before the poll ran.
        const archivedOnPage = new Set(changes.flatMap(group => group.changes
          .filter(change => change.removed.includes('INBOX')).map(change => change.id)));
        const metadata = new Map<string, Row | null>();
        for (const group of changes) {
          for (const change of group.changes) {
            const addedInbox = change.added.includes('INBOX');
            const removedInbox = change.removed.includes('INBOX');
            const read = change.removed.includes('UNREAD');
            const unread = change.added.includes('UNREAD');
            if (!change.received && !change.deleted && !addedInbox && !removedInbox && !read && !unread) continue;
            const previous = known.get(change.id);
            let detail = metadata.get(change.id);
            if (detail === undefined && !change.deleted) {
              const params = new URLSearchParams({ format: 'metadata', fields: 'id,threadId,labelIds,payload(headers)' });
              for (const header of ['From', 'Subject']) params.append('metadataHeaders', header);
              try { detail = await get('/users/me/messages/' + encodeURIComponent(change.id) + '?' + params); }
              catch (error) { if (!status(error, 404)) throw error; detail = null; }
              metadata.set(change.id, detail);
            }
            if (!previous && !addedInbox && !removedInbox && !change.labels.includes('INBOX') &&
              !labels(detail?.labelIds).includes('INBOX') && !(change.received && archivedOnPage.has(change.id))) continue;
            if (previous && addedInbox && !change.received && !removedInbox && !change.deleted && !read && !unread) continue;
            const headers = detail ? gmailHeaders(detail) : {};
            const thread = change.thread ?? previous?.thread ?? (detail?.threadId ? identifier(detail.threadId) : undefined);
            const title = safeText(headers.subject ?? previous?.title ?? '', 140, '(subject unavailable)');
            const sender = safeText(headers.from ?? '', 100, '');
            const kind = change.deleted ? 'message.deleted' : removedInbox ? 'message.archived' :
              change.received || addedInbox ? 'message.new' : read ? 'message.read' : 'message.unread';
            const key = hash([stream, change.id, group.version, kind]);
            // Reading, archiving or deleting a message is Dan's own action echoing back: keep it as evidence, never wake for it.
            const echo = kind !== 'message.new';
            await sink.enqueue({ source: 'mail', kind, dedupeKey: 'gmail:' + key, material: key,
              summary: cleanSourceText(`Inbox ${kind.slice(8)}: ${title}${sender ? ' — ' + sender : ''}`, 360),
              detail: { messageId: change.id, ...(thread ? { threadId: thread } : {}), ref: 'gmail-message:' + change.id,
                ...(read || unread ? { unread } : {}) }, occurredAt: options.now(), ...(echo ? { baseline: true } : {}) });
            const latest = { title, ...(thread ? { thread } : {}) };
            if (change.deleted || removedInbox) known.delete(change.id); else known.set(change.id, latest);
            updates.set(change.id, known.get(change.id) ?? null);
          }
        }
      }
      const next: GoogleChangePosition = payload.nextPageToken ? { ...position, page: token(payload.nextPageToken) }
        : { baseline: false, token: position.baseline ? token(position.token) : token(payload.historyId) };
      if (!await store.commit(stream, revision, next, updates)) return;
      if (!next.page) return;
      position = next;
      revision++;
    }
  }

  async function calendar(get: Get, account: string, generation: string) {
    const stream = hash(['calendar', account, 'primary', generation]);
    let { position, revision } = await store.read(stream);
    for (let page = 0; page < 4; page++) {
      const params = new URLSearchParams({ singleEvents: 'false', showDeleted: 'true', maxResults: '250',
        fields: 'nextPageToken,nextSyncToken,items(id,etag,summary,start,end,status,location,updated,recurringEventId,originalStartTime)' });
      if (position.token) params.set('syncToken', position.token);
      if (position.page) params.set('pageToken', position.page);
      let payload: Row;
      try { payload = await get('/calendars/primary/events?' + params); }
      catch (error) {
        if (!status(error, 410)) throw error;
        if (await store.commit(stream, revision, { baseline: true }, new Map(), true)) options.warn('calendar', 'cursor_expired');
        return;
      }
      const events = rows(payload.items);
      const known = position.baseline ? new Map<string, GoogleChangeSnapshot>() : await store.items(stream, events.map(event => identifier(event.id)));
      const updates = new Map<string, GoogleChangeSnapshot | null>();
      for (const event of events) {
        const id = identifier(event.id);
        const previous = known.get(id);
        const cancelled = event.status === 'cancelled';
        const title = safeText(typeof event.summary === 'string' ? event.summary : previous?.title ?? '', 140, '(title unavailable)');
        const start = instant(event.start) ?? instant(event.originalStartTime) ?? previous?.start;
        const end = instant(event.end) ?? previous?.end;
        const location = safeText(typeof event.location === 'string' ? event.location : '', 100, '');
        const snapshot = { title, ...(start ? { start } : {}), ...(end ? { end } : {}), location };
        if (!position.baseline) {
          const moved = previous && !cancelled && (start !== previous.start || end !== previous.end || location !== previous.location);
          const kind = cancelled ? 'event.cancelled' : moved ? 'event.moved' : previous ? 'event.updated' : 'event.created';
          const version = event.etag ?? event.updated ?? position.token;
          const key = hash([stream, id, version]);
          const detail = { eventId: id, ...snapshot,
            ...(moved ? { previousStart: previous.start ?? null, previousEnd: previous.end ?? null, previousLocation: previous.location ?? null } : {}) };
          // An update that leaves title, time and location as they were (a reply, a reminder, an attendee) is evidence only.
          const echo = kind === 'event.updated' && previous?.title === title;
          await sink.enqueue({ source: 'calendar', kind, dedupeKey: 'calendar:' + key, material: key,
            summary: cleanSourceText(`Calendar ${kind.slice(6)}: ${title}${start ? ' · ' + start : ''}`, 360),
            detail: Buffer.byteLength(JSON.stringify(detail)) <= EVENT_DETAIL_MAX_BYTES ? detail : { eventId: id, start, end },
            occurredAt: options.now(), ...(echo ? { baseline: true } : {}) });
        }
        updates.set(id, cancelled ? null : snapshot);
      }
      const next: GoogleChangePosition = payload.nextPageToken ? { ...position, page: token(payload.nextPageToken) }
        : { baseline: false, token: token(payload.nextSyncToken) };
      if (!await store.commit(stream, revision, next, updates)) return;
      if (!next.page) return;
      position = next;
      revision++;
    }
  }

  return async (source: 'mail' | 'calendar', generation: string, signal: AbortSignal) => {
    const session = await options.google.openReadSession?.(source === 'mail' ? 'gmail' : 'calendar', signal);
    if (!session) throw new Error('Google change tracking needs an account-bound read session');
    if (source === 'mail') return mail(session.get, generation);
    const account = session.grantKey;
    if (!account) throw new Error('Missing Google Calendar grant identity');
    await calendar(session.get, account, generation);
  };
}
