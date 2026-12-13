import { createHash } from 'node:crypto';
import { hasCredentialMarker } from '../../core/memory-policy.js';
import type { SettingsStore } from '../../core/settings.js';
import type { GoogleChangePosition, GoogleChangeSnapshot, GoogleChangeStore } from '../../database/google-change-store.js';
import { GoogleApiError, type GoogleApiClient, type GoogleReadSession } from '../../google/api-client.js';
import {
  addedMirrorInvitation,
  canMirrorExistingEvent,
  hasMirrorAttendee,
  isBusyEvent,
  isMirrorAttendee,
  pendingMirrorSwap,
  workMirrorMark,
  WORK_MIRROR_CLEARED,
  isUpcomingEvent,
  mirrorResponseStatus,
  mirrorVisibilityField,
  readWorkMirrorSettings,
  isWorkMirrorEligibleEvent,
  isWorkMirrorOptedOut,
  mirrorEmailHash,
  mirrorInvitation,
  withWorkMirrorExtendedProperty,
  WORK_MIRROR_OPT_OUT_VALUE,
  withSendUpdates,
  type MirrorEmails,
} from '../../google/calendar-mirror.js';
import { gmailHeaders } from '../../google/tools.js';
import { calendarRef, discoverCalendars, isStaleCalendar, occurrenceKey, type PersonalCalendar } from '../sources/calendar-reader.js';
import { cleanSourceText } from '../sources/shared.js';
import { decodeHeaderWords } from '../sources/mail.js';
import { contentField, EVENT_CONTENT_KEY, EVENT_CONTENT_MAX_BYTES, eventContent } from './content.js';
import { EVENT_DETAIL_MAX_BYTES, type ProactiveEventSink } from './types.js';
import { groupKey } from './priority/signals.js';

type Row = Record<string, unknown>;
type Get = GoogleReadSession['get'];
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const MAIL_HEADERS = ['From', 'Subject', 'List-Id', 'List-Unsubscribe', 'Precedence', 'Auto-Submitted'] as const;
const BULK_LABELS = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS']);
/**
 * Bulk or automatic mail, from what the message itself declares: list and unsubscribe headers, a bulk precedence, an
 * auto-submitted marker, or the mailbox's own promotion, social and forum categories. Never from who sent it.
 */
function isBulkMail(headers: Record<string, string>, labelIds: readonly string[]): boolean {
  const automatic = headers['auto-submitted']?.trim().toLowerCase();
  return Boolean(headers['list-id']?.trim() || headers['list-unsubscribe']?.trim()
    || /^(?:bulk|list|junk)$/iu.test(headers.precedence?.trim() ?? '')
    || automatic && automatic !== 'no' || labelIds.some(label => BULK_LABELS.has(label)));
}
/** Gmail returns the snippet with HTML entities escaped. */
function snippetText(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/&(#39|quot|amp|lt|gt);/gu, (_, name: string) => ({ '#39': "'", quot: '"', amp: '&', lt: '<', gt: '>' })[name] ?? '')
    : '';
}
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
const objects = (value: unknown): Row[] => Array.isArray(value)
  ? value.filter((item): item is Row => !!item && typeof item === 'object' && !Array.isArray(item)) : [];
/**
 * What the visible snapshot (title, time, place) does not carry: the description, the meeting links and how the other
 * attendees answered. Only a hash is stored. Dan's own answer and the work mirror address are left out so mirror
 * additions and accept/tentative responses do not look like ordinary event updates.
 */
function calendarFingerprint(event: Row, mirrorEmails?: MirrorEmails): string {
  const links = new Set<string>();
  if (typeof event.hangoutLink === 'string') links.add(event.hangoutLink);
  const conference = event.conferenceData && typeof event.conferenceData === 'object' ? event.conferenceData as Row : {};
  for (const point of objects(conference.entryPoints)) if (typeof point.uri === 'string') links.add(point.uri);
  const responses = objects(event.attendees)
    .filter(attendee => attendee.self !== true && !isMirrorAttendee(attendee, mirrorEmails))
    .map(attendee =>
      [typeof attendee.email === 'string' ? attendee.email.toLowerCase() : '', typeof attendee.responseStatus === 'string' ? attendee.responseStatus : ''])
    .sort((a, b) => (a[0]! + '\0' + a[1]!).localeCompare(b[0]! + '\0' + b[1]!));
  return hash([typeof event.description === 'string' ? event.description : '', [...links].sort(), responses]).slice(0, 32);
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
  settingsStore?: SettingsStore;
  timeZone?: string;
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
              const params = new URLSearchParams({ format: 'metadata', fields: 'id,threadId,labelIds,snippet,payload(headers)' });
              for (const header of MAIL_HEADERS) params.append('metadataHeaders', header);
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
            // Content and the direct-or-bulk signal only for a message that arrived; an unreadable one leaves both unknown.
            const content = echo || !detail ? undefined : eventContent(
              contentField('From', decodeHeaderWords(headers.from ?? ''), 100),
              contentField('Subject', decodeHeaderWords(headers.subject ?? ''), 140),
              // The snippet comes last and fills what the 400-byte content cap leaves, so a date in the first lines reaches the scorer.
              contentField('Snippet', snippetText(detail.snippet), EVENT_CONTENT_MAX_BYTES),
            );
            const ownerDirect = echo ? true : detail ? !isBulkMail(headers, labels(detail.labelIds)) : undefined;
            await sink.enqueue({ source: 'mail', kind, dedupeKey: 'gmail:' + key, material: key,
              summary: cleanSourceText(`Inbox ${kind.slice(8)}: ${title}${sender ? ' — ' + sender : ''}`, 360),
              detail: { messageId: change.id, ...(thread ? { threadId: thread } : {}), ref: 'gmail-message:' + change.id,
                ...(read || unread ? { unread } : {}), ...(content ? { [EVENT_CONTENT_KEY]: content } : {}) },
              occurredAt: options.now(), ...(echo ? { baseline: true } : {}),
              signals: { ...(ownerDirect === undefined ? {} : { ownerDirect }), ...(thread ? { group: groupKey(thread) } : {}) } });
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

  async function calendar(collection: PersonalCalendar, account: string, generation: string, signal: AbortSignal,
    mirror: Awaited<ReturnType<typeof readWorkMirrorSettings>>, emitted: Set<string>) {
    if (!collection.changes) throw new Error('Missing calendar change reader');
    const stream = hash(['calendar', account, collection.key, generation]);
    const mirrorEmail = collection.key === 'primary' ? mirror.email : undefined;
    const addressHash = mirrorEmail && mirrorEmailHash(mirrorEmail);
    const timeZone = options.timeZone ?? 'Europe/Copenhagen';
    let { position, revision } = await store.read(stream);
    for (let page = 0; page < 4; page++) {
      const params = new URLSearchParams({ singleEvents: 'false', showDeleted: 'true', maxResults: '250',
        fields: 'nextPageToken,nextSyncToken,items(id,iCalUID,etag,summary,start,end,status,eventType,location,updated,recurringEventId,originalStartTime,description,hangoutLink,conferenceData(entryPoints(uri)),attendees,organizer(self),transparency,visibility,recurrence,extendedProperties(private))' });
      if (position.token) params.set('syncToken', position.token);
      if (position.page) params.set('pageToken', position.page);
      let payload: Row;
      try { payload = await collection.changes(params); }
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
        const shown = { title, ...(start ? { start } : {}), ...(end ? { end } : {}), location };
        const mirrorResponse = mirrorResponseStatus(event, mirrorEmail);
        const cleared = workMirrorMark(event) === WORK_MIRROR_CLEARED;
        const snapshot: GoogleChangeSnapshot = {
          ...shown,
          fingerprint: calendarFingerprint(event, mirror.guardEmails),
          ...(mirrorResponse && addressHash ? { mirrorResponse, mirrorEmailHash: addressHash } : {}),
          ...(cleared && mirrorResponse ? { mirrorSeenAfterClear: true } : {}),
        };
        if (!position.baseline) {
          // An older event may predate invitation marks. A previously observed guest disappearing on the
          // same setting is an opt-out too. Keep this evidence on a failed PATCH until the next observation.
          const removed = mirrorEmail && !mirrorResponse && isBusyEvent(event) && (!cleared || previous?.mirrorSeenAfterClear) &&
            (addedMirrorInvitation(event, mirrorEmail) ||
              (!isWorkMirrorOptedOut(event) && (previous?.mirrorEmailHash === addressHash ||
                (previous?.mirrorResponse && !previous.mirrorEmailHash && !mirror.retiringEmails.length))));
          if (mirrorEmail && !cancelled && !hasMirrorAttendee(event, mirrorEmail) &&
              !pendingMirrorSwap(event, mirror.retiringEmails) && (removed ? isWorkMirrorEligibleEvent(event) : canMirrorExistingEvent(event, options.now(), timeZone))) {
            if (removed && addressHash) {
              snapshot.mirrorEmailHash = addressHash;
              if (cleared) snapshot.mirrorSeenAfterClear = true;
            }
            try {
              if (typeof event.etag !== 'string' || !event.etag) throw new Error('Missing calendar version');
              await options.google.request(
                'calendar',
                withSendUpdates(`/calendars/primary/events/${encodeURIComponent(id)}`, removed ? 'none' : 'all'),
                {
                  method: 'PATCH',
                  signal,
                  ifMatch: event.etag,
                  body: removed ? {
                    extendedProperties: withWorkMirrorExtendedProperty(undefined, WORK_MIRROR_OPT_OUT_VALUE),
                  } : {
                    ...mirrorInvitation(event, mirrorEmail),
                    ...mirrorVisibilityField(event, mirror.privateVisibility),
                  },
                },
              );
            } catch (error) {
              if (!status(error, 409) && !status(error, 412)) {
                options.warn('calendar', 'work_mirror_failed');
              }
            }
          }
          const moved = previous && !cancelled && (start !== previous.start || end !== previous.end || location !== previous.location);
          const kind = cancelled ? 'event.cancelled' : moved ? 'event.moved' : previous ? 'event.updated' : 'event.created';
          const version = event.etag ?? event.updated ?? position.token;
          const key = hash([stream, id, version]);
          // An update that leaves title, time, place, description, meeting links and the other attendees' answers as they were
          // (a reminder, a calendar refresh) is evidence only. A snapshot stored before the fingerprint existed counts as unchanged once.
          const echo = kind === 'event.updated' && previous?.title === title &&
            (previous.fingerprint === undefined || previous.fingerprint === snapshot.fingerprint);
          const mirrorChanged = Boolean(mirrorEmail && mirrorResponse !== previous?.mirrorResponse);
          const mirrorDeclined = Boolean(
            mirrorEmail && !cancelled && mirrorResponse === 'declined' && previous?.mirrorResponse !== 'declined' &&
            (!event.end || isUpcomingEvent(event, options.now(), timeZone)),
          );
          const signals = {
            ownerDirect: true,
            ...(start ? { subjectAt: new Date(start) } : {}),
            ...(typeof event.recurringEventId === 'string' && event.recurringEventId ? { group: groupKey(calendarRef(collection.key, event.recurringEventId)) } : {}),
          };
          // Copies have different provider IDs and versions. Advance both cursors, but offer
          // an identical change only once in this poll. A silent refresh never hides a real edit.
          const uid = occurrenceKey(event);
          const copy = uid && !echo ? hash([uid, kind, shown, snapshot.fingerprint]) : undefined;
          if ((!copy || !emitted.has(copy)) && (!echo || (!mirrorChanged && !mirrorDeclined))) {
            const content = eventContent(
              `Change: ${kind.slice(6)}`, contentField('Title', title, 140),
              start ? `Starts: ${start}` : undefined, end ? `Ends: ${end}` : undefined,
              moved && previous.start ? `Was: ${previous.start}` : undefined,
              moved && previous.location !== location ? contentField('Place', location, 100) : undefined,
            );
            const contentPart = content ? { [EVENT_CONTENT_KEY]: content } : {};
            const eventId = calendarRef(collection.key, id);
            const detail = { eventId, ...shown, ...contentPart,
              ...(moved ? { previousStart: previous.start ?? null, previousEnd: previous.end ?? null, previousLocation: previous.location ?? null } : {}) };
            await sink.enqueue({ source: 'calendar', kind, dedupeKey: 'calendar:' + key, material: key,
              summary: cleanSourceText(`Calendar ${kind.slice(6)}: ${title}${start ? ' · ' + start : ''}`, 360),
              detail: Buffer.byteLength(JSON.stringify(detail)) <= EVENT_DETAIL_MAX_BYTES ? detail : { eventId, start, end, ...contentPart },
              occurredAt: options.now(), ...(echo ? { baseline: true } : {}),
              signals });
            if (copy) emitted.add(copy);
          }
          if (mirrorDeclined) {
            const declineKey = hash([stream, id, version, 'work_declined']);
            const declineContent = eventContent(
              'Work calendar declined',
              contentField('Title', title, 140),
              start ? `Starts: ${start}` : undefined,
              end ? `Ends: ${end}` : undefined,
              location ? contentField('Place', location, 100) : undefined,
            );
            const declineContentPart = declineContent ? { [EVENT_CONTENT_KEY]: declineContent } : {};
            const declineDetail = { eventId: id, ...shown, ...declineContentPart };
            await sink.enqueue({
              source: 'calendar',
              kind: 'event.work_declined',
              dedupeKey: 'calendar:work_declined:' + declineKey,
              material: declineKey,
              summary: cleanSourceText(`Work calendar declined: ${title}${start ? ' · ' + start : ''}`, 360),
              detail: Buffer.byteLength(JSON.stringify(declineDetail)) <= EVENT_DETAIL_MAX_BYTES
                ? declineDetail : { eventId: id, start, end, ...declineContentPart },
              occurredAt: options.now(),
              signals,
            });
          }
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
    const mirror = await readWorkMirrorSettings(options.settingsStore);
    const { calendars } = await discoverCalendars(options.google, signal, mirror.guardEmails, session.get);
    options.google.calendarCounts?.({ calendarsTried: calendars.length });
    const emitted = new Set<string>();
    let failures = 0;
    let failure: GoogleApiError | undefined;
    for (const collection of calendars) {
      try {
        await calendar(collection, account, generation, signal, mirror, emitted);
      } catch (error) {
        if (isStaleCalendar(collection, error)) {
          options.google.calendarCounts?.({ calendarsSkipped: 1 });
          continue;
        }
        if (error instanceof GoogleApiError) failure ??= error;
        failures++;
        if (signal.aborted) break;
      }
    }
    if (failures) {
      options.google.calendarCounts?.({ incompleteReads: failures });
      throw failure ?? new Error('Incomplete calendar sync');
    }
  };
}
