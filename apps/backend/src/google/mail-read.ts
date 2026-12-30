import { z } from 'zod';
import { mailIdSchema, type MailThread, type MailThreadsQuery, type MailLabel, type MailChanges,
  type MailActions, type MailActionResults } from '@jarvis/contracts';
import { boundedMap, check, cursor, digest, fault, MiB, opaque, resume, type Mailbox } from './mail-session.js';
import { envelope, gmailMessage, messageRevision, parts, readMessage, threadRevision, type RawMessage } from './mail-mime.js';
import type { GmailSession } from './api-client.js';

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
    revision: threadRevision(box, threadId, entries),
    unread: labels.includes('UNREAD'), important: labels.includes('IMPORTANT'), starred: labels.includes('STARRED'),
    hasAttachments: entries.some(attached), count: entries.length, ...(draftId ? { draftId } : {}) };
}
export const hasDraft = (messages: readonly { labelIds: readonly string[] }[]) => messages.some(m => m.labelIds.includes('DRAFT'));
/**
 * A draft moved to Gmail's Bin was discarded. Like Gmail, a conversation that still has mail outside the Bin no longer
 * shows it; a conversation entirely in the Bin keeps everything. `focus` is a message the reader asked for by id.
 */
export function withoutBinnedDrafts<T extends { labelIds: readonly string[] }>(messages: T[], focus?: (m: T) => boolean) {
  if (messages.every(m => m.labelIds.includes('TRASH'))) return messages;
  return messages.filter(m => focus?.(m) || !(m.labelIds.includes('DRAFT') && m.labelIds.includes('TRASH')));
}
/** The row without binned drafts. Its revision still covers every message, which is what actions compare. */
export function conversationRow(box: Mailbox, entries: RawMessage[]): MailThread {
  const shown = withoutBinnedDrafts(entries);
  const row = summarize(box, shown);
  return shown.length === entries.length ? row : { ...row, revision: threadRevision(box, row.threadId, entries) };
}
/**
 * The thread detail and Gmail's history ID for the thread, which tells a later list when the detail is out of date. A
 * draft can be discarded without moving that position, so a conversation holding one gives no ID and is never kept.
 */
export async function detailRead(box: Mailbox, id: string, focus?: string) {
  const { entries, history } = await readThread(box, id);
  check(!focus || entries.some(m => m.id === focus),404,'missing');
  const shown = withoutBinnedDrafts(entries, m => m.id === focus);
  return { history: hasDraft(entries) ? undefined : history,
    body: { thread: conversationRow(box, entries), messages: await boundedMap(shown, m => readMessage(box, m)) } };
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
const folderLabels: Partial<Record<MailThreadsQuery['folder'], string>> =
  { inbox:'INBOX', needs_reply:'INBOX', starred:'STARRED', sent:'SENT', drafts:'DRAFT', spam:'SPAM', trash:'TRASH' };
/** A message carrying any of these is not in Archive, nor is one in Trash or Spam. The Gmail Archive search says the same. */
export const notArchived = ['INBOX','SENT','DRAFT'];
/**
 * A list row is unread only when a message that is in the listed folder is unread, the same messages the folder's count
 * covers. `unread` holds the labels of each unread message of the conversation. Waiting is a view of whole conversations,
 * so any message outside Trash and Spam counts, and the open conversation is not folder-bound.
 */
export function unreadIn(unread: readonly (readonly string[])[], folder: MailThreadsQuery['folder'], labelId?: string) {
  const own = folder === 'label' ? labelId : folderLabels[folder];
  return unread.some(labels => (!own || labels.includes(own)) && (folder !== 'archive' || !notArchived.some(l => labels.includes(l))) &&
    (own === 'TRASH' || (!labels.includes('TRASH') && (own === 'SPAM' || !labels.includes('SPAM')))));
}
// A count that is missing or malformed is unavailable; it never fails the answer around it.
const messageCount = z.int().nonnegative().optional().catch(undefined);
export function label(box: Mailbox, value: unknown): MailLabel {
  const { id, name, type, messagesUnread } = z.object({ id: mailIdSchema, name:z.string(), type:z.enum(['user','system']),
    messagesUnread: messageCount }).parse(value);
  return { id, name, type, unread:messagesUnread ?? null, revision:digest(box.accountId,id,name,type) };
}
const countedFolders = ['INBOX','STARRED','SPAM','TRASH','SENT','DRAFT'];
const countWaitMs = 1500;
const counted = z.object({ id: mailIdSchema, messagesUnread: messageCount });
/**
 * Gmail's label list carries no counts. Only `labels.get` does (1 quota unit each), so unread messages are read for the
 * folders first and then for the owner's labels, except those whose `known` count still holds. A count not read before the
 * deadline is null, never zero, and is read on a later call. `limited` receives a throttle, which stops the reads.
 */
export async function labels(box: Mailbox, { known, waitMs = countWaitMs, limited }:
  { known?: ReadonlyMap<string,number>; waitMs?: number; limited?: ((error: unknown) => void) | undefined } = {}) {
  const result = await box.call('/labels');
  const listed = z.array(z.unknown()).parse(result.labels).map(v => label(box,v));
  const counts = new Map(known);
  const wanted = [...countedFolders.filter(id => listed.some(l => l.id === id)),
    ...listed.filter(l => l.type === 'user').sort((a,b) => a.name.localeCompare(b.name)).map(l => l.id)]
    .filter(id => !counts.has(id));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    new Promise<void>(resolve => { timer = setTimeout(resolve,waitMs); }),
    boundedMap(wanted, async id => {
      if (stopped) return;
      try {
        const found = counted.parse(await box.call('/labels/' + opaque(id) + '?fields=id,messagesUnread'));
        if (found.id === id && found.messagesUnread !== undefined) counts.set(id,found.messagesUnread);
      } catch (error) {
        if (fault(error).code !== 429) return;
        stopped = true;
        limited?.(error);
      }
    }),
  ]);
  stopped = true;
  clearTimeout(timer);
  return { labels: listed.map(l => ({ ...l, unread: counts.get(l.id) ?? null })) };
}
const labelChanges = z.array(z.object({ message: z.object({ labelIds: z.array(mailIdSchema).optional() }),
  labelIds: z.array(mailIdSchema).optional() })).default([]);
const historyRecords = z.array(z.object({ messagesAdded: labelChanges, messagesDeleted: labelChanges,
  labelsAdded: labelChanges, labelsRemoved: labelChanges })).default([]);
/** The labels whose counts these history records may have changed; undefined when a record names none, so any may have. */
export function touchedLabels(history: unknown): Set<string> | undefined {
  const touched = new Set<string>();
  for (const record of historyRecords.parse(history)) {
    for (const change of Object.values(record).flat()) {
      if (!change.message.labelIds && !change.labelIds) return undefined;
      for (const id of [...change.message.labelIds ?? [], ...change.labelIds ?? []]) touched.add(id);
    }
  }
  return touched;
}
async function touchedSince(box: Mailbox, start: string) {
  const params = new URLSearchParams({ startHistoryId:start, maxResults:'500' });
  const touched = new Set<string>();
  for (let page = 0; page < 8; page++) {
    const result = await box.call('/history?' + params, { maxResponseBytes: 5 * MiB });
    const found = touchedLabels(result.history);
    if (!found) return undefined;
    for (const id of found) touched.add(id);
    if (typeof result.nextPageToken !== 'string') return touched;
    params.set('pageToken',result.nextPageToken);
  }
  return undefined;
}
/**
 * Whether a draft may have been saved, discarded or sent since `start`. Gmail keeps no labels for a deleted message, so
 * any deletion counts; other mail that leaves drafts alone does not. More history than is read counts too.
 */
export async function draftsChangedSince(box: Mailbox, start: string) {
  const params = new URLSearchParams({ startHistoryId:start, maxResults:'500' });
  for (let page = 0; page < 8; page++) {
    const result = await box.call('/history?' + params, { maxResponseBytes: 5 * MiB });
    const touched = touchedLabels(result.history);
    if (!touched || touched.has('DRAFT') || historyRecords.parse(result.history).some(r => r.messagesDeleted.length)) return true;
    if (typeof result.nextPageToken !== 'string') return false;
    params.set('pageToken',result.nextPageToken);
  }
  return true;
}
/**
 * Folder counts are read from Gmail on every call. The owner's labels, which can be many, are kept per mailbox and read
 * again only when Gmail's history names them, so a refresh costs a few calls however many labels exist.
 */
export function createLabelCounts() {
  const kept = new Map<string,{ historyId: string; counts: Map<string,number> }>();
  return async (box: Mailbox, limited?: (error: unknown) => void) => {
    // The profile's position, read before any count: a change during the reads is looked at again next time.
    const historyId = resume(box.accountId,box.syncCursor);
    const prior = kept.get(box.accountId);
    let known = prior?.counts;
    if (prior?.counts.size && prior.historyId !== historyId) {
      const touched = await touchedSince(box,prior.historyId).catch(error => {
        if (fault(error).code === 429) throw error;
        return undefined;
      });
      known = touched && new Map([...prior.counts].filter(([id]) => !touched.has(id)));
    }
    const result = await labels(box,{ known: known ?? new Map(), limited });
    if (!kept.has(box.accountId) && kept.size >= 16) kept.delete(kept.keys().next().value!);
    kept.set(box.accountId,{ historyId,
      counts:new Map(result.labels.flatMap(l => l.type !== 'user' || l.unread === null ? [] : [[l.id,l.unread]])) });
    return result;
  };
}
export async function userLabel(box: Mailbox, id: string) {
  const current = label(box,await box.call('/labels/' + opaque(id)));
  check(current.id === id && current.type === 'user',403,'system_label');
  return current;
}
// Gmail leaves out an empty label list, but a missing field proves nothing, so none is read as "no labels".
const written = z.object({ id: mailIdSchema, threadId: mailIdSchema, historyId: z.string().regex(/^\d+$/u),
  labelIds: z.array(mailIdSchema) });
/**
 * The revision of a target after a write, only when `reply` proves it: exactly the messages the caller saw, only the
 * requested label changes, and a newer history ID wherever labels changed. Anything missing or extra proves nothing.
 */
function writtenRevision(box: Mailbox, target: { threadId: string; messageId?: string }, before: RawMessage[],
  reply: Record<string, unknown>, add: string[], remove: string[]) {
  const { threadId, messageId } = target;
  const parsed = z.array(written).safeParse(messageId ? [reply] : reply.messages);
  if (!parsed.success || parsed.data.length !== before.length || (!messageId && reply.id !== threadId)) return;
  const found = new Map(parsed.data.map(m => [m.id, m]));
  // Trashing may also take a message out of the Inbox.
  const mayDrop = add.includes('TRASH') ? ['INBOX'] : [];
  const after = before.flatMap(prior => {
    const next = found.get(prior.id);
    if (next?.threadId !== threadId || !/^\d+$/u.test(prior.historyId)) return [];
    const wanted = new Set([...prior.labelIds, ...add].filter(l => !remove.includes(l)));
    const exact = next.labelIds.every(l => wanted.has(l)) && [...wanted].every(l => next.labelIds.includes(l) || mayDrop.includes(l));
    const changed = next.labelIds.length !== prior.labelIds.length || !next.labelIds.every(l => prior.labelIds.includes(l));
    const advanced = BigInt(next.historyId) - BigInt(prior.historyId);
    return exact && (changed ? advanced > 0n : advanced >= 0n) ? [next] : [];
  });
  if (after.length !== before.length) return;
  return messageId ? messageRevision(box, after[0]!) : threadRevision(box, threadId, after);
}
/**
 * A new revision lets a client Undo the whole target with the opposite action (Read and Unread, Archive and Inbox,
 * Trash and Restore, ...). That puts every message back only if the action changes each of them in full.
 */
function reversible(action: MailActions['action'], before: RawMessage[], add: string[], remove: string[]) {
  // Gmail's trash also takes messages out of the Inbox and may take them out of Spam, so a Trash on either side depends on both.
  const takes = action === 'trash' ? [...remove, 'INBOX'] : remove;
  const trashing = action === 'trash' || action === 'restore';
  return before.every(m => add.every(l => !m.labelIds.includes(l)) && takes.every(l => m.labelIds.includes(l)) &&
    !(trashing && m.labelIds.includes('SPAM')));
}
/** The longest a whole request waits for the optional reads that prove new revisions. */
const proofMs = 2000;
/**
 * `confirm` makes the optional read after a write and `writesDone` runs once before those reads. A refused, failed or
 * late read only withholds revisions.
 */
export async function actions(box: Mailbox, input: MailActions, confirm: GmailSession['call'] = box.call,
  writesDone?: () => Promise<void>): Promise<MailActionResults> {
  const { action, labelId } = input;
  if (labelId) await userLabel(box,labelId);
  const flags = { read:'-UNREAD', unread:'UNREAD', star:'STARRED', unstar:'-STARRED', important:'IMPORTANT',
    unimportant:'-IMPORTANT', archive:'-INBOX', inbox:'INBOX', spam:'SPAM -INBOX', unspam:'-SPAM INBOX',
    trash:'TRASH', restore:'-TRASH INBOX', add_label:labelId!, remove_label:'-' + labelId }[action].split(' ');
  const addLabelIds = flags.filter(v => !v.startsWith('-'));
  const removeLabelIds = flags.filter(v => v.startsWith('-')).map(v => v.slice(1));
  const results: MailActionResults['results'] = [];
  const unproven: { result: MailActionResults['results'][number]; read: () => Promise<string | undefined> }[] = [];
  // False once one applied item cannot be proved or one outcome is unknown: no more reads are worth their quota.
  let undoable = true;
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
      let reply: Record<string, unknown> = {};
      const post = async (suffix: string, body?: unknown) => {
        reply = await box.call(path + suffix,{ method:'POST', body });
        wrote = true;
      };
      if (action === 'trash') await post('/trash');
      else {
        if (action === 'restore' && current.labelIds.includes('TRASH')) await post('/untrash');
        await post('/modify',{ addLabelIds, removeLabelIds:removeLabelIds.filter(l => l !== 'TRASH') });
      }
      const result: MailActionResults['results'][number] = { ...target, status:'applied' };
      results.push(result);
      if (!reversible(action,entries,addLabelIds,removeLabelIds)) { undoable = false; continue; }
      const prove = (value: Record<string, unknown>) => writtenRevision(box,target,entries,value,addLabelIds,removeLabelIds);
      const revision = prove(reply);
      if (revision) result.revision = revision;
      else {
        // A reply without history IDs or labels needs one read, which carries no headers or bodies.
        const fields = 'id,threadId,historyId,labelIds';
        unproven.push({ result, read: async () => prove(await confirm(path + '?format=minimal&fields=' +
          (messageId ? fields : 'id,messages(' + fields + ')'))) });
      }
    } catch (e) {
      const error = fault(e);
      const status = wrote || error.unknown ? 'uncertain' : error.code === 409 ? 'conflict' : 'failed';
      if (status === 'uncertain') undoable = false;
      results.push({ ...target, status, error:error.reason });
    }
  }
  if (undoable && unproven.length) {
    await writesDone?.().catch(() => undefined);
    // Optional. One deadline covers the batch: no read starts after it and a late answer changes nothing.
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      new Promise<void>(resolve => { timer = setTimeout(() => { expired = true; resolve(); },proofMs); }),
      boundedMap(unproven, async ({ result, read }) => {
        if (expired || !undoable) return;
        const revision = await read().catch(() => undefined);
        if (expired) return;
        if (revision) result.revision = revision;
        else undoable = false;
      }),
    ]);
    clearTimeout(timer);
  }
  // Clients Undo whatever carries a revision, so a partial set would leave changed mail behind: all applied or none.
  if (results.some(r => r.status === 'uncertain' || (r.status === 'applied' && !r.revision))) {
    for (const r of results) if (r.status === 'applied') delete r.revision;
  }
  return { results };
}
