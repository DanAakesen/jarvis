import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';

export interface ProfileReflectionCursorStore {
  read(): Promise<string>;
  advance(messageId: string, at: Date): Promise<void>;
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
    async advance(messageId, at) {
      if (!validMessageId(messageId)) throw new RangeError('Reflection cursor message ID is invalid');
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, ownerObjectId)
          .input('messageId', sql.BigInt, BigInt(messageId))
          .input('at', sql.DateTime2, at)
          .query(`IF EXISTS (SELECT 1 FROM dbo.profile_reflection_cursor WITH (UPDLOCK,HOLDLOCK) WHERE owner_object_id=@owner)
            UPDATE dbo.profile_reflection_cursor SET last_message_id=@messageId, updated_at=@at
              WHERE owner_object_id=@owner AND last_message_id < @messageId;
            ELSE INSERT dbo.profile_reflection_cursor (owner_object_id,last_message_id,updated_at)
              VALUES (@owner,@messageId,@at);`);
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
  return {
    async read() { return cursor.toString(); },
    async advance(messageId) {
      if (!validMessageId(messageId)) throw new RangeError('Reflection cursor message ID is invalid');
      const next = BigInt(messageId);
      if (next > cursor) cursor = next;
    },
  };
}
