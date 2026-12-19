import sql from 'mssql';
import type { AzureUsageStore } from '../operations/azure-usage-history.js';

async function bounded<T>(request: sql.Request, query: string) {
  const timer = setTimeout(() => request.cancel(), 1_500);
  timer.unref();
  try { return await request.query<T>(query); }
  finally { clearTimeout(timer); }
}

export function createAzureUsageStore(pool: sql.ConnectionPool, owner: string): AzureUsageStore {
  const request = (scope: string, part: string) => pool.request()
    .input('owner', sql.UniqueIdentifier, owner)
    .input('scope', sql.VarBinary(32), Buffer.from(scope, 'hex'))
    .input('part', sql.VarChar(64), part);
  return {
    async read(scope, part) {
      const result = await bounded<{ version_ms: string; payload: string | null }>(request(scope, part), `
        SELECT c.version_ms, c.payload FROM dbo.azure_usage_cache c
        WHERE c.owner_object_id=@owner AND c.scope_hash=@scope AND c.part=@part
          AND NOT EXISTS (SELECT 1 FROM dbo.azure_usage_cache d
            WHERE d.owner_object_id=@owner AND d.scope_hash=@scope AND d.part='denied'
              AND d.version_ms >= c.version_ms);`);
      const row = result.recordset[0];
      return row && { version: Number(row.version_ms), payload: row.payload };
    },
    async write(scope, part, version, payload) {
      // One slot per view, ordered by request start. A denial fences every earlier in-flight read of the scope.
      await bounded(request(scope, part).input('version', sql.BigInt, version)
        .input('payload', sql.NVarChar(sql.MAX), payload), `
        MERGE dbo.azure_usage_cache WITH (HOLDLOCK) AS target
        USING (SELECT @owner AS owner_object_id, @scope AS scope_hash, @part AS part) AS source
        ON target.owner_object_id=source.owner_object_id AND target.scope_hash=source.scope_hash AND target.part=source.part
        WHEN MATCHED AND @version > target.version_ms THEN UPDATE SET version_ms=@version, payload=@payload
        WHEN NOT MATCHED THEN INSERT (owner_object_id,scope_hash,part,version_ms,payload)
          VALUES (@owner,@scope,@part,@version,@payload);

        WITH obsolete AS (
          SELECT *, ROW_NUMBER() OVER (ORDER BY version_ms DESC, scope_hash, part) AS position
          FROM dbo.azure_usage_cache WHERE owner_object_id=@owner
        )
        DELETE FROM obsolete WHERE position > 128;`);
    },
  };
}
