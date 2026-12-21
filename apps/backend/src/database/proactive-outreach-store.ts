import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import { writeFindingVoteSql, writeMessageVoteSql } from './proactive-message-vote.js';
import { feedbackGuardSql, itemPolicySql } from './proactive-store.js';
import type { ProactiveSettings } from '../proactive/types.js';
import { OutreachRatingConflictError, type OutreachStore } from '../proactive/events/outreach-store.js';
import type { ChannelOutcome, OutreachRecord } from '../proactive/events/types.js';

interface OutreachRow {
  id: string;
  tier: OutreachRecord['tier'];
  title: string;
  body: string;
  why: string;
  category: OutreachRecord['category'];
  event_ids_json: string;
  batch_id: string;
  item_id: string | null;
  delivery_json: string;
  pushed_at: Date | string | null;
  rating: OutreachRecord['rating'];
  rating_note: string | null;
  rated_at: Date | string | null;
  created_at: Date | string;
  message_id: string | null;
}

const columnNames = ['id', 'tier', 'title', 'body', 'why', 'category', 'event_ids_json', 'batch_id', 'item_id', 'delivery_json',
  'pushed_at', 'rating', 'rating_note', 'rated_at', 'created_at'];
const columns = `${columnNames.join(', ')}, CONVERT(varchar(19), message_id) AS message_id`;
const outputColumns = `${columnNames.map((column) => `inserted.${column}`).join(', ')}, CONVERT(varchar(19), inserted.message_id) AS message_id`;
// Raised inside the rating transaction when the vote changed since the client read it; the transaction is rolled back.
const ratingConflictNumber = 51409;
// True when the vote held in @currentRating and @currentNote is not the one the client read (@guarded, @expectedRating, @expectedNote).
// The CASE keeps a NULL comparison (a rated row against an expected "no vote") from turning the whole test UNKNOWN, which would pass it.
const staleVoteSql = `@guarded = 1 AND CASE WHEN
  (@currentRating = @expectedRating OR (@currentRating IS NULL AND @expectedRating IS NULL))
  AND (@currentNote COLLATE Latin1_General_100_BIN2 = @expectedNote OR (@currentNote IS NULL AND @expectedNote IS NULL))
  THEN 1 ELSE 0 END = 0`;

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function json<T>(text: string, fallback: T): T {
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

function mapRow(row: OutreachRow): OutreachRecord {
  return {
    id: row.id.toLowerCase(), tier: row.tier, title: row.title, body: row.body, why: row.why, category: row.category,
    eventIds: json<string[]>(row.event_ids_json, []), batchId: row.batch_id.toLowerCase(),
    itemId: row.item_id?.toLowerCase() ?? null, delivery: json<ChannelOutcome[]>(row.delivery_json, []),
    pushedAt: row.pushed_at ? iso(row.pushed_at) : null, rating: row.rating, ratingNote: row.rating_note,
    ratedAt: row.rated_at ? iso(row.rated_at) : null, createdAt: iso(row.created_at),
    messageId: row.message_id ?? null,
  };
}

export function createProactiveOutreachStore(
  pool: sql.ConnectionPool,
  ownerObjectId: string,
  readSettings: () => Promise<ProactiveSettings>,
): OutreachStore {
  const owner = ownerObjectId.toLowerCase();
  return {
    async create({ decision, batchId, itemId }, now) {
      const { recordset } = await pool.request()
        .input('id', sql.UniqueIdentifier, randomUUID())
        .input('owner', sql.UniqueIdentifier, owner)
        .input('tier', sql.NVarChar(8), decision.tier)
        .input('title', sql.NVarChar(80), decision.title)
        .input('body', sql.NVarChar(400), decision.body)
        .input('why', sql.NVarChar(400), decision.why)
        .input('category', sql.NVarChar(32), decision.category)
        .input('events', sql.NVarChar(sql.MAX), JSON.stringify(decision.eventIds))
        .input('batch', sql.UniqueIdentifier, batchId)
        .input('item', sql.UniqueIdentifier, itemId)
        .input('createdAt', sql.DateTime2, now)
        .query<OutreachRow>(`INSERT dbo.proactive_outreach
            (id, owner_object_id, tier, title, body, why, category, event_ids_json, batch_id, item_id, created_at)
          OUTPUT ${outputColumns}
          VALUES (@id, @owner, @tier, @title, @body, @why, @category, @events, @batch, @item, @createdAt);`);
      return mapRow(recordset[0]!);
    },

    async recordDelivery(id, delivery, pushedAt) {
      await pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('id', sql.UniqueIdentifier, id)
        .input('delivery', sql.NVarChar(sql.MAX), JSON.stringify(delivery))
        .input('pushedAt', sql.DateTime2, pushedAt)
        .query(`UPDATE dbo.proactive_outreach SET delivery_json = @delivery, pushed_at = @pushedAt
          WHERE owner_object_id = @owner AND id = @id;`);
    },

    async get(id) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('id', sql.UniqueIdentifier, id)
        .query<OutreachRow>(`SELECT ${columns} FROM dbo.proactive_outreach WHERE owner_object_id = @owner AND id = @id;`);
      return recordset[0] ? mapRow(recordset[0]) : undefined;
    },

    async recent(limit, since) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('since', sql.DateTime2, since)
        .input('limit', sql.Int, limit)
        .query<OutreachRow>(`SELECT TOP (@limit) ${columns} FROM dbo.proactive_outreach
          WHERE owner_object_id = @owner AND created_at >= @since ORDER BY created_at DESC;`);
      return recordset.map(mapRow);
    },

    async rate(id, rating, note, expected) {
      // One transaction, outreach row first: it locks the row that orders the vote, then the linked finding and the vote
      // on the linked chat message follow it, so a failure saves nothing and a concurrent vote from the other client waits.
      // Every vote batch here sets READ COMMITTED: a pooled connection keeps the SERIALIZABLE level of an earlier transaction,
      // and the unlocked pre-reads would then hold shared locks that deadlock with a concurrent vote's lock upgrade.
      const settings = await readSettings();
      const request = pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('id', sql.UniqueIdentifier, id)
        .input('rating', sql.NVarChar(8), rating)
        .input('note', sql.NVarChar(400), note)
        .input('guarded', sql.Bit, expected !== undefined)
        .input('expectedRating', sql.NVarChar(8), expected?.rating ?? null)
        .input('expectedNote', sql.NVarChar(400), expected?.note ?? null);
      const policy = itemPolicySql(request, settings);
      try {
        const { recordset } = await request.query<OutreachRow>(`SET XACT_ABORT ON;
          SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
          BEGIN TRANSACTION;
          DECLARE @message bigint, @item uniqueidentifier, @latest uniqueidentifier, @voteAt datetime2(7), @messageRating nvarchar(8) = CASE @rating WHEN N'up' THEN N'useful' ELSE N'wrong' END;
          SELECT @item = item_id FROM dbo.proactive_outreach WHERE owner_object_id = @owner AND id = @id;
          -- The newest linked row is locked first, as rateByItem does, so the two never take the same rows in opposite orders.
          IF @item IS NOT NULL
            SELECT TOP (1) @latest = id FROM dbo.proactive_outreach WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner AND item_id = @item ORDER BY created_at DESC;
          UPDATE dbo.proactive_outreach
          SET
            rated_at = CASE WHEN rating = @rating THEN COALESCE(rated_at, SYSUTCDATETIME()) ELSE SYSUTCDATETIME() END,
            rating = @rating,
            rating_note = @note
          OUTPUT ${outputColumns}
          WHERE owner_object_id = @owner AND id = @id AND (@guarded = 0 OR (
            (rating = @expectedRating OR (rating IS NULL AND @expectedRating IS NULL))
            AND (rating_note COLLATE Latin1_General_100_BIN2 = @expectedNote OR (rating_note IS NULL AND @expectedNote IS NULL))));
          IF @@ROWCOUNT = 0 AND EXISTS (SELECT 1 FROM dbo.proactive_outreach WHERE owner_object_id = @owner AND id = @id)
            THROW ${ratingConflictNumber}, N'outreach_rating_changed', 1;
          SELECT @message = message_id, @voteAt = rated_at FROM dbo.proactive_outreach WHERE owner_object_id = @owner AND id = @id;
          -- Only the newest linked row speaks for the finding: a vote on an older row stays on that row.
          IF @item IS NOT NULL AND @latest = @id ${writeFindingVoteSql(policy)}
          IF @message IS NOT NULL ${writeMessageVoteSql}
          COMMIT TRANSACTION;`);
        return recordset[0] ? mapRow(recordset[0]) : undefined;
      } catch (error) {
        if ((error as { number?: number }).number === ratingConflictNumber) throw new OutreachRatingConflictError();
        throw error;
      }
    },

    async rateByItem(itemId, rating, expected) {
      // The newest linked outreach orders the vote (the one `getByItem` returns). It is locked and, with `expected`, checked
      // before any row is written; every linked row then takes the vote together with the finding.
      const settings = await readSettings();
      const request = pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('item', sql.UniqueIdentifier, itemId)
        .input('rating', sql.NVarChar(8), rating)
        .input('guarded', sql.Bit, expected !== undefined)
        .input('expectedRating', sql.NVarChar(8), expected?.rating ?? null)
        .input('expectedNote', sql.NVarChar(400), expected?.note ?? null);
      const policy = itemPolicySql(request, settings);
      try {
        const { recordset } = await request.query<{ linked: number }>(`SET XACT_ABORT ON;
          SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
          BEGIN TRANSACTION;
          DECLARE @currentRating nvarchar(8), @currentNote nvarchar(400), @latest uniqueidentifier;
          SELECT TOP (1) @latest = id, @currentRating = rating, @currentNote = rating_note
            FROM dbo.proactive_outreach WITH (UPDLOCK, HOLDLOCK)
            WHERE owner_object_id = @owner AND item_id = @item ORDER BY created_at DESC;
          IF @latest IS NOT NULL AND (${staleVoteSql})
            THROW ${ratingConflictNumber}, N'outreach_rating_changed', 1;
          UPDATE dbo.proactive_outreach
          SET
            rated_at = CASE WHEN rating = @rating THEN COALESCE(rated_at, SYSUTCDATETIME()) ELSE SYSUTCDATETIME() END,
            rating_note = CASE WHEN rating = @rating THEN rating_note ELSE NULL END,
            rating = @rating
          WHERE owner_object_id = @owner AND item_id = @item;
          DECLARE @linked int = @@ROWCOUNT, @messageRating nvarchar(8) = CASE @rating WHEN N'up' THEN N'useful' ELSE N'wrong' END;
          IF @linked > 0 ${writeFindingVoteSql(policy)}
          COMMIT TRANSACTION;
          SELECT @linked AS linked;`);
        return (recordset[0]?.linked ?? 0) > 0;
      } catch (error) {
        if ((error as { number?: number }).number === ratingConflictNumber) throw new OutreachRatingConflictError();
        throw error;
      }
    },

    async rateUnlinked(itemId, rating, guard) {
      // The range lock on this finding's outreach rows (empty or not) is held until the commit, so a link cannot be created
      // between the absence check and the finding write. The guard, when given, is part of that same UPDATE.
      const settings = await readSettings();
      const request = pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('item', sql.UniqueIdentifier, itemId)
        .input('messageRating', sql.NVarChar(8), rating === 'up' ? 'useful' : 'wrong');
      const policy = itemPolicySql(request, settings);
      const guardSql = guard ? feedbackGuardSql(request, guard) : '';
      try {
        const { recordset } = await request.query<{ found: number }>(`SET XACT_ABORT ON;
          SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
          BEGIN TRANSACTION;
          DECLARE @latest uniqueidentifier;
          SELECT TOP (1) @latest = id FROM dbo.proactive_outreach WITH (UPDLOCK, HOLDLOCK)
            WHERE owner_object_id = @owner AND item_id = @item ORDER BY created_at DESC;
          IF @latest IS NOT NULL THROW ${ratingConflictNumber}, N'outreach_rating_changed', 1;
          UPDATE dbo.proactive_items SET feedback = @messageRating
            WHERE owner_object_id = @owner AND id = @item ${policy} ${guardSql};
          DECLARE @found int = @@ROWCOUNT;
          COMMIT TRANSACTION;
          SELECT @found AS found;`);
        return (recordset[0]?.found ?? 0) > 0;
      } catch (error) {
        if ((error as { number?: number }).number === ratingConflictNumber) throw new OutreachRatingConflictError();
        throw error;
      }
    },

    async getByItem(itemId) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('item', sql.UniqueIdentifier, itemId)
        .query<OutreachRow>(`SELECT TOP (1) ${columns} FROM dbo.proactive_outreach
          WHERE owner_object_id = @owner AND item_id = @item ORDER BY created_at DESC;`);
      return recordset[0] ? mapRow(recordset[0]) : undefined;
    },

    async pushesSince(since) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('since', sql.DateTime2, since)
        .query<{ count: number }>(`SELECT COUNT(*) AS count FROM dbo.proactive_outreach
          WHERE owner_object_id = @owner AND pushed_at >= @since;`);
      return recordset[0]?.count ?? 0;
    },
  };
}
