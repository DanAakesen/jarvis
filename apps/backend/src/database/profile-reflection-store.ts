import { currentPiWorker } from '../proactive/worker-context.js';
import { fencePiCommit } from './pi-worker.js';
import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';

export interface ProfileReflectionSummary {
  readonly messages: number;
  readonly profileChanged: boolean;
  readonly memoriesSaved: number;
}

export type ProfileReflectionStatus = ProfileReflectionSummary & { readonly at: Date };

export interface ProfileReflectionCursorStore {
  read(): Promise<string>;
  lastReview(): Promise<ProfileReflectionStatus | null>;
  advance(messageId: string, at: Date, summary?: ProfileReflectionSummary): Promise<void>;
}

function validMessageId(value: string): boolean {
  return /^(?:0|[1-9][0-9]{0,18})$/u.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n;
}

export function createProfileReflectionCursorStore(
  pool: sql.ConnectionPool, ownerObjectId: string,
): ProfileReflectionCursorStore {
  return {
    async read() {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .query<{ message_id: string }>(`SELECT CONVERT(varchar(20), last_message_id) AS message_id
          FROM dbo.profile_reflection_cursor WHERE owner_object_id=@owner;`);
      return recordset[0]?.message_id ?? '0';
    },
    async lastReview() {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .query<{ at: Date; messages: number; profileChanged: boolean; memoriesSaved: number }>(
          `SELECT reviewed_at AS at, reviewed_messages AS messages, profile_changed AS profileChanged,
             memories_saved AS memoriesSaved FROM dbo.profile_reflection_cursor
             WHERE owner_object_id=@owner AND reviewed_at IS NOT NULL;`,
        );
      return recordset[0] ?? null;
    },
    async advance(messageId, at, summary) {
      if (!validMessageId(messageId)) throw new RangeError('Reflection cursor message ID is invalid');
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, ownerObjectId)
          .input('messageId', sql.BigInt, BigInt(messageId))
          .input('at', sql.DateTime2, at)
          .input('reviewedAt', sql.DateTime2, summary ? at : null)
          .input('messages', sql.Int, summary?.messages ?? 0)
          .input('changed', sql.Bit, summary?.profileChanged ?? false)
          .input('memories', sql.Int, summary?.memoriesSaved ?? 0)
          .query(`IF EXISTS (SELECT 1 FROM dbo.profile_reflection_cursor WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner)
            UPDATE dbo.profile_reflection_cursor SET last_message_id=@messageId, updated_at=@at,
              reviewed_at=COALESCE(@reviewedAt, reviewed_at),
              reviewed_messages=CASE WHEN @reviewedAt IS NULL THEN reviewed_messages ELSE @messages END,
              profile_changed=CASE WHEN @reviewedAt IS NULL THEN profile_changed ELSE @changed END,
              memories_saved=CASE WHEN @reviewedAt IS NULL THEN memories_saved ELSE @memories END
              WHERE owner_object_id=@owner AND last_message_id < @messageId;
            ELSE INSERT dbo.profile_reflection_cursor
              (owner_object_id,last_message_id,updated_at,reviewed_at,reviewed_messages,profile_changed,memories_saved)
              VALUES (@owner,@messageId,@at,@reviewedAt,@messages,@changed,@memories);`);
        await fencePiCommit(transaction, ownerObjectId);
        await transaction.commit();
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the cursor failure. */ }
        throw error;
      }
    },
  };
}

export function createMemoryProfileReflectionCursorStore(initial = '0'): ProfileReflectionCursorStore {
  if (!validMessageId(initial)) throw new RangeError('Reflection cursor message ID is invalid');
  let cursor = BigInt(initial);
  let review: ProfileReflectionStatus | null = null;
  return {
    async read() { return cursor.toString(); },
    async lastReview() { return review; },
    async advance(messageId, at, summary) {
      if (!validMessageId(messageId)) throw new RangeError('Reflection cursor message ID is invalid');
      currentPiWorker();
      const next = BigInt(messageId);
      if (next > cursor) {
        cursor = next;
        if (summary) review = { ...summary, at };
      }
    },
  };
}
