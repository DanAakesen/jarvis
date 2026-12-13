import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';

export interface GoogleChangePosition {
  /** Baselines record existing items silently. Gmail anchors its history ID before listing the inbox. */
  baseline: boolean;
  token?: string;
  page?: string;
}

export interface GoogleChangeSnapshot {
  title?: string;
  start?: string;
  end?: string;
  location?: string;
  thread?: string;
  /** Calendar: hash of the description, meeting links and the other attendees' responses. A change here is a real update. */
  fingerprint?: string;
  /** Calendar: last observed responseStatus of the owner's work mirror address (`needsAction`, `accepted`, `tentative`, `declined`). */
  mirrorResponse?: string;
  /** Address digest for the last invitation observed, also retained while saving a manual opt-out. */
  mirrorEmailHash?: string;
  /** A guest was seen after Jarvis cleared its invitation. This is observation, never proof of who added it. */
  mirrorSeenAfterClear?: boolean;
}

export interface GoogleChangeStore {
  read(stream: string): Promise<{ revision: number; position: GoogleChangePosition }>;
  items(stream: string, ids: string[]): Promise<Map<string, GoogleChangeSnapshot>>;
  commit(stream: string, revision: number, position: GoogleChangePosition,
    items: Map<string, GoogleChangeSnapshot | null>, reset?: boolean): Promise<boolean>;
}

export function createGoogleChangeStore(pool: sql.ConnectionPool, owner: string): GoogleChangeStore {
  const bind = (request: sql.Request, stream: string) => request.input('owner', sql.UniqueIdentifier, owner)
    .input('stream', sql.Char(64), stream);
  return {
    async read(stream) {
      const { recordset } = await bind(databaseReadRequest(pool), stream).query<{revision: number; position: string}>(
        'SELECT revision,position FROM dbo.google_change_cursors WHERE owner_object_id=@owner AND stream_key=@stream');
      return recordset[0] ? { revision: recordset[0].revision, position: JSON.parse(recordset[0].position) as GoogleChangePosition }
        : { revision: 0, position: { baseline: true } };
    },
    async items(stream, ids) {
      if (!ids.length) return new Map();
      const { recordset } = await bind(databaseReadRequest(pool), stream).input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
        .query<{ id: string; snapshot: string }>(`SELECT ids.value AS id,s.snapshot FROM OPENJSON(@ids) ids
          JOIN dbo.google_change_items s ON s.owner_object_id=@owner AND s.stream_key=@stream
          AND s.item_key=HASHBYTES('SHA2_256',ids.value)`);
      return new Map(recordset.map(({ id, snapshot }) => [id, JSON.parse(snapshot) as GoogleChangeSnapshot]));
    },
    async commit(stream, revision, position, items, reset = false) {
      const changes = Array.from(items, ([id, snapshot]) => ({ id, snapshot }));
      const { recordset } = await bind(pool.request(), stream)
        .input('expected', sql.Int, revision).input('position', sql.NVarChar(sql.MAX), JSON.stringify(position))
        .input('reset', sql.Bit, reset).input('changes', sql.NVarChar(sql.MAX), JSON.stringify(changes))
        .query<{ saved: boolean }>(`SET XACT_ABORT ON;
          BEGIN TRANSACTION;
          DECLARE @actual int=0;
          SELECT @actual=revision FROM dbo.google_change_cursors WITH (UPDLOCK,HOLDLOCK)
            WHERE owner_object_id=@owner AND stream_key=@stream;
          IF @actual<>@expected BEGIN COMMIT; SELECT CAST(0 as bit) AS saved; RETURN; END;
          IF @actual=0 INSERT dbo.google_change_cursors(owner_object_id,stream_key,revision,position)
            VALUES(@owner,@stream,1,@position);
          ELSE UPDATE dbo.google_change_cursors SET revision=revision+1,position=@position
            WHERE owner_object_id=@owner AND stream_key=@stream;
          IF @reset=1 DELETE dbo.google_change_items WHERE owner_object_id=@owner AND stream_key=@stream;
          DECLARE @delta TABLE (item_key binary(32) PRIMARY KEY,snapshot nvarchar(max));
          INSERT @delta SELECT HASHBYTES('SHA2_256',id),snapshot FROM OPENJSON(@changes)
            WITH (id nvarchar(1024), snapshot nvarchar(max) AS JSON);
          DELETE item FROM dbo.google_change_items item JOIN @delta d ON d.item_key=item.item_key
            WHERE item.owner_object_id=@owner AND item.stream_key=@stream;
          INSERT dbo.google_change_items(owner_object_id,stream_key,item_key,snapshot)
            SELECT @owner,@stream,item_key,snapshot FROM @delta WHERE snapshot IS NOT NULL;
          COMMIT; SELECT CAST(1 as bit) AS saved;`);
      return recordset[0]!.saved;
    },
  };
}
