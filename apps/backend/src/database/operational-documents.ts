import sql from 'mssql';
import { fencedPiStatement } from './pi-worker.js';
import { blobSha, isClosedInboxPath, noteId, noteScope, pathItemId } from '../inbox/note.js';
import type { InboxVault } from '../inbox/store.js';
import { VaultWriteConflictError, type VaultFile } from '../vault/github-client.js';
import { operationalDocumentKind } from './operational-paths.js';
import { operationalDocumentManifestHash } from './operational-documents-cutover.js';
import { databaseReadRequest } from './wake-retry.js';

type Kind = 'inbox' | 'pi';
type Scope = 'work' | 'personal';
type Document = VaultFile & { scope?: Scope };

const ready = `IF NOT EXISTS (SELECT 1 FROM dbo.pi_document_cutovers WHERE owner_id=@owner)
  THROW 51291, 'Operational storage has not been activated.', 1;`;
const projection = 'path, sha, content, scope';

async function query<T>(request: sql.Request, statement: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const cancel = () => request.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await request.query<T>(statement);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function metadata(path: string, content: string, expected?: Kind) {
  const kind = operationalDocumentKind(path);
  if (!kind || (expected && kind !== expected) || path.length > 400) throw new Error('Invalid operational record path');
  return {
    path, kind, content, sha: blobSha(content), closed: kind === 'inbox' && isClosedInboxPath(path),
    itemId: kind === 'inbox' ? noteId(content) ?? pathItemId(path) : null,
    scope: kind === 'inbox' ? noteScope(content) ?? null : null,
  };
}

function file(row: VaultFile & { scope: Scope | null }): Document {
  return { path: row.path, sha: row.sha, content: row.content, ...(row.scope ? { scope: row.scope } : {}) };
}

/**
 * Appended to another read, these statements return what `operationalDocumentsFromRows` needs for the PI records at
 * `@document` and `@otherDocument`. `@documentOwner` is the owner as this store writes it.
 */
export const operationalDocumentsSelect = `SELECT owner_id FROM dbo.pi_document_cutovers WHERE owner_id=@documentOwner;
  SELECT ${projection} FROM dbo.pi_operational_documents
    WHERE owner_id=@documentOwner AND path IN (@document,@otherDocument);`;

/** Reads the fetched records as the store would: nothing is readable while operational storage is not activated. */
export function operationalDocumentsFromRows([cutover, documents]: readonly unknown[][]): Pick<InboxVault, 'read'> {
  return {
    async read(path) {
      if (!cutover!.length) throw new Error('Operational storage has not been activated.');
      const row = (documents as (VaultFile & { scope: Scope | null })[]).find(document => document.path === path);
      return row ? file(row) : null;
    },
  };
}

export function createSqlOperationalDocuments(pool: sql.ConnectionPool, owner: string) {
  if (!owner || owner.length > 128) throw new Error('Operational storage requires a valid owner.');
  const request = (read: boolean) => (read ? databaseReadRequest(pool) : pool.request()).input('owner', sql.NVarChar(128), owner);

  function documents(kind: Kind): InboxVault & {
    listPaths(prefix: string, signal: AbortSignal): Promise<Array<{ path: string; sha: string }>>;
  } {
    function check(path: string) {
      if (operationalDocumentKind(path) !== kind || path.length > 400) throw new Error('Invalid operational record path');
    }
    async function save(from: string, to: string, content: string, expectedSha: string | undefined, signal: AbortSignal) {
      check(from);
      const data = metadata(to, content, kind);
      const write = request(false).input('path', sql.NVarChar(400), from).input('target', sql.NVarChar(400), to)
        .input('kind', sql.VarChar(5), kind).input('content', sql.NVarChar(sql.MAX), content)
        .input('sha', sql.Char(40), data.sha).input('expected', sql.Char(40), expectedSha ?? null)
        .input('id', sql.VarChar(32), data.itemId).input('scope', sql.VarChar(8), data.scope)
        .input('closed', sql.Bit, data.closed);
      try {
        await query(write, fencedPiStatement(write, ready + `
          IF @expected IS NULL
            INSERT dbo.pi_operational_documents(owner_id,kind,path,content,sha,item_id,scope,is_closed)
              VALUES(@owner,@kind,@target,@content,@sha,@id,@scope,@closed);
          ELSE BEGIN
            UPDATE dbo.pi_operational_documents SET path=@target,content=@content,sha=@sha,
              is_closed=@closed,updated_at=SYSUTCDATETIME()
              WHERE owner_id=@owner AND path=@path AND kind=@kind AND sha=@expected
                AND (item_id=@id OR (item_id IS NULL AND @id IS NULL));
            IF @@ROWCOUNT <> 1 THROW 51292, 'Operational record version conflict.', 1;
          END;`, owner), signal);
      } catch (error) {
        if (error instanceof sql.RequestError && error.number !== undefined && [2601, 2627, 51292].includes(error.number)) {
          throw new VaultWriteConflictError();
        }
        throw error;
      }
      return data.sha;
    }
    async function listPaths(prefix: string, signal: AbortSignal) {
      if (prefix && !/^PI\/(?:Notes|Log|Watches(?:\/Closed)?)\/$/u.test(prefix)) throw new Error('Invalid operational directory');
      const result = await query<{ path: string; sha: string }>(request(true).input('kind', sql.VarChar(5), kind)
        .input('prefix', sql.NVarChar(32), prefix),
        ready + `SELECT path,sha FROM dbo.pi_operational_documents WHERE owner_id=@owner AND kind=@kind
          AND path LIKE @prefix+'%' ORDER BY path;`, signal);
      return result.recordset;
    }
    return {
      tree: signal => listPaths('', signal),
      listPaths,
      async read(path, signal) {
        check(path);
        const result = await query<VaultFile & { scope: Scope | null }>(request(true).input('path', sql.NVarChar(400), path),
          ready + `SELECT ${projection} FROM dbo.pi_operational_documents WHERE owner_id=@owner AND path=@path;`, signal);
        return result.recordset[0] ? file(result.recordset[0]) : null;
      },
      write: (path, content, _message, sha, signal) => save(path, path, content, sha, signal),
      move: (from, to, content, sha, _message, signal) => save(from, to, content, sha, signal),
    };
  }

  return {
    inbox: documents('inbox'),
    pi: documents('pi'),
    async listInbox(options: { scope?: Scope; includeClosed?: boolean; query?: string; limit?: number }, signal: AbortSignal) {
      const search = options.query?.trim();
      const result = await query<VaultFile & { scope: Scope | null }>(request(true)
        .input('scope', sql.VarChar(8), options.scope ?? null).input('closed', sql.Bit, options.includeClosed ?? false)
        .input('query', sql.NVarChar(sql.MAX), search || null)
        .input('take', sql.Int, Math.max(1, Math.min(200, options.limit ?? 100)) + 1),
      ready + `SELECT TOP (@take) ${projection} FROM dbo.pi_operational_documents
        WHERE owner_id=@owner AND kind='inbox' AND (@closed=1 OR is_closed=0)
          AND (@scope IS NULL OR scope=@scope)
          AND (@query IS NULL OR CHARINDEX(@query,content)>0 OR CHARINDEX(@query,path COLLATE DATABASE_DEFAULT)>0)
        ORDER BY is_closed,path;`, signal);
      return result.recordset.map(file);
    },
    async findInboxItems(ids: readonly string[], signal: AbortSignal) {
      if (ids.length === 0) return [];
      const result = await query<VaultFile & { scope: Scope | null }>(request(true)
        .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids)), ready +
        `SELECT ${projection} FROM dbo.pi_operational_documents WHERE owner_id=@owner AND kind='inbox'
         AND item_id IN (SELECT value FROM OPENJSON(@ids)) ORDER BY path;`, signal);
      return result.recordset.map(file);
    },
    cutover: {
      async status(signal: AbortSignal) {
        const result = await query<{ manifestHash: string; fileCount: number }>(request(true),
          'SELECT manifest_hash AS manifestHash,file_count AS fileCount FROM dbo.pi_document_cutovers WHERE owner_id=@owner;', signal);
        return { active: Boolean(result.recordset[0]), manifestHash: result.recordset[0]?.manifestHash ?? null,
          fileCount: result.recordset[0]?.fileCount ?? 0 };
      },
      async manifest(signal: AbortSignal) {
        const result = await query<{ path: string; sha: string }>(request(true),
          `SELECT imported_path AS path, imported_sha AS sha FROM dbo.pi_operational_documents
           WHERE owner_id=@owner AND imported_path IS NOT NULL ORDER BY imported_path;`, signal);
        return result.recordset;
      },
      async activate(files: readonly VaultFile[], manifestHash: string, signal: AbortSignal): Promise<void> {
        const docs = files.map(item => {
          const value = metadata(item.path, item.content);
          if (value.sha !== item.sha) throw new Error('Operational source content differs from its manifest.');
          return value;
        });
        if (new Set(docs.map(doc => doc.path)).size !== docs.length) throw new Error('Duplicate operational path.');
        const ids = docs.flatMap(doc => doc.itemId ? [doc.itemId] : []);
        if (new Set(ids).size !== ids.length) throw new Error('Duplicate operational Inbox identity; import stopped.');
        if (operationalDocumentManifestHash(docs) !== manifestHash) throw new Error('Operational manifest checksum mismatch.');
        const write = request(false).input('docs', sql.NVarChar(sql.MAX), JSON.stringify(docs))
          .input('manifest', sql.Char(64), manifestHash).input('count', sql.Int, docs.length);
        await query(write, fencedPiStatement(write, `
          SET XACT_ABORT ON;
          BEGIN TRANSACTION;
          DECLARE @previous char(64);
          SELECT @previous=manifest_hash FROM dbo.pi_document_cutovers WITH (UPDLOCK,HOLDLOCK) WHERE owner_id=@owner;
          IF @previous IS NOT NULL AND @previous<>@manifest
            THROW 51293,'Operational cutover already activated against another manifest.',1;
          IF @previous IS NULL BEGIN
            INSERT dbo.pi_document_cutovers(owner_id,manifest_hash,file_count) VALUES(@owner,@manifest,@count);
            INSERT dbo.pi_operational_documents(owner_id,kind,path,content,sha,item_id,scope,is_closed,imported_path,imported_sha)
            SELECT @owner,kind,path,content,sha,itemId,scope,closed,path,sha FROM OPENJSON(@docs) WITH
              (kind varchar(5),path nvarchar(400),content nvarchar(max),sha char(40),itemId varchar(32),scope varchar(8),closed bit);
            IF @@ROWCOUNT<>@count THROW 51294,'Incomplete operational import.',1;
            IF EXISTS (
              SELECT 1 FROM OPENJSON(@docs) WITH (path nvarchar(400),content nvarchar(max)) s
              LEFT JOIN dbo.pi_operational_documents d ON d.owner_id=@owner AND d.path=s.path COLLATE Latin1_General_100_BIN2
              WHERE d.document_id IS NULL OR DATALENGTH(d.content)<>DATALENGTH(s.content)
                OR CONVERT(varbinary(max),d.content)<>CONVERT(varbinary(max),s.content)
            ) THROW 51294,'Operational import content verification failed.',1;
            UPDATE i SET path=d.path,sha=d.sha,last_nudged_at=COALESCE(i.last_nudged_at,SYSUTCDATETIME())
              FROM dbo.inbox_items i JOIN dbo.pi_operational_documents d ON d.item_id=i.item_id
              WHERE d.owner_id=@owner AND d.kind='inbox' AND d.is_closed=0;
            INSERT dbo.inbox_items(item_id,path,sha,last_nudged_at)
            SELECT d.item_id,d.path,d.sha,SYSUTCDATETIME() FROM dbo.pi_operational_documents d
              WHERE d.owner_id=@owner AND d.kind='inbox' AND d.is_closed=0
                AND NOT EXISTS (SELECT 1 FROM dbo.inbox_items i WITH (UPDLOCK,HOLDLOCK) WHERE i.item_id=d.item_id);
          END;
          COMMIT;`, owner), signal);
      },
    },
  };
}
