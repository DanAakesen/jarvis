import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import type { AzureUsageStore } from '../operations/azure-usage-history.js';

async function bounded<T>(request: sql.Request, query: string, signal?: AbortSignal) {
  const limit = AbortSignal.timeout(1_500);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  stop.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => { reject(stop.reason); request.cancel(); };
    stop.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([request.query<T>(query), aborted]); }
  finally { stop.removeEventListener('abort', cancel); }
}

export function createAzureUsageStore(pool: sql.ConnectionPool, owner: string): AzureUsageStore {
  const request = (scope: string, part: string) => pool.request()
    .input('owner', sql.UniqueIdentifier, owner)
    .input('scope', sql.VarBinary(32), Buffer.from(scope, 'hex'))
    .input('part', sql.VarChar(64), part);
  return {
    async revocations(signal) {
      const result = await bounded<{ scope_hash: Buffer; part: string; version_ms: string }>(
        pool.request().input('owner', sql.UniqueIdentifier, owner), `
        SELECT scope_hash, part, version_ms FROM dbo.azure_usage_cache
        WHERE owner_object_id=@owner AND payload IS NULL AND part <> 'wait';`, signal);
      return result.recordset.map(row => ({
        scope: row.scope_hash.toString('hex'), part: row.part, at: Number(row.version_ms),
      }));
    },
    async claim(scope, part, signal) {
      const id = randomUUID();
      const lease = () => request(scope, part).input('id', sql.UniqueIdentifier, id);
      const result = await bounded(lease(), `
        DELETE FROM dbo.azure_usage_refresh WHERE owner_object_id=@owner AND expires_at <= SYSUTCDATETIME();
        MERGE dbo.azure_usage_refresh WITH (HOLDLOCK) AS target
        USING (SELECT @owner AS owner_object_id, @scope AS scope_hash, @part AS part) AS source
        ON target.owner_object_id=source.owner_object_id AND target.scope_hash=source.scope_hash AND target.part=source.part
        WHEN NOT MATCHED THEN INSERT (owner_object_id,scope_hash,part,lease_id,expires_at)
          VALUES (@owner,@scope,@part,@id,DATEADD(second,30,SYSUTCDATETIME()))
        OUTPUT inserted.lease_id;`, signal);
      if (!result.recordset.length) return;
      return async () => {
        await bounded(lease(), `
          DELETE FROM dbo.azure_usage_refresh
          WHERE owner_object_id=@owner AND scope_hash=@scope AND part=@part AND lease_id=@id;`);
      };
    },
    async read(scope, part, signal) {
      const result = await bounded<{ version_ms: string; payload: string | null }>(request(scope, part), `
        SELECT c.version_ms, c.payload FROM dbo.azure_usage_cache c
        WHERE c.owner_object_id=@owner AND c.scope_hash=@scope AND c.part=@part
          AND NOT EXISTS (SELECT 1 FROM dbo.azure_usage_cache d
            WHERE d.owner_object_id=@owner AND d.scope_hash=@scope AND d.part='denied'
              AND d.version_ms >= c.version_ms);`, signal);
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
