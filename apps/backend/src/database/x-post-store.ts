import sql from 'mssql';
import type { WatchNotice } from '../proactive/x-watch-rules.js';
import type { PendingXPost, XPostDeliveryStore } from '../proactive/x-watch-delivery.js';

export function createXPostStore(pool: sql.ConnectionPool): XPostDeliveryStore & {
  recordResearchReads(ids: string[], at: Date): Promise<void>;
  recordQuotedReads(ids: string[], at: Date): Promise<void>;
  knownWatchPostIds(ids: string[], sinceUtcDay: string): Promise<Set<string>>;
  readsOnDay(utcDay: string): Promise<number>;
  receive(postId: string, watchIds: string[], receivedAt: Date, notice: WatchNotice | null): Promise<void>;
} {
  function byPost(post: PendingXPost) {
    return pool.request().input('day', sql.Char(10), post.day).input('post', sql.VarChar(20), post.notice.id);
  }
  return {
    async recordResearchReads(ids, at) {
      // Attribute each unique daily read to the first consumer, including posts also seen by the stream.
      await pool.request().input('day', sql.Char(10), at.toISOString().slice(0, 10))
        .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
        .query(`MERGE dbo.x_watch_reads WITH (HOLDLOCK) AS target
          USING (SELECT DISTINCT CONVERT(date,@day,23) AS utc_day, value AS post_id FROM OPENJSON(@ids)) AS source
          ON target.utc_day=source.utc_day AND target.post_id=source.post_id
          WHEN NOT MATCHED THEN INSERT (utc_day,post_id,watch_ids,matched)
            VALUES (source.utc_day,source.post_id,'["research:recent"]',0);`);
    },
    async recordQuotedReads(ids, at) {
      const unique = [...new Set(ids)];
      if (!unique.length) return;
      // Expanded and undelivered catch-up posts bill as standard post reads; keep matched=0 so a watched author's own post can still match.
      await pool.request().input('day', sql.Char(10), at.toISOString().slice(0, 10))
        .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(unique))
        .query(`MERGE dbo.x_watch_reads WITH (HOLDLOCK) AS target
          USING (SELECT DISTINCT CONVERT(date,@day,23) AS utc_day, value AS post_id FROM OPENJSON(@ids)) AS source
          ON target.utc_day=source.utc_day AND target.post_id=source.post_id
          WHEN NOT MATCHED THEN INSERT (utc_day,post_id,watch_ids,matched)
            VALUES (source.utc_day,source.post_id,'["watch:quoted"]',0);`);
    },
    async knownWatchPostIds(ids, sinceUtcDay) {
      const unique = [...new Set(ids)];
      if (!unique.length) return new Set();
      // Range seek on the clustered PK (utc_day, post_id) so catch-up deduplicates across UTC midnight too.
      const result = await pool.request().input('sinceDay', sql.Char(10), sinceUtcDay)
        .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(unique))
        .query<{ post_id: string }>(`SELECT DISTINCT post_id
          FROM dbo.x_watch_reads
          WHERE utc_day >= CONVERT(date,@sinceDay,23)
            AND post_id IN (SELECT value FROM OPENJSON(@ids))
            AND (matched = 1 OR watch_ids NOT IN (N'["research:recent"]', N'["watch:quoted"]'));`);
      return new Set(result.recordset.map(row => row.post_id));
    },
    async readsOnDay(utcDay) {
      // Unique post IDs read on one UTC day by the stream and by search, as X bills them. A primary-key range seek.
      const result = await pool.request().input('day', sql.Char(10), utcDay)
        .query<{ reads: number }>('SELECT COUNT(*) AS reads FROM dbo.x_watch_reads WHERE utc_day=CONVERT(date,@day,23);');
      return result.recordset[0]?.reads ?? 0;
    },
    async receive(postId, watchIds, receivedAt, notice) {
      const ids = [...new Set(watchIds)];
      if (!ids.length) return;
      const payload = notice && { title: notice.title, author: notice.author, createdAt: notice.createdAt, push: notice.push,
        watchIds: notice.watchIds, reset: notice.reset, priority: notice.priority, watchRevision: notice.watchRevision,
        ...(notice.resetFact ? { confirmedReset: true } : {}),
        ...(notice.semanticReviewCandidate ? { semanticReviewCandidate: true } : {}) };
      await pool.request().input('day', sql.Char(10), receivedAt.toISOString().slice(0, 10))
        .input('post', sql.VarChar(20), postId).input('watches', sql.NVarChar(sql.MAX), JSON.stringify(ids))
        .input('notice', sql.NVarChar(sql.MAX), payload && JSON.stringify(payload))
        .query(`MERGE dbo.x_watch_reads WITH (HOLDLOCK) AS target
          USING (SELECT CONVERT(date,@day,23) AS utc_day, @post AS post_id) AS source
          ON target.utc_day=source.utc_day AND target.post_id=source.post_id
          WHEN MATCHED AND target.matched=0 AND @notice IS NOT NULL THEN
            UPDATE SET matched=1, pending_notice=@notice, retry_at=SYSUTCDATETIME()
          WHEN NOT MATCHED THEN
            INSERT (utc_day,post_id,watch_ids,matched,pending_notice,retry_at)
            VALUES (source.utc_day,@post,@watches,IIF(@notice IS NULL,0,1),@notice,IIF(@notice IS NULL,NULL,SYSUTCDATETIME()));`);
    },
    async next() {
      const result = await pool.request().query<{ day: string; id: string; payload: string; waitMs: number }>(
        `DECLARE @now datetime2(3) = SYSUTCDATETIME();
         SELECT TOP (1) CONVERT(char(10),utc_day,23) AS day, post_id AS id, pending_notice AS payload,
          CASE WHEN retry_at>@now THEN DATEDIFF(millisecond,@now,retry_at) ELSE 0 END AS waitMs
         FROM dbo.x_watch_reads WHERE retry_at IS NOT NULL
         ORDER BY CASE WHEN retry_at<=@now AND JSON_VALUE(pending_notice,'$.reset')='true' THEN 0 ELSE 1 END,
           retry_at,utc_day,post_id;`);
      const row = result.recordset[0];
      if (!row) return null;
      const { title, author, createdAt, push, watchIds, reset, priority, confirmedReset, watchRevision, semanticReviewCandidate } = JSON.parse(row.payload);
      return { day: row.day, waitMs: row.waitMs, notice: { id: row.id, title, author, createdAt, push, watchIds,
        ...(priority ? { priority } : {}), ...(watchRevision ? { watchRevision } : {}),
        ...(confirmedReset ? { resetFact: title } : {}),
        reset: reset ?? /^Codex reset(?: update| ·)/u.test(title),
        ...(semanticReviewCandidate === true ? { semanticReviewCandidate: true } : {}) } };
    },
    async acknowledge(post) {
      await byPost(post).query(`UPDATE dbo.x_watch_reads SET pending_notice=NULL,retry_at=NULL
        WHERE utc_day=CONVERT(date,@day,23) AND post_id=@post AND pending_notice IS NOT NULL;`);
    },
    async defer(post) {
      await byPost(post).query(`UPDATE dbo.x_watch_reads SET retry_at=DATEADD(second,30,SYSUTCDATETIME())
        WHERE utc_day=CONVERT(date,@day,23) AND post_id=@post AND pending_notice IS NOT NULL;`);
    },
  };
}
