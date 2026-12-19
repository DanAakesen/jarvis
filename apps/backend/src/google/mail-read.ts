import { z } from 'zod';
import { mailIdSchema, type MailThread, type MailThreadsQuery, type MailLabel, type MailChanges,
  type MailActions, type MailActionResults } from '@jarvis/contracts';
import { boundedMap, check, cursor, digest, fault, MiB, opaque, resume, type Mailbox } from './mail-session.js';
import { envelope, gmailMessage, parts, readMessage, type RawMessage } from './mail-mime.js';

export async function message(box: Mailbox, id: string) {
  const raw = gmailMessage.parse(await box.call('/messages/' + opaque(id) + '?format=full', { maxResponseBytes: 32 * MiB }));
  check(raw.id === id);
  return raw;
}
// Everything a list row, a view test or an action precondition reads, without bodies or MIME parts: Gmail bills
// threads.get 40 units for metadata and 120 for full (messages.get 20 and 60), whatever `fields` trims.
const metadataHeaders = ['From','To','Cc','Reply-To','Subject','List-Unsubscribe','List-Id','Feedback-ID','X-Campaign','X-CampaignID',
  'X-Mailgun-Sid','X-SG-EID','X-MC-User','Precedence','Auto-Submitted'];
const summaryQuery = '?format=metadata&' + metadataHeaders.map(name => 'metadataHeaders=' + name).join('&') + '&fields=';
const summaryFields = 'id,threadId,historyId,labelIds,internalDate,snippet,payload(mimeType,headers)';
export async function summaryMessage(box: Mailbox, id: string) {
  const raw = gmailMessage.parse(await box.call('/messages/' + opaque(id) + summaryQuery + summaryFields, { maxResponseBytes: 8 * MiB }));
  check(raw.id === id);
  return raw;
}
export async function readThread(box: Mailbox, id: string, mode: 'detail' | 'summary' = 'detail') {
  const result = mode === 'detail'
    ? await box.call('/threads/' + opaque(id) + '?format=full', { maxResponseBytes: 32 * MiB })
    : await box.call('/threads/' + opaque(id) + summaryQuery + 'id,historyId,messages(' + summaryFields + ')', { maxResponseBytes: 8 * MiB });
  const entries = z.array(gmailMessage).min(1).parse(result.messages);
  check(result.id === id && entries.every(m => m.threadId === id));
  return { entries, history: typeof result.historyId === 'string' ? result.historyId : undefined };
}
const thread = async (box: Mailbox, id: string) => (await readThread(box,id,'summary')).entries;
// A list row comes from format=metadata, which has no MIME tree. A multipart/mixed top level is how mail clients attach files.
const attached = (m: RawMessage) => parts(m).files.length > 0 || (!m.payload.parts && /^multipart\/mixed\b/iu.test(m.payload.mimeType ?? ''));
export function summarize(box: Mailbox, entries: RawMessage[], draftId?: string): MailThread {
  const last = entries.at(-1)!;
  const labels = [...new Set(entries.flatMap(m => m.labelIds))];
  const { messageId, threadId, at, subject, from } = envelope(last, box);
  return { messageId, threadId, at, subject, from, snippet: last.snippet, labelIds: labels,
    revision: digest(box.accountId, threadId, entries.map(m => [m.id, m.historyId, [...m.labelIds].sort()])),
    unread: labels.includes('UNREAD'), important: labels.includes('IMPORTANT'), starred: labels.includes('STARRED'),
    hasAttachments: entries.some(attached), count: entries.length, ...(draftId ? { draftId } : {}) };
}
/** The thread detail and Gmail's history ID for the thread, which tells a later list when the detail is out of date. */
export async function detailRead(box: Mailbox, id: string, focus?: string) {
  const { entries, history } = await readThread(box, id);
  check(!focus || entries.some(m => m.id === focus),404,'missing');
  return { history, body: { thread: summarize(box, entries), messages: await boundedMap(entries, m => readMessage(box, m)) } };
}
export const detail = async (box: Mailbox, id: string, focus?: string) => (await detailRead(box, id, focus)).body;

// Deliberately conservative, model-free views. Waiting is decided from conversation direction alone.
// Needs reply needs the message text too, so it lives in mail-needs-reply.ts.
export function matchesView(box: Mailbox, entries: RawMessage[], folder: MailThreadsQuery['folder']) {
  if (folder !== 'waiting') return true;
  const last = entries.filter(m => !m.labelIds.includes('DRAFT')).at(-1);
  if (!last || last.labelIds.some(l => ['TRASH','SPAM','CATEGORY_PROMOTIONS','CATEGORY_SOCIAL','CATEGORY_FORUMS'].includes(l))) return false;
  return last.labelIds.includes('SENT') && envelope(last, box).to.some(a => a.email.toLowerCase() !== box.email);
}
export async function changes(box: Mailbox, since: string): Promise<MailChanges> {
  const start = resume(box.accountId,since);
  const reset = { changedThreadIds: [], removedThreadIds: [], syncCursor: box.syncCursor, resetRequired: true };
  const changed = new Set<string>(), deleted = new Set<string>();
  const params = new URLSearchParams({ startHistoryId:start, maxResults:'500' });
  for (let page = 0; page < 8; page++) {
    let result;
    try { result = await box.call('/history?' + params, { maxResponseBytes: 5 * MiB }); }
    catch (e) { if (fault(e).code === 404) return reset; throw e; }
    const item = z.object({ threadId: mailIdSchema });
    const event = z.object({ message: item });
    for (const entry of z.array(z.object({
      messages: z.array(item).default([]), messagesDeleted: z.array(event).default([]), messagesAdded: z.array(event).default([]),
      labelsAdded: z.array(event).default([]), labelsRemoved: z.array(event).default([]),
    })).parse(result.history ?? [])) {
      for (const m of entry.messages) changed.add(m.threadId);
      for (const e of [...entry.messagesAdded,...entry.labelsAdded,...entry.labelsRemoved]) changed.add(e.message.threadId);
      for (const e of entry.messagesDeleted) deleted.add(e.message.threadId);
    }
    if (deleted.size > 50 || changed.size > 2000) return reset;
    if (result.nextPageToken) { params.set('pageToken',z.string().parse(result.nextPageToken)); continue; }
    // A deleted message only removes a thread if the last message has disappeared.
    await boundedMap([...deleted], async id => {
      try { await box.call('/threads/' + id + '?format=minimal&fields=id'); changed.add(id); deleted.delete(id); }
      catch (e) { if (fault(e).code !== 404) throw e; changed.delete(id); }
    });
    return { changedThreadIds: [...changed], removedThreadIds: [...deleted],
      syncCursor: cursor(box.accountId,opaque(result.historyId)), resetRequired: false };
  }
  return reset;
}
export function label(box: Mailbox, value: unknown): MailLabel {
  const { id, name, type, threadsUnread } = z.object({ id: mailIdSchema, name:z.string(), type:z.enum(['user','system']),
    threadsUnread:z.int().optional() }).parse(value);
  return { id, name, type, unread:threadsUnread ?? null, revision:digest(box.accountId,id,name,type) };
}
export async function labels(box: Mailbox) {
  const result = await box.call('/labels');
  return { labels: z.array(z.unknown()).parse(result.labels).map(v => label(box,v)) };
}
export async function userLabel(box: Mailbox, id: string) {
  const current = label(box,await box.call('/labels/' + opaque(id)));
  check(current.id === id && current.type === 'user',403,'system_label');
  return current;
}
export async function actions(box: Mailbox, input: MailActions): Promise<MailActionResults> {
  const { action, labelId } = input;
  if (labelId) await userLabel(box,labelId);
  const flags = { read:'-UNREAD', unread:'UNREAD', star:'STARRED', unstar:'-STARRED', important:'IMPORTANT',
    unimportant:'-IMPORTANT', archive:'-INBOX', inbox:'INBOX', spam:'SPAM -INBOX', unspam:'-SPAM INBOX',
    trash:'TRASH', restore:'-TRASH INBOX', add_label:labelId!, remove_label:'-' + labelId }[action].split(' ');
  const addLabelIds = flags.filter(v => !v.startsWith('-'));
  const removeLabelIds = flags.filter(v => v.startsWith('-')).map(v => v.slice(1));
  const results: MailActionResults['results'] = [];
  for (const { expectedRevision, ...target } of input.items) {
    let wrote = false;
    try {
      const { messageId, threadId } = target;
      const entries = messageId ? [await summaryMessage(box,messageId)] : await thread(box,threadId);
      const current = messageId ? envelope(entries[0]!,box) : summarize(box, entries);
      check(current.threadId === threadId && current.revision === expectedRevision);
      check(!entries.some(m => m.labelIds.includes('DRAFT')),409,'draft_present');
      if (entries.every(m => addLabelIds.every(l => m.labelIds.includes(l)) && removeLabelIds.every(l => !m.labelIds.includes(l)))) {
        results.push({ ...target, status:'unchanged', revision:expectedRevision });
        continue;
      }
      const path = messageId ? '/messages/' + messageId : '/threads/' + threadId;
      const post = async (suffix: string, body?: unknown) => {
        await box.call(path + suffix,{ method:'POST', body });
        wrote = true;
      };
      if (action === 'trash') await post('/trash');
      else {
        if (action === 'restore' && current.labelIds.includes('TRASH')) await post('/untrash');
        await post('/modify',{ addLabelIds, removeLabelIds:removeLabelIds.filter(l => l !== 'TRASH') });
      }
      results.push({ ...target, status:'applied' });
    } catch (e) {
      const error = fault(e);
      results.push({ ...target, status:wrote || error.unknown ? 'uncertain' : error.code === 409 ? 'conflict' : 'failed', error:error.reason });
    }
  }
  return { results };
}
