import { z } from 'zod';
import { mailIdSchema, type MailThread, type MailThreadsQuery, type MailPage, type MailLabel, type MailChanges,
  type MailActions, type MailActionResults } from '@jarvis/contracts';
import { boundedMap, check, cursor, digest, fault, MiB, opaque, resume, type Mailbox } from './mail-session.js';
import { envelope, gmailMessage, header, parts, readMessage, type RawMessage } from './mail-mime.js';

export async function message(box: Mailbox, id: string) {
  const raw = gmailMessage.parse(await box.call('/messages/' + opaque(id) + '?format=full', { maxResponseBytes: 32 * MiB }));
  check(raw.id === id);
  return raw;
}
async function thread(box: Mailbox, id: string, full = false) {
  const fields = full ? '' : '&fields=id,messages(id,threadId,historyId,labelIds,internalDate,snippet,payload(headers,mimeType,filename,parts))';
  const result = await box.call('/threads/' + opaque(id) + '?format=full' + fields, { maxResponseBytes: 32 * MiB });
  const entries = z.array(gmailMessage).min(1).parse(result.messages);
  check(result.id === id && entries.every(m => m.threadId === id));
  return entries;
}
function summarize(box: Mailbox, entries: RawMessage[], draftId?: string): MailThread {
  const last = entries.at(-1)!;
  const labels = [...new Set(entries.flatMap(m => m.labelIds))];
  const { messageId, threadId, at, subject, from } = envelope(last, box);
  return { messageId, threadId, at, subject, from, snippet: last.snippet, labelIds: labels,
    revision: digest(box.accountId, threadId, entries.map(m => [m.id, m.historyId, [...m.labelIds].sort()])),
    unread: labels.includes('UNREAD'), important: labels.includes('IMPORTANT'), starred: labels.includes('STARRED'),
    hasAttachments: entries.some(m => parts(m).files.length > 0), count: entries.length, ...(draftId ? { draftId } : {}) };
}
export async function detail(box: Mailbox, id: string, focus?: string) {
  const entries = await thread(box, id, true);
  check(!focus || entries.some(m => m.id === focus),404,'missing');
  return { thread: summarize(box, entries), messages: await boundedMap(entries, m => readMessage(box, m)) };
}

// Deliberately conservative, model-free views. Ignore drafts, bulk announcements and automated mail.
export function matchesView(box: Mailbox, entries: RawMessage[], folder: MailThreadsQuery['folder']) {
  if (folder !== 'needs_reply' && folder !== 'waiting') return true;
  const last = entries.filter(m => !m.labelIds.includes('DRAFT')).at(-1);
  if (!last || last.labelIds.some(l => ['TRASH','SPAM','CATEGORY_PROMOTIONS','CATEGORY_SOCIAL','CATEGORY_FORUMS'].includes(l))) return false;
  const mail = envelope(last, box);
  if (folder === 'waiting') return last.labelIds.includes('SENT') && mail.to.some(a => a.email.toLowerCase() !== box.email);
  return last.labelIds.includes('INBOX') && !last.labelIds.includes('SENT') && mail.from.email.toLowerCase() !== box.email &&
    !/no[-_.]?reply|do[-_.]?not[-_.]?reply/iu.test(mail.from.email) && !header(last.payload,'list-unsubscribe') &&
    !header(last.payload,'list-id') && !/bulk|list|junk/iu.test(header(last.payload,'precedence')) &&
    ['','no'].includes(header(last.payload,'auto-submitted').toLowerCase()) &&
    (last.labelIds.includes('IMPORTANT') || /[?？]/u.test(last.snippet + mail.subject) || entries.some(m => m.labelIds.includes('SENT')));
}
export async function listThreads(box: Mailbox, q: MailThreadsQuery): Promise<MailPage> {
  const scope = digest(box.accountId,q.folder,q.labelId,q.q);
  const drafts = q.folder === 'drafts';
  const label = q.folder === 'label' ? q.labelId : q.folder === 'needs_reply' ? 'INBOX' :
    q.folder === 'waiting' ? 'SENT' : drafts || q.folder === 'archive' ? undefined : q.folder.toUpperCase();
  const params = new URLSearchParams({ maxResults: String(q.limit) });
  if (q.cursor) params.set('pageToken',resume(scope,q.cursor));
  if (label) params.set('labelIds',label);
  if (q.folder === 'spam' || q.folder === 'trash') params.set('includeSpamTrash','true');
  const search = [q.folder === 'archive' ? '-in:inbox -in:trash -in:spam -is:draft -in:sent' : '', q.q].filter(Boolean).join(' ');
  if (search) params.set('q',search);
  const listing = await box.call((drafts ? '/drafts?' : '/threads?') + params);
  const rows = z.array(z.object({ id: mailIdSchema, message: z.object({ threadId: mailIdSchema, id: mailIdSchema }).optional() }))
    .max(q.limit).parse(listing[drafts ? 'drafts' : 'threads'] ?? []);
  const items = await boundedMap(rows, async row => {
    if (drafts) {
      check(row.message,503,'incomplete_content');
      return summarize(box, [await message(box,row.message.id)], row.id);
    }
    const entries = await thread(box, row.id);
    return matchesView(box, entries, q.folder) ? summarize(box,entries) : undefined;
  });
  return { items: items.filter((i): i is MailThread => !!i),
    nextCursor: listing.nextPageToken ? cursor(scope,z.string().parse(listing.nextPageToken)) : null,
    syncCursor: box.syncCursor, stale: false, fetchedAt: new Date().toISOString() };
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
      const entries = messageId ? [await message(box,messageId)] : await thread(box,threadId);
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
