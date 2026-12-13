import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { parseXStreamCheckpoint, X_STREAM_CHECKPOINT_KEY, type XStreamCheckpoint } from '../proactive/tibo-reset-stream.js';

/** One locked settings row fences stream access, checkpoint writes and status publication. */
export function createXStreamStore(pool: sql.ConnectionPool) {
  const holder = randomUUID();
  const request = () => pool.request()
    .input('key', sql.NVarChar(128), X_STREAM_CHECKPOINT_KEY)
    .input('holder', sql.NVarChar(36), holder);

  return {
    holder,
    async claim(requestHandover: boolean) {
      // A fresh pre-lease heartbeat belongs to a legacy revision. Wait for its preClose gap or heartbeat expiry.
      const result = await request().input('handover', sql.Bit, requestHandover).query<{ holder: string }>(`
        SET XACT_ABORT ON;
        BEGIN TRANSACTION;
        DECLARE @value nvarchar(max), @updated datetime2, @current nvarchar(36);
        SELECT @value = value, @updated = updated_at, @current = JSON_VALUE(value, '$.holder')
          FROM dbo.settings WITH (UPDLOCK, HOLDLOCK) WHERE scope = N'global' AND [key] = @key;
        IF @value IS NULL
        BEGIN
          INSERT dbo.settings (scope, [key], value) VALUES (N'global', @key,
            JSON_MODIFY(N'{"lastConnectedAt":null,"gapStartedAt":null}', '$.holder', @holder));
          SET @current = @holder;
        END
        ELSE IF @current = @holder AND JSON_VALUE(@value, '$.yield') IS NOT NULL
          AND @updated >= DATEADD(second, -40, SYSUTCDATETIME())
          SET @current = NULL;
        ELSE IF @current IN (@holder, N'')
          OR (@current IS NOT NULL AND @updated < DATEADD(second, -40, SYSUTCDATETIME()))
          OR (@current IS NULL AND (JSON_VALUE(@value, '$.gapStartedAt') IS NOT NULL
            OR JSON_VALUE(@value, '$.lastConnectedAt') IS NULL OR @updated < DATEADD(second, -150, SYSUTCDATETIME())))
        BEGIN
          UPDATE dbo.settings SET value = JSON_MODIFY(JSON_MODIFY(@value, '$.holder', @holder), '$.yield', NULL),
            updated_at = SYSUTCDATETIME() WHERE scope = N'global' AND [key] = @key;
          SET @current = @holder;
        END
        ELSE IF @handover = 1 AND @current IS NOT NULL AND JSON_VALUE(@value, '$.yield') IS NULL
          UPDATE dbo.settings SET value = JSON_MODIFY(@value, '$.yield', 1) WHERE scope = N'global' AND [key] = @key;
        COMMIT TRANSACTION;
        SELECT @current AS holder;`);
      return result.recordset[0]?.holder === holder;
    },
    async renew() {
      const result = await request().query(`UPDATE dbo.settings SET updated_at = SYSUTCDATETIME()
        WHERE scope = N'global' AND [key] = @key AND JSON_VALUE(value, '$.holder') = @holder
          AND JSON_VALUE(value, '$.yield') IS NULL AND updated_at >= DATEADD(second, -40, SYSUTCDATETIME());`);
      return result.rowsAffected[0] === 1;
    },
    async release() {
      await request().query(`UPDATE dbo.settings SET value = JSON_MODIFY(value, '$.holder', N'')
        WHERE scope = N'global' AND [key] = @key AND JSON_VALUE(value, '$.holder') = @holder;`);
    },
    async read() {
      const result = await request().query<{ value: string }>(`SELECT value FROM dbo.settings
        WHERE scope = N'global' AND [key] = @key AND JSON_VALUE(value, '$.holder') = @holder;`);
      if (!result.recordset.length) throw new Error('x_stream_lease_lost');
      return parseXStreamCheckpoint(result.recordset[0]!.value);
    },
    async write(checkpoint: XStreamCheckpoint, signal: AbortSignal) {
      signal.throwIfAborted();
      const update = request().input('checkpoint', sql.NVarChar(sql.MAX), JSON.stringify(checkpoint));
      const cancel = () => update.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await update.query(`UPDATE dbo.settings SET value =
          JSON_MODIFY(JSON_MODIFY(@checkpoint, '$.holder', @holder), '$.yield', JSON_VALUE(value, '$.yield'))
          WHERE scope = N'global' AND [key] = @key AND JSON_VALUE(value, '$.holder') = @holder;`);
        if (!result.rowsAffected[0]) throw new Error('x_stream_lease_lost');
      } finally { signal.removeEventListener('abort', cancel); }
    },
  };
}
