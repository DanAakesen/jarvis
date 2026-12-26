import { fencePiCommit } from './pi-worker.js';
import sql from 'mssql';
import { storedWatches } from '../proactive/source-priority.js';
import { defaultTiboResetWatch } from '@jarvis/contracts';
import { databaseReadRequest } from './wake-retry.js';
import { appearanceStoreKeys, flattenSettings, settingsStoreKeys, xWatchlistStoreKey, InternalSettingConflict, XWatchlistConflict, type ProfileChange, type SettingsPatch, type SettingsStore } from '../core/settings.js';

async function readInternalForUpdate(transaction: sql.Transaction, key: string): Promise<string | undefined> {
  const result = await transaction.request().input('key', sql.NVarChar(128), key).query<{ value: string }>(
    `SELECT value FROM dbo.settings WITH (UPDLOCK,HOLDLOCK) WHERE scope=N'global' AND [key]=@key;`,
  );
  return result.recordset[0]?.value;
}

async function mergeInternal(transaction: sql.Transaction, key: string, value: string): Promise<void> {
  await transaction.request()
    .input('scope', sql.NVarChar(64), 'global')
    .input('key', sql.NVarChar(128), key)
    .input('value', sql.NVarChar(sql.MAX), value)
    .query(`MERGE dbo.settings WITH (HOLDLOCK) AS target
      USING (SELECT @scope AS scope, @key AS [key], @value AS value) AS source
      ON target.scope = source.scope AND target.[key] = source.[key]
      WHEN MATCHED THEN UPDATE SET value = source.value, updated_at = SYSUTCDATETIME()
      WHEN NOT MATCHED THEN INSERT (scope, [key], value) VALUES (source.scope, source.[key], source.value);`);
}

export function createSettingsStore(pool: sql.ConnectionPool, workerOwner?: string): SettingsStore {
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
    async readInternal(key) {
      const result = await databaseReadRequest(pool)
        .input('scope', sql.NVarChar(64), 'global')
        .input('key', sql.NVarChar(128), key)
        .query<{ value: string }>('SELECT value FROM dbo.settings WHERE scope = @scope AND [key] = @key;');
      return result.recordset[0]?.value;
    },
    async writeInternal(key, value) {
      await pool.request()
        .input('scope', sql.NVarChar(64), 'global')
        .input('key', sql.NVarChar(128), key)
        .input('value', sql.NVarChar(sql.MAX), value)
        .query(`MERGE dbo.settings WITH (HOLDLOCK) AS target
          USING (SELECT @scope AS scope, @key AS [key], @value AS value) AS source
          ON target.scope = source.scope AND target.[key] = source.[key]
          WHEN MATCHED THEN UPDATE SET value = source.value, updated_at = SYSUTCDATETIME()
          WHEN NOT MATCHED THEN INSERT (scope, [key], value) VALUES (source.scope, source.[key], source.value);`);
    },
    async compareAndWriteInternal(key, expected, value, guards = []) {
      // Both the primary row and a guarded row can be the primary in another
      // transaction. Acquire their key/range locks in the same order every time.
      const rows = [{ key, expected, replaceWith: value }, ...guards]
        .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      if (new Set(rows.map(row => row.key)).size !== rows.length) throw new Error('Duplicate internal setting key');
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        let current: string | undefined;
        let matches = true;
        for (const row of rows) {
          const actual = await readInternalForUpdate(transaction, row.key);
          if (row.key === key) current = actual;
          if (actual !== row.expected) matches = false;
        }
        if (!matches) {
          await transaction.rollback();
          return { ok: false, current };
        }
        for (const row of rows) {
          if (row.replaceWith !== undefined) await mergeInternal(transaction, row.key, row.replaceWith);
        }
        await transaction.commit();
        return { ok: true };
      } catch (error) {
        try { await transaction.rollback(); } catch { /* The transaction may already be closed. */ }
        throw error;
      }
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
    async readProfileHistory() {
      const result = await databaseReadRequest(pool).query<{
        field: 'soul' | 'about_me'; revision: number; content: string; changed_by: string;
        source_message_id: string | null; source_message_ids_json: string; changed_at: Date;
      }>(`WITH ranked AS (
            SELECT field, revision, content, changed_by,
              CONVERT(varchar(30), source_message_id) AS source_message_id, changed_at,
              ROW_NUMBER() OVER (PARTITION BY field ORDER BY revision DESC) AS position
            FROM dbo.profile_history
          )
          SELECT history.field, history.revision, history.content, history.changed_by,
            history.source_message_id, history.changed_at,
            COALESCE((SELECT CONVERT(varchar(30), links.message_id) AS [id]
              FROM dbo.profile_history_sources AS links
              WHERE links.field=history.field AND links.revision=history.revision
              ORDER BY links.message_id FOR JSON PATH), N'[]') AS source_message_ids_json
          FROM ranked AS history WHERE history.position <= 20 ORDER BY history.field, history.revision DESC;`);
      return result.recordset.map(row => ({ field: row.field, revision: row.revision, content: row.content,
        changedBy: row.changed_by, sourceMessageId: row.source_message_id,
        sourceMessageIds: (JSON.parse(row.source_message_ids_json) as { id: string }[]).map(({ id }) => id),
        changedAt: row.changed_at.toISOString() }));
    },
    async write(settings: SettingsPatch, initializeAppearance, expectedXWatches, profileChange: ProfileChange = { changedBy: 'owner' }, internalWrites = []) {
      const updates = flattenSettings(settings);
      const explicit = new Set(updates.map(entry => entry.key));
      const initial = initializeAppearance ? flattenSettings({ appearance: initializeAppearance }).filter(entry => !explicit.has(entry.key)) : [];
      const entries = [...updates, ...initial].sort((a, b) => a.key.localeCompare(b.key));
      if (entries.length === 0 && internalWrites.length === 0) return;

      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        for (const internal of internalWrites) {
          if (internal.expected !== undefined &&
              (await readInternalForUpdate(transaction, internal.key)) !== (internal.expected ?? undefined)) {
            throw new InternalSettingConflict(internal.key);
          }
        }
        if (expectedXWatches) {
          const result = await transaction.request().input('key', sql.NVarChar(128), xWatchlistStoreKey).query<{ value: string }>(
            `SELECT value FROM dbo.settings WITH (UPDLOCK,HOLDLOCK)
             WHERE scope=N'global' AND [key]=@key;`,
          );
          const row = result.recordset[0];
          const current = row ? storedWatches(JSON.parse(row.value)) : [defaultTiboResetWatch];
          if (JSON.stringify(current) !== JSON.stringify(expectedXWatches)) throw new XWatchlistConflict();
        }
        for (const { key, value } of entries) {
          const profileField = key === 'identity.description' ? 'soul' : key === 'profile.about_me' ? 'about_me' : undefined;
          if (profileField) {
            const existing = await transaction.request().input('scope', sql.NVarChar(64), 'global')
              .input('key', sql.NVarChar(128), key)
              .query<{ value: string }>(`SELECT value FROM dbo.settings WITH (UPDLOCK,HOLDLOCK) WHERE scope=@scope AND [key]=@key;`);
            const before = existing.recordset[0] ? JSON.parse(existing.recordset[0].value) as string : '';
            const after = JSON.parse(value) as string;
            if (profileChange.expectedText !== undefined && before !== profileChange.expectedText) {
              throw new Error('The profile changed while reflection was running');
            }
            if (before !== after) {
              const next = await transaction.request().input('field', sql.NVarChar(24), profileField)
                .query<{ revision: number }>(`SELECT ISNULL(MAX(revision),0)+1 AS revision FROM dbo.profile_history WITH (UPDLOCK,HOLDLOCK) WHERE field=@field;`);
              const sourceMessageIds = [...new Set([
                ...(profileChange.sourceMessageIds ?? []),
                ...(profileChange.sourceMessageId ? [profileChange.sourceMessageId] : []),
              ])];
              if (sourceMessageIds.some(id => !/^[1-9][0-9]{0,18}$/u.test(id) || BigInt(id) > 9_223_372_036_854_775_807n)) {
                throw new TypeError('Profile history source message ID is invalid');
              }
              const primarySource = profileChange.sourceMessageId ?? sourceMessageIds[0] ?? null;
              await transaction.request()
                .input('field', sql.NVarChar(24), profileField)
                .input('revision', sql.Int, next.recordset[0]!.revision)
                .input('content', sql.NVarChar(sql.MAX), after)
                .input('changedBy', sql.NVarChar(24), profileChange.changedBy)
                .input('source', sql.BigInt, primarySource ? BigInt(primarySource) : null)
                .query(`INSERT dbo.profile_history (field, revision, content, changed_by, source_message_id)
                        VALUES (@field, @revision, @content, @changedBy, @source);`);
              for (const sourceMessageId of sourceMessageIds) {
                await transaction.request()
                  .input('field', sql.NVarChar(24), profileField)
                  .input('revision', sql.Int, next.recordset[0]!.revision)
                  .input('messageId', sql.BigInt, BigInt(sourceMessageId))
                  .query(`INSERT dbo.profile_history_sources (field, revision, message_id)
                          VALUES (@field, @revision, @messageId);`);
              }
            }
          }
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
        for (const internal of internalWrites) await mergeInternal(transaction, internal.key, internal.value);
        await fencePiCommit(transaction, workerOwner);
        await transaction.commit();
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the sanitized store error. */ }
        if (error instanceof XWatchlistConflict || error instanceof InternalSettingConflict) throw error;
        throw new Error('Settings could not be saved', { cause: error });
      }
    },
  };
}
