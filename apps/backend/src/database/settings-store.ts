import sql from 'mssql';
import { defaultTiboResetWatch, normalizeXWatches } from '@jarvis/contracts';
import { databaseReadRequest } from './wake-retry.js';
import { appearanceStoreKeys, flattenSettings, settingsStoreKeys, XWatchlistConflict, type SettingsPatch, type SettingsStore } from '../core/settings.js';

export function createSettingsStore(pool: sql.ConnectionPool): SettingsStore {
  return {
    async read(area) {
      const keys = area === 'appearance' ? appearanceStoreKeys : settingsStoreKeys;
      const keyParameters = keys.map((_key, index) => `@key${index}`);
      const request = databaseReadRequest(pool).input('scope', sql.NVarChar(64), 'global');
      keys.forEach((key, index) => { request.input(`key${index}`, sql.NVarChar(128), key); });
      const result = await request.query<{ key: string; value: string }>(
        `SELECT [key], value FROM dbo.settings WHERE scope = @scope AND [key] IN (${keyParameters.join(', ')});`,
      );
      return Object.fromEntries(result.recordset.map(({ key, value }) => [key, value]));
    },
    async recordXPostRead(postId, watchIds, receivedAt) {
      const ids = [...new Set(watchIds)];
      if (!ids.length) return;
      await pool.request()
        .input('day', sql.Char(10), receivedAt.toISOString().slice(0, 10))
        .input('post', sql.VarChar(20), postId)
        .input('watches', sql.NVarChar(sql.MAX), JSON.stringify(ids))
        .query(`INSERT INTO dbo.x_watch_reads (utc_day, post_id, watch_ids)
          SELECT CONVERT(date,@day,23), @post, @watches
          WHERE NOT EXISTS (SELECT 1 FROM dbo.x_watch_reads WITH (UPDLOCK,HOLDLOCK)
            WHERE utc_day=CONVERT(date,@day,23) AND post_id=@post);`);
    },
    async readXUsage(month) {
      const result = await databaseReadRequest(pool).input('start', sql.Char(10), month + '-01')
        .query<{ id: string; postReads: number; estimatedUsd: number }>(`
          WITH matches AS (
            SELECT reads.utc_day, reads.post_id, ids.value AS id,
              COUNT(*) OVER (PARTITION BY reads.utc_day, reads.post_id) AS sharing
            FROM dbo.x_watch_reads AS reads CROSS APPLY OPENJSON(reads.watch_ids) AS ids
            WHERE reads.utc_day >= CONVERT(date,@start,23)
              AND reads.utc_day < DATEADD(month,1,CONVERT(date,@start,23))
          )
          SELECT id, COUNT(*) AS postReads, CONVERT(float,SUM(0.00500000 / sharing)) AS estimatedUsd
          FROM matches GROUP BY id ORDER BY id;`);
      return result.recordset;
    },
    async write(settings: SettingsPatch, initializeAppearance, expectedXWatches) {
      const updates = flattenSettings(settings);
      const explicit = new Set(updates.map(entry => entry.key));
      const initial = initializeAppearance ? flattenSettings({ appearance: initializeAppearance }).filter(entry => !explicit.has(entry.key)) : [];
      const entries = [...updates, ...initial].sort((a, b) => a.key.localeCompare(b.key));
      if (entries.length === 0) return;

      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        if (expectedXWatches) {
          const result = await transaction.request().query<{ value: string }>(
            `SELECT value FROM dbo.settings WITH (UPDLOCK,HOLDLOCK)
             WHERE scope=N'global' AND [key]=N'xWatchlist.watches';`,
          );
          const row = result.recordset[0];
          const current = row ? normalizeXWatches(JSON.parse(row.value)) : [defaultTiboResetWatch];
          if (JSON.stringify(current) !== JSON.stringify(expectedXWatches)) throw new XWatchlistConflict();
        }
        for (const { key, value } of entries) {
          await transaction.request()
            .input('scope', sql.NVarChar(64), 'global')
            .input('key', sql.NVarChar(128), key)
            .input('value', sql.NVarChar(sql.MAX), value)
            .input('overwrite', sql.Bit, explicit.has(key))
            .query(`MERGE dbo.settings WITH (HOLDLOCK) AS target
              USING (SELECT @scope AS scope, @key AS [key], @value AS value) AS source
              ON target.scope = source.scope AND target.[key] = source.[key]
              WHEN MATCHED AND @overwrite = 1 THEN UPDATE SET value = source.value, updated_at = SYSUTCDATETIME()
              WHEN NOT MATCHED THEN INSERT (scope, [key], value) VALUES (source.scope, source.[key], source.value);`);
        }
        await transaction.commit();
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the sanitized store error. */ }
        if (error instanceof XWatchlistConflict) throw error;
        throw new Error('Settings could not be saved', { cause: error });
      }
    },
  };
}
