import sql from 'mssql';
import type { MailLabel } from '@jarvis/contracts';
import type { ChangeRead, Counts, DraftRow, KnownThread, MailSyncStore, MirrorMessage, MirrorThread, StoredFile, SyncState, ThreadPage, ThreadQuery } from './mail-sync-types.js';

interface StateRow {
  stage: SyncState['stage']; history_id: string | null; generation: number; seq: number | string; floor_seq: number | string; sweep: number;
  streams_json: string; pending_json: string; skipped_json: string; recent_ready: boolean; history_complete: boolean; recovering: boolean; last_synced_at: Date | null;
  next_attempt_at: Date | null; failures: number; error: string | null; labels_at: Date | null;
  notify_state: SyncState['notifyState']; notify_expires_at: Date | null;
}
const iso = (value: Date | null) => value ? value.toISOString() : null;
const date = (value: string | null) => value ? new Date(value) : null;
const toState = (r: StateRow): SyncState => {
  const { requested = 0, ...streams } = JSON.parse(r.streams_json) as SyncState['streams'] & { requested?: number };
  return {
    stage: r.stage, historyId: r.history_id, generation: r.generation, seq: Number(r.seq), floorSeq: Number(r.floor_seq), sweep: r.sweep,
    streams, draftsRequested: requested, pending: JSON.parse(r.pending_json) as string[],
    skipped: JSON.parse(r.skipped_json) as string[],
    recentReady: r.recent_ready, historyComplete: r.history_complete, recovering: r.recovering, lastSyncedAt: iso(r.last_synced_at), nextAttemptAt: iso(r.next_attempt_at),
    failures: r.failures, error: r.error, labelsAt: iso(r.labels_at), notifyState: r.notify_state, notifyExpiresAt: iso(r.notify_expires_at),
  };
};
/** The draft request count lives in `streams_json`; a write of the streams keeps the stored value in the same statement. */
const requested = "ISNULL(TRY_CONVERT(int,JSON_VALUE(streams_json,'$.requested')),0)";

type Column = { column: string; type: () => sql.ISqlTypeFactoryWithNoParams | sql.ISqlType; value: (state: SyncState) => unknown; set?: (value: string) => string };
const columns: Partial<Record<keyof SyncState, Column>> = {
  stage: { column: 'stage', type: () => sql.VarChar(16), value: s => s.stage },
  historyId: { column: 'history_id', type: () => sql.VarChar(32), value: s => s.historyId },
  generation: { column: 'generation', type: () => sql.Int, value: s => s.generation },
  sweep: { column: 'sweep', type: () => sql.Int, value: s => s.sweep },
  streams: { column: 'streams_json', type: () => sql.NVarChar(sql.MAX), value: s => JSON.stringify(s.streams), set: v => `JSON_MODIFY(${v},'$.requested',${requested})` },
  pending: { column: 'pending_json', type: () => sql.NVarChar(sql.MAX), value: s => JSON.stringify(s.pending) },
  skipped: { column: 'skipped_json', type: () => sql.NVarChar(sql.MAX), value: s => JSON.stringify(s.skipped) },
  recentReady: { column: 'recent_ready', type: () => sql.Bit, value: s => s.recentReady },
  historyComplete: { column: 'history_complete', type: () => sql.Bit, value: s => s.historyComplete },
  recovering: { column: 'recovering', type: () => sql.Bit, value: s => s.recovering },
  lastSyncedAt: { column: 'last_synced_at', type: () => sql.DateTime2(3), value: s => date(s.lastSyncedAt) },
  nextAttemptAt: { column: 'next_attempt_at', type: () => sql.DateTime2(3), value: s => date(s.nextAttemptAt) },
  failures: { column: 'failures', type: () => sql.Int, value: s => s.failures },
  error: { column: 'error', type: () => sql.VarChar(32), value: s => s.error },
  labelsAt: { column: 'labels_at', type: () => sql.DateTime2(3), value: s => date(s.labelsAt) },
  notifyState: { column: 'notify_state', type: () => sql.VarChar(12), value: s => s.notifyState },
  notifyExpiresAt: { column: 'notify_expires_at', type: () => sql.DateTime2(3), value: s => date(s.notifyExpiresAt) },
};

const escapeLike = (value: string) => value.replace(/[\\%_[]/gu, m => '\\' + m);
const id = sql.VarChar(128);
const json = sql.NVarChar(sql.MAX);
/** A thread-index entry no Gmail label id can equal. */
const draftMark = '~draft';

/** The mirror in SQL Server. Every statement is scoped by account_id; the routes check ownership before a store call. */
export function sqlMailSyncStore(pool: sql.ConnectionPool): MailSyncStore {
  const req = (account: string, source: { request(): sql.Request } = pool) => source.request().input('account', sql.Char(64), account);
  const read = async (account: string) => {
    const result = await req(account).query<StateRow>('SELECT * FROM dbo.mail_sync_state WHERE account_id=@account');
    const row = result.recordset[0];
    return row ? toState(row) : undefined;
  };
  async function transact<T>(run: (t: sql.Transaction) => Promise<T>): Promise<T> {
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      const value = await run(transaction);
      await transaction.commit();
      return value;
    } catch (error) {
      try { await transaction.rollback(); } catch { /* the transaction may already be gone */ }
      throw error;
    }
  }
  /** Takes the account's write lock and returns the next change sequence. */
  async function nextSeq(t: sql.Transaction, account: string, n = 1) {
    const result = await req(account, t).input('n', sql.Int, n).query<{ seq: number | string }>(
      'UPDATE dbo.mail_sync_state SET seq=seq+@n OUTPUT inserted.seq WHERE account_id=@account');
    if (!result.recordset[0]) throw new Error('mirror_not_initialised');
    return Number(result.recordset[0].seq);
  }
  const deleteThread = async (t: sql.Transaction, account: string, thread: string) => {
    const request = () => req(account, t).input('thread', id, thread);
    for (const table of ['mail_thread_labels', 'mail_search', 'mail_messages', 'mail_drafts']) {
      await request().query(`DELETE FROM dbo.${table} WHERE account_id=@account AND thread_id=@thread`);
    }
    const result = await request().query('DELETE FROM dbo.mail_threads WHERE account_id=@account AND thread_id=@thread');
    return result.rowsAffected[0]! > 0;
  };
  const removeOne = (account: string, thread: string) => transact(async t => {
    if (!await deleteThread(t, account, thread)) return false;
    const seq = await nextSeq(t, account);
    await req(account, t).input('seq', sql.BigInt, seq).input('thread', id, thread)
      .query('INSERT dbo.mail_changes(account_id,seq,thread_id,removed) VALUES(@account,@seq,@thread,1)');
    return true;
  });
  const idList = (ids: string[]) => JSON.stringify(ids);

  return {
    state: read,
    async init(account, state) {
      const columnsList = Object.values(columns) as Column[];
      const request = req(account).input('seq', sql.BigInt, state.seq).input('floor', sql.BigInt, state.floorSeq);
      columnsList.forEach((c, i) => request.input('v' + i, c.type(), c.value(state)));
      await request.query(`IF NOT EXISTS(SELECT 1 FROM dbo.mail_sync_state WHERE account_id=@account)
        INSERT dbo.mail_sync_state(account_id,seq,floor_seq,${columnsList.map(c => c.column).join(',')})
        VALUES(@account,@seq,@floor,${columnsList.map((_, i) => '@v' + i).join(',')})`);
      return (await read(account))!;
    },
    async patch(account, patch) {
      const entries = Object.keys(patch).map(k => [k, columns[k as keyof SyncState]] as const).filter((e): e is [string, Column] => !!e[1]);
      if (entries.length) {
        const request = req(account);
        const next = { ...(await read(account))!, ...patch } as SyncState;
        entries.forEach(([, c], i) => request.input('v' + i, c.type(), c.value(next)));
        await request.query(`UPDATE dbo.mail_sync_state SET ${entries.map(([, c], i) => `${c.column}=${c.set?.('@v' + i) ?? '@v' + i}`).join(',')},updated_at=SYSUTCDATETIME() WHERE account_id=@account`);
      }
      return (await read(account))!;
    },
    async invalidateDrafts(account) {
      await req(account).query(`UPDATE dbo.mail_sync_state SET streams_json=JSON_MODIFY(streams_json,'$.requested',${requested}+1),updated_at=SYSUTCDATETIME() WHERE account_id=@account`);
    },
    async claim(account, holder, ttlMs) {
      const result = await req(account).input('holder', sql.UniqueIdentifier, holder).input('ttl', sql.Int, ttlMs).query(
        `UPDATE dbo.mail_sync_state SET lease_holder=@holder,lease_until=DATEADD(millisecond,@ttl,SYSUTCDATETIME())
         WHERE account_id=@account AND (lease_holder IS NULL OR lease_holder=@holder OR lease_until<SYSUTCDATETIME())`);
      return result.rowsAffected[0]! > 0;
    },
    async release(account, holder) {
      await req(account).input('holder', sql.UniqueIdentifier, holder).query(
        'UPDATE dbo.mail_sync_state SET lease_holder=NULL,lease_until=NULL WHERE account_id=@account AND lease_holder=@holder');
    },
    async accounts(owner) {
      const result = await pool.request().input('owner', sql.UniqueIdentifier, owner).query<{ account_id: string }>(
        'SELECT s.account_id FROM dbo.mail_sync_state s JOIN dbo.mail_accounts a ON a.account_id=s.account_id WHERE a.owner_object_id=@owner');
      return result.recordset.map(r => r.account_id);
    },

    async known(account, ids) {
      const out = new Map<string, KnownThread>();
      if (!ids.length) return out;
      const threads = await req(account).input('ids', json, idList(ids)).query<{ thread_id: string; history_id: string; ask_message_id: string | null; asks: boolean }>(
        `SELECT thread_id,history_id,ask_message_id,asks FROM dbo.mail_threads WHERE account_id=@account
         AND thread_id IN (SELECT value FROM OPENJSON(@ids))`);
      for (const r of threads.recordset) out.set(r.thread_id, { historyId: r.history_id, askMessageId: r.ask_message_id, asks: r.asks, messages: new Map() });
      if (!out.size) return out;
      const messages = await req(account).input('ids', json, idList(ids)).query<{ message_id: string; thread_id: string; history_id: string; body_state: 'ready' | 'unavailable'; revision: string | null }>(
        `SELECT message_id,thread_id,history_id,body_state,JSON_VALUE(message_json,'$.revision') AS revision FROM dbo.mail_messages WHERE account_id=@account
         AND thread_id IN (SELECT value FROM OPENJSON(@ids))`);
      for (const m of messages.recordset) out.get(m.thread_id)?.messages.set(m.message_id, { historyId: m.history_id, state: m.body_state, revision: m.revision ?? '' });
      return out;
    },
    async unreadLabels(account, ids) {
      const out = new Map<string, string[][]>();
      if (!ids.length) return out;
      const result = await req(account).input('ids', json, idList(ids)).query<{ thread_id: string; labels: string }>(
        `SELECT thread_id,JSON_QUERY(message_json,'$.labelIds') AS labels FROM dbo.mail_messages WHERE account_id=@account
         AND thread_id IN (SELECT value FROM OPENJSON(@ids))
         AND EXISTS(SELECT 1 FROM OPENJSON(message_json,'$.labelIds') WHERE value='UNREAD')`);
      for (const r of result.recordset) out.set(r.thread_id, [...out.get(r.thread_id) ?? [], JSON.parse(r.labels) as string[]]);
      return out;
    },
    async stamp(account, ids, sweep) {
      if (!ids.length) return;
      await req(account).input('ids', json, idList(ids)).input('sweep', sql.Int, sweep).query(
        `UPDATE dbo.mail_threads SET seen_sweep=@sweep WHERE account_id=@account AND thread_id IN (SELECT value FROM OPENJSON(@ids))`);
    },
    async put(account, thread, sweep) {
      await transact(async t => {
        const seq = await nextSeq(t, account);
        const request = () => req(account, t).input('thread', id, thread.threadId);
        const messages = JSON.stringify(thread.messages.map((m, p) => ({ i: m.messageId, h: m.historyId, a: m.at, p, s: m.state, r: m.message.revision, m: m.message, d: m.draft ?? null })));
        await request().input('history', sql.VarChar(32), thread.historyId).input('at', sql.BigInt, thread.at)
          .input('count', sql.Int, thread.messages.length).input('needs', sql.Bit, thread.needsReply).input('waiting', sql.Bit, thread.waiting)
          .input('ask', id, thread.askMessageId).input('asks', sql.Bit, thread.asks).input('sweep', sql.Int, sweep)
          .input('summary', json, JSON.stringify(thread.summary)).query(
          `UPDATE dbo.mail_threads SET history_id=@history,at_ms=@at,message_count=@count,needs_reply=@needs,waiting=@waiting,
             ask_message_id=@ask,asks=@asks,seen_sweep=@sweep,summary_json=@summary WHERE account_id=@account AND thread_id=@thread;
           IF @@ROWCOUNT=0 INSERT dbo.mail_threads(account_id,thread_id,history_id,at_ms,message_count,needs_reply,waiting,ask_message_id,asks,seen_sweep,summary_json)
             VALUES(@account,@thread,@history,@at,@count,@needs,@waiting,@ask,@asks,@sweep,@summary)`);
        // The index also marks a thread holding draft details, whatever its labels say, so unlisted drafts are found from the index.
        const labelIds = [...thread.summary.labelIds, ...(thread.messages.some(m => m.draft) ? [draftMark] : [])];
        await request().input('labels', json, JSON.stringify(labelIds)).query(
          `DELETE FROM dbo.mail_thread_labels WHERE account_id=@account AND thread_id=@thread;
           INSERT dbo.mail_thread_labels(account_id,thread_id,label_id)
             SELECT DISTINCT @account,@thread,CONVERT(varchar(128),value) FROM OPENJSON(@labels)`);
        await request().input('tokens', json, JSON.stringify(thread.tokens.map(x => ({ k: x.kind, t: x.token })))).query(
          `DELETE FROM dbo.mail_search WHERE account_id=@account AND thread_id=@thread;
           INSERT dbo.mail_search(account_id,kind,token,thread_id)
             SELECT DISTINCT @account,k,t,@thread FROM OPENJSON(@tokens) WITH (k char(1) '$.k', t nvarchar(64) '$.t')`);
        // Only messages that are new or changed (revision, place, body state or draft details) are rewritten; the rest keep their stored row.
        const same = `EXISTS(SELECT 1 FROM OPENJSON(@messages) WITH (i varchar(128) '$.i', h varchar(32) '$.h', p int '$.p', s varchar(12) '$.s', r varchar(64) '$.r', d nvarchar(max) '$.d' AS JSON) j
           WHERE j.i=m.message_id AND j.h=m.history_id AND j.p=m.position AND j.s=m.body_state AND j.r=JSON_VALUE(m.message_json,'$.revision')
             AND ISNULL(j.d,N'') COLLATE Latin1_General_100_BIN2=ISNULL(m.draft_json,N'') COLLATE Latin1_General_100_BIN2)`;
        await request().input('messages', json, messages).query(
          `DELETE m FROM dbo.mail_messages m WHERE m.account_id=@account AND m.thread_id=@thread AND NOT ${same};
           INSERT dbo.mail_messages(account_id,message_id,thread_id,history_id,at_ms,position,body_state,message_json,draft_json)
             SELECT @account,j.i,@thread,j.h,j.a,j.p,j.s,j.m,j.d FROM OPENJSON(@messages)
               WITH (i varchar(128) '$.i', h varchar(32) '$.h', a bigint '$.a', p int '$.p', s varchar(12) '$.s', m nvarchar(max) '$.m' AS JSON, d nvarchar(max) '$.d' AS JSON) j
             WHERE NOT EXISTS(SELECT 1 FROM dbo.mail_messages x WHERE x.account_id=@account AND x.message_id=j.i)`);
        await req(account, t).input('seq', sql.BigInt, seq).input('thread', id, thread.threadId)
          .query('INSERT dbo.mail_changes(account_id,seq,thread_id,removed) VALUES(@account,@seq,@thread,0)');
      });
    },
    remove: removeOne,
    async prune(account, sweep) {
      const result = await req(account).input('sweep', sql.Int, sweep).query<{ thread_id: string }>(
        'SELECT thread_id FROM dbo.mail_threads WHERE account_id=@account AND seen_sweep<@sweep');
      const removed: string[] = [];
      for (const { thread_id } of result.recordset) if (await removeOne(account, thread_id)) removed.push(thread_id);
      return removed;
    },
    async replaceDrafts(account, drafts: DraftRow[]) {
      await transact(async t => {
        await req(account, t).input('drafts', json, JSON.stringify(drafts)).query(
          `DELETE FROM dbo.mail_drafts WHERE account_id=@account;
           INSERT dbo.mail_drafts(account_id,draft_id,message_id,thread_id)
             SELECT @account,draftId,messageId,threadId FROM OPENJSON(@drafts)
               WITH (draftId varchar(128), messageId varchar(128), threadId varchar(128))`);
      });
    },
    async replaceLabels(account, labels: MailLabel[]) {
      await transact(async t => {
        await req(account, t).input('labels', json, JSON.stringify(labels.map(l => ({ id: l.id, json: JSON.stringify(l) })))).query(
          `DELETE FROM dbo.mail_labels WHERE account_id=@account;
           INSERT dbo.mail_labels(account_id,label_id,label_json)
             SELECT @account,id,doc FROM OPENJSON(@labels) WITH (id varchar(128), doc nvarchar(max) '$.json')`);
      });
    },
    async compact(account, keep) {
      await transact(async t => {
        const state = await req(account, t).query<{ seq: number | string }>('SELECT seq FROM dbo.mail_sync_state WITH (UPDLOCK) WHERE account_id=@account');
        const seq = Number(state.recordset[0]?.seq ?? 0);
        if (seq <= keep) return;
        const floor = seq - keep;
        await req(account, t).input('floor', sql.BigInt, floor).query(
          `DELETE FROM dbo.mail_changes WHERE account_id=@account AND seq<=@floor;
           UPDATE dbo.mail_sync_state SET floor_seq=@floor WHERE account_id=@account`);
      });
    },

    async labels(account) {
      const result = await req(account).query<{ label_json: string }>('SELECT label_json FROM dbo.mail_labels WHERE account_id=@account');
      return result.recordset.map(r => JSON.parse(r.label_json) as MailLabel);
    },
    async threads(account, query: ThreadQuery): Promise<ThreadPage> {
      const request = req(account).input('top', sql.Int, query.limit + 1);
      const where: string[] = ['t.account_id=@account'];
      const label = (name: string, negate: boolean, i: number) => {
        request.input('l' + i, id, name);
        where.push(`${negate ? 'NOT ' : ''}EXISTS(SELECT 1 FROM dbo.mail_thread_labels l WHERE l.account_id=t.account_id AND l.thread_id=t.thread_id AND l.label_id=@l${i})`);
      };
      query.labels.forEach((l, i) => label(l, false, i));
      query.notLabels.forEach((l, i) => label(l, true, 100 + i));
      if (query.anyMessageWithout) {
        request.input('without', json, JSON.stringify(query.anyMessageWithout));
        where.push(`EXISTS(SELECT 1 FROM dbo.mail_messages m WHERE m.account_id=t.account_id AND m.thread_id=t.thread_id AND NOT EXISTS(
          SELECT 1 FROM OPENJSON(m.message_json,'$.labelIds') l WHERE l.value IN (SELECT value FROM OPENJSON(@without))))`);
      }
      if (query.needsReply !== undefined) where.push(`t.needs_reply=${query.needsReply ? 1 : 0}`);
      if (query.waiting !== undefined) where.push(`t.waiting=${query.waiting ? 1 : 0}`);
      if (query.hasAttachment !== undefined) where.push(`JSON_VALUE(t.summary_json,'$.hasAttachments')='${query.hasAttachment ? 'true' : 'false'}'`);
      if (query.beforeMs !== undefined) where.push('t.at_ms<' + Math.trunc(query.beforeMs));
      if (query.afterMs !== undefined) where.push('t.at_ms>=' + Math.trunc(query.afterMs));
      query.terms.forEach((term, i) => {
        request.input('k' + i, sql.Char(1), term.kind).input('p' + i, sql.NVarChar(64), term.exact ? term.token : escapeLike(term.token) + '%');
        where.push(`${term.not ? 'NOT ' : ''}EXISTS(SELECT 1 FROM dbo.mail_search s WHERE s.account_id=t.account_id AND s.thread_id=t.thread_id AND s.kind=@k${i} AND s.token ${term.exact ? '=' : "LIKE"} @p${i}${term.exact ? '' : " ESCAPE '\\'"})`);
      });
      if (query.cursor) {
        request.input('cat', sql.BigInt, query.cursor.at).input('cid', id, query.cursor.id);
        where.push('(t.at_ms<@cat OR (t.at_ms=@cat AND t.thread_id<@cid))');
      }
      const result = await request.query<{ at_ms: number | string; thread_id: string; summary_json: string }>(
        `SELECT TOP (@top) t.at_ms,t.thread_id,t.summary_json FROM dbo.mail_threads t WHERE ${where.join(' AND ')} ORDER BY t.at_ms DESC,t.thread_id DESC`);
      return pageOf(result.recordset.map(r => ({ at: Number(r.at_ms), id: r.thread_id, json: r.summary_json })), query.limit);
    },
    async drafts(account, limit) {
      const result = await req(account).input('top', sql.Int, limit + 1).query<{ at_ms: number | string; draft_id: string; draft_json: string }>(
        `SELECT TOP (@top) m.at_ms,d.draft_id,m.draft_json FROM dbo.mail_drafts d
         JOIN dbo.mail_messages m ON m.account_id=d.account_id AND m.message_id=d.message_id
         WHERE d.account_id=@account AND m.draft_json IS NOT NULL ORDER BY m.at_ms DESC,d.draft_id DESC`);
      return pageOf(result.recordset.map(r => ({ at: Number(r.at_ms), id: r.draft_id, json: JSON.stringify({ ...JSON.parse(r.draft_json), draftId: r.draft_id }) })), limit);
    },
    async unlistedDrafts(account, limit) {
      // Starts from the threads indexed as holding a draft (`DRAFT` for threads stored before the mark), so the bodies of
      // the whole mailbox are never scanned.
      const result = await req(account).input('top', sql.Int, limit).input('mark', id, draftMark).query<{ thread_id: string }>(
        `SELECT DISTINCT TOP (@top) m.thread_id FROM dbo.mail_thread_labels t
         JOIN dbo.mail_messages m ON m.account_id=t.account_id AND m.thread_id=t.thread_id
         WHERE t.account_id=@account AND t.label_id IN ('DRAFT',@mark) AND m.draft_json IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM dbo.mail_drafts d WHERE d.account_id=m.account_id AND d.message_id=m.message_id)
         AND NOT EXISTS(SELECT 1 FROM OPENJSON(m.message_json,'$.labelIds') l WHERE l.value IN ('TRASH','SPAM'))`);
      return result.recordset.map(r => r.thread_id);
    },
    async thread(account, threadId): Promise<MirrorThread | undefined> {
      const found = await req(account).input('thread', id, threadId).query<{ history_id: string; at_ms: number | string; needs_reply: boolean; waiting: boolean; ask_message_id: string | null; asks: boolean; summary_json: string }>(
        'SELECT history_id,at_ms,needs_reply,waiting,ask_message_id,asks,summary_json FROM dbo.mail_threads WHERE account_id=@account AND thread_id=@thread');
      const row = found.recordset[0];
      if (!row) return undefined;
      const messages = await req(account).input('thread', id, threadId).query<{ message_id: string; history_id: string; at_ms: number | string; body_state: 'ready' | 'unavailable'; message_json: string; draft_json: string | null }>(
        'SELECT message_id,history_id,at_ms,body_state,message_json,draft_json FROM dbo.mail_messages WHERE account_id=@account AND thread_id=@thread ORDER BY position');
      const parsed = messages.recordset.map((m): MirrorMessage => {
        const message = JSON.parse(m.message_json) as MirrorMessage['message'];
        return { messageId: m.message_id, historyId: m.history_id, at: Number(m.at_ms), labelIds: message.labelIds, message, state: m.body_state,
          ...(m.draft_json ? { draft: JSON.parse(m.draft_json) as NonNullable<MirrorMessage['draft']> } : {}) };
      });
      return { threadId, historyId: row.history_id, summary: JSON.parse(row.summary_json) as MirrorThread['summary'], at: Number(row.at_ms),
        needsReply: row.needs_reply, waiting: row.waiting, askMessageId: row.ask_message_id, asks: row.asks, messages: parsed, tokens: [] };
    },
    async threadOfMessage(account, messageId) {
      const found = await req(account).input('message', id, messageId).query<{ thread_id: string }>(
        'SELECT thread_id FROM dbo.mail_messages WHERE account_id=@account AND message_id=@message');
      return found.recordset[0]?.thread_id;
    },
    async changes(account, generation, after, limit): Promise<ChangeRead> {
      const state = await read(account);
      if (!state) throw new Error('mirror_not_initialised');
      if (generation !== state.generation || after < state.floorSeq || after > state.seq) {
        return { changed: [], removed: [], seq: state.seq, more: false, reset: true, generation: state.generation };
      }
      const result = await req(account).input('after', sql.BigInt, after).input('top', sql.Int, limit + 1).query<{ seq: number | string; thread_id: string; removed: boolean }>(
        'SELECT TOP (@top) seq,thread_id,removed FROM dbo.mail_changes WHERE account_id=@account AND seq>@after ORDER BY seq');
      const more = result.recordset.length > limit;
      const window = result.recordset.slice(0, limit);
      const last = new Map<string, boolean>();
      for (const r of window) last.set(r.thread_id, r.removed);
      return { changed: [...last].filter(([, r]) => !r).map(([t]) => t), removed: [...last].filter(([, r]) => r).map(([t]) => t),
        seq: window.length ? Number(window.at(-1)!.seq) : state.seq, more, reset: false, generation: state.generation };
    },
    async counts(account): Promise<Counts> {
      const result = await req(account).query<{ threads: number; messages: number; unavailable: number; files: number }>(
        `SELECT (SELECT COUNT(*) FROM dbo.mail_threads WHERE account_id=@account) threads,
                (SELECT COUNT(*) FROM dbo.mail_messages WHERE account_id=@account) messages,
                (SELECT COUNT(*) FROM dbo.mail_messages WHERE account_id=@account AND body_state='unavailable') unavailable,
                (SELECT COUNT(*) FROM dbo.mail_files WHERE account_id=@account) files`);
      const r = result.recordset[0]!;
      return { threads: r.threads, messages: r.messages, bodiesUnavailable: r.unavailable, files: r.files };
    },
    async recoverable(account, limit, cursor) {
      const request = req(account).input('top', sql.Int, limit);
      let more = '';
      if (cursor) {
        request.input('cat', sql.BigInt, cursor.at).input('cid', id, cursor.id);
        more = ' AND (t.at_ms<@cat OR (t.at_ms=@cat AND t.thread_id<@cid))';
      }
      const result = await request.query<{ at_ms: number | string; thread_id: string }>(
        `SELECT TOP (@top) t.at_ms,t.thread_id FROM dbo.mail_threads t WHERE t.account_id=@account${more} AND EXISTS (
           SELECT 1 FROM dbo.mail_messages m WHERE m.account_id=t.account_id AND m.thread_id=t.thread_id AND m.body_state='unavailable'
             AND EXISTS (SELECT 1 FROM OPENJSON(m.message_json,'$.contentGap.parts') WITH (reason varchar(32) '$.reason') p WHERE p.reason='incomplete'))
         ORDER BY t.at_ms DESC,t.thread_id DESC`);
      return result.recordset.map(r => ({ at: Number(r.at_ms), id: r.thread_id }));
    },

    async file(account, messageId, attachmentId): Promise<StoredFile | undefined> {
      const result = await req(account).input('message', id, messageId).input('attachment', id, attachmentId).query<{ data: Buffer }>(
        `UPDATE dbo.mail_files SET accessed_seq=NEXT VALUE FOR dbo.mail_file_access
         WHERE account_id=@account AND message_id=@message AND attachment_id=@attachment;
         SELECT data FROM dbo.mail_files WHERE account_id=@account AND message_id=@message AND attachment_id=@attachment`);
      const row = result.recordset[0];
      return row ? { data: row.data } : undefined;
    },
    async putFile(account, messageId, attachmentId, data, budget) {
      await transact(async t => {
        const request = () => req(account, t).input('message', id, messageId).input('attachment', id, attachmentId);
        await request().input('data', sql.VarBinary(sql.MAX), data).input('size', sql.BigInt, data.length).query(
          `UPDATE dbo.mail_files SET size=@size,data=@data,accessed_seq=NEXT VALUE FOR dbo.mail_file_access WHERE account_id=@account AND message_id=@message AND attachment_id=@attachment;
           IF @@ROWCOUNT=0 INSERT dbo.mail_files(account_id,message_id,attachment_id,size,data) VALUES(@account,@message,@attachment,@size,@data)`);
        await request().input('budget', sql.BigInt, budget).query(
          `;WITH ranked AS (SELECT message_id,attachment_id,SUM(size) OVER (ORDER BY accessed_seq DESC ROWS UNBOUNDED PRECEDING) running
             FROM dbo.mail_files WHERE account_id=@account)
           DELETE f FROM dbo.mail_files f JOIN ranked r ON r.message_id=f.message_id AND r.attachment_id=f.attachment_id
           WHERE f.account_id=@account AND r.running>@budget AND NOT (f.message_id=@message AND f.attachment_id=@attachment)`);
      });
    },
  };
}

function pageOf(rows: { at: number; id: string; json: string }[], limit: number): ThreadPage {
  const items = rows.slice(0, limit);
  const next = rows.length > limit ? { at: items.at(-1)!.at, id: items.at(-1)!.id } : null;
  return { items: items.map(r => JSON.parse(r.json) as ThreadPage['items'][number]), next };
}
