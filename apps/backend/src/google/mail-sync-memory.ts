import type { MailLabel, MailThread } from '@jarvis/contracts';
import type { ChangeRead, Counts, DraftRow, KnownThread, MailSyncStore, MirrorThread, StoredFile, SyncState, ThreadPage, ThreadQuery } from './mail-sync-types.js';
import { isTruncated } from './mail-sync-query.js';

interface Account {
  state: SyncState;
  threads: Map<string, MirrorThread & { sweep: number }>;
  drafts: Map<string, DraftRow>;
  labels: MailLabel[];
  log: { seq: number; id: string; removed: boolean }[];
  files: Map<string, Buffer>;
  lease?: { holder: string; until: number };
}

const clone = <T>(value: T): T => structuredClone(value);

export function matchesThread(thread: MirrorThread, query: ThreadQuery): boolean {
  const labels = new Set(thread.summary.labelIds);
  if (!query.labels.every(l => labels.has(l)) || query.notLabels.some(l => labels.has(l))) return false;
  const without = query.anyMessageWithout;
  if (without && !thread.messages.some(m => !m.labelIds.some(l => without.includes(l)))) return false;
  if (query.needsReply !== undefined && thread.needsReply !== query.needsReply) return false;
  if (query.waiting !== undefined && thread.waiting !== query.waiting) return false;
  if (query.hasAttachment !== undefined && thread.summary.hasAttachments !== query.hasAttachment) return false;
  if (query.beforeMs !== undefined && thread.at >= query.beforeMs) return false;
  if (query.afterMs !== undefined && thread.at < query.afterMs) return false;
  return query.terms.every(term => {
    const hit = thread.tokens.some(t => t.kind === term.kind && (term.exact ? t.token === term.token : t.token.startsWith(term.token)));
    return hit !== term.not;
  });
}

function page(rows: { at: number; id: string; item: MailThread }[], limit: number): ThreadPage {
  const items = rows.slice(0, limit);
  const last = items.length === limit && rows.length > limit ? rows[limit - 1] : undefined;
  return { items: items.map(r => clone(r.item)), next: last ? { at: last.at, id: last.id } : null };
}
const newest = (a: { at: number; id: string }, b: { at: number; id: string }) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const after = (row: { at: number; id: string }, cursor?: { at: number; id: string }) => !cursor || row.at < cursor.at || (row.at === cursor.at && row.id < cursor.id);

/** The mirror in process memory. Tests and the shared store contract use it; production persists in SQL. */
export function memoryMailSyncStore(): MailSyncStore {
  const accounts = new Map<string, Account>();
  const need = (id: string) => {
    const account = accounts.get(id);
    if (!account) throw new Error('mirror_not_initialised');
    return account;
  };
  const log = (a: Account, id: string, removed: boolean) => { a.state.seq++; a.log.push({ seq: a.state.seq, id, removed }); };
  return {
    async state(id) { const a = accounts.get(id); return a ? clone(a.state) : undefined; },
    async init(id, state) {
      let a = accounts.get(id);
      if (!a) { a = { state: clone(state), threads: new Map(), drafts: new Map(), labels: [], log: [], files: new Map() }; accounts.set(id, a); }
      return clone(a.state);
    },
    async patch(id, patch) { const a = need(id); a.state = { ...a.state, ...clone(patch) }; return clone(a.state); },
    async invalidateDrafts(id) { need(id).state.draftsRequested++; },
    async claim(id, holder, ttlMs) {
      const a = need(id);
      const now = Date.now();
      if (a.lease && a.lease.holder !== holder && a.lease.until > now) return false;
      a.lease = { holder, until: now + ttlMs };
      return true;
    },
    async release(id, holder) { const a = accounts.get(id); if (a?.lease?.holder === holder) delete a.lease; },
    async accounts() { return [...accounts.keys()]; },

    async known(id, ids) {
      const a = need(id);
      const out = new Map<string, KnownThread>();
      for (const threadId of ids) {
        const t = a.threads.get(threadId);
        if (t) out.set(threadId, { historyId: t.historyId, askMessageId: t.askMessageId, asks: t.asks,
          messages: new Map(t.messages.map(m => [m.messageId, { historyId: m.historyId, state: m.state, revision: m.message.revision }])) });
      }
      return out;
    },
    async unreadLabels(id, ids) {
      const a = need(id);
      return new Map(ids.flatMap(threadId => {
        const unread = a.threads.get(threadId)?.messages.map(m => m.labelIds).filter(l => l.includes('UNREAD')) ?? [];
        return unread.length ? [[threadId, clone(unread)] as const] : [];
      }));
    },
    async stamp(id, ids, sweep) { const a = need(id); for (const t of ids) { const row = a.threads.get(t); if (row) row.sweep = sweep; } },
    async put(id, thread, sweep) { const a = need(id); a.threads.set(thread.threadId, { ...clone(thread), sweep }); log(a, thread.threadId, false); },
    async remove(id, threadId) {
      const a = need(id);
      const had = a.threads.delete(threadId);
      for (const [key, d] of a.drafts) if (d.threadId === threadId) a.drafts.delete(key);
      if (had) log(a, threadId, true);
      return had;
    },
    async prune(id, sweep) {
      const a = need(id);
      const gone = [...a.threads.values()].filter(t => t.sweep < sweep).map(t => t.threadId);
      for (const t of gone) { a.threads.delete(t); log(a, t, true); }
      return gone;
    },
    async replaceDrafts(id, drafts) { const a = need(id); a.drafts = new Map(drafts.map(d => [d.draftId, clone(d)])); },
    async replaceLabels(id, labels) { need(id).labels = clone(labels); },
    async compact(id, keep) {
      const a = need(id);
      if (a.state.seq <= keep) return;
      const floor = a.state.seq - keep;
      a.log = a.log.filter(e => e.seq > floor);
      a.state.floorSeq = floor;
    },

    async labels(id) { return clone(need(id).labels); },
    async threads(id, query) {
      const a = need(id);
      const rows = [...a.threads.values()].filter(t => matchesThread(t, query))
        .map(t => ({ at: t.at, id: t.threadId, item: t.summary })).filter(r => after(r, query.cursor)).sort(newest);
      return page(rows, query.limit);
    },
    async drafts(id, limit) {
      const a = need(id);
      const rows = [...a.drafts.values()].flatMap(d => {
        const draft = a.threads.get(d.threadId)?.messages.find(m => m.messageId === d.messageId)?.draft;
        return draft ? [{ at: Date.parse(draft.at), id: d.draftId, item: { ...draft, draftId: d.draftId } }] : [];
      }).sort(newest);
      return page(rows, limit);
    },
    async unlistedDrafts(id, limit) {
      const a = need(id);
      const listed = new Set([...a.drafts.values()].map(d => d.messageId));
      return [...a.threads.values()].filter(t => t.messages.some(m => m.draft && !listed.has(m.messageId) &&
        !m.labelIds.includes('TRASH') && !m.labelIds.includes('SPAM'))).map(t => t.threadId).slice(0, limit);
    },
    async thread(id, threadId) { const t = need(id).threads.get(threadId); return t ? clone(t) : undefined; },
    async threadOfMessage(id, messageId) {
      for (const [threadId, t] of need(id).threads) if (t.messages.some(m => m.messageId === messageId)) return threadId;
      return undefined;
    },
    async changes(id, generation, afterSeq, limit): Promise<ChangeRead> {
      const a = need(id);
      const { seq, floorSeq } = a.state;
      if (generation !== a.state.generation || afterSeq < floorSeq || afterSeq > seq) {
        return { changed: [], removed: [], seq, more: false, reset: true, generation: a.state.generation };
      }
      const rows = a.log.filter(e => e.seq > afterSeq).slice(0, limit + 1);
      const more = rows.length > limit;
      const window = rows.slice(0, limit);
      const last = new Map<string, boolean>();
      for (const e of window) last.set(e.id, e.removed);
      return { changed: [...last].filter(([, r]) => !r).map(([t]) => t), removed: [...last].filter(([, r]) => r).map(([t]) => t),
        seq: window.length ? window.at(-1)!.seq : seq, more, reset: false, generation: a.state.generation };
    },
    async counts(id): Promise<Counts> {
      const a = need(id);
      const messages = [...a.threads.values()].flatMap(t => t.messages);
      return { threads: a.threads.size, messages: messages.length, bodiesUnavailable: messages.filter(m => m.state === 'unavailable').length, files: a.files.size };
    },
    async recoverable(id, limit, cursor) {
      return [...need(id).threads.values()].filter(t => t.messages.some(isTruncated))
        .sort((x, y) => y.at - x.at || (x.threadId < y.threadId ? 1 : -1))
        .filter(t => !cursor || t.at < cursor.at || (t.at === cursor.at && t.threadId < cursor.id))
        .slice(0, limit).map(t => ({ at: t.at, id: t.threadId }));
    },

    async file(id, messageId, attachmentId): Promise<StoredFile | undefined> {
      const a = need(id);
      const key = messageId + '\n' + attachmentId;
      const data = a.files.get(key);
      if (!data) return undefined;
      a.files.delete(key);
      a.files.set(key, data);
      return { data: Buffer.from(data) };
    },
    async putFile(id, messageId, attachmentId, data, budget) {
      const a = need(id);
      const key = messageId + '\n' + attachmentId;
      a.files.delete(key);
      a.files.set(key, Buffer.from(data));
      let total = [...a.files.values()].reduce((sum, d) => sum + d.length, 0);
      for (const [key, d] of a.files) {
        if (total <= budget || a.files.size <= 1) break;
        a.files.delete(key);
        total -= d.length;
      }
    },
  };
}
