import sql from 'mssql';
import { isWorkspaceItem, type WorkspaceItem, type WorkspaceItemKind, type WorkspaceItemPatch, type WorkspaceItemsSearch } from '@jarvis/contracts';
import { databaseReadRequest } from './wake-retry.js';

const itemIdPattern = /^(research|html_app|image|knowledge_graph):([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/u;
const ownerIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const searchStopWords = new Set(['a', 'again', 'an', 'and', 'find', 'for', 'get', 'jarvis', 'open', 'pull', 'report', 'research', 'the', 'up']);

export interface WorkspaceGraphPayload {
  readonly query: string;
  readonly highlight: readonly string[];
}

export interface WorkspaceItemRecord {
  readonly id: string;
  readonly kind: Exclude<WorkspaceItemKind, 'research'>;
  readonly sourceId: string;
  readonly title: string;
  readonly promptSummary: string;
  readonly createdAt: string;
  readonly pinned?: boolean;
  readonly payload?: WorkspaceGraphPayload;
}

interface WorkspaceItemRow {
  item_id: string;
  kind: WorkspaceItemKind;
  source_id: string;
  title: string;
  prompt_summary: string;
  created_at: Date | string;
  pinned: boolean;
  payload_json: string | null;
}

export class WorkspaceItemNotFound extends Error {
  constructor() {
    super('Workspace item was not found');
    this.name = 'WorkspaceItemNotFound';
  }
}

function mapItem(row: WorkspaceItemRow): WorkspaceItem {
  const item: WorkspaceItem = {
    // SQL Server returns uniqueidentifier text in upper case; saved item ids are lower case (L124).
    id: row.item_id.toLowerCase() as WorkspaceItem['id'],
    kind: row.kind,
    title: row.title,
    promptSummary: row.prompt_summary,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
    pinned: row.pinned,
  };
  if (!isWorkspaceItem(item)) throw new Error('Stored Workspace item is invalid');
  return item;
}

function itemParts(id: string): { kind: WorkspaceItemKind; sourceId: string } {
  const match = itemIdPattern.exec(id.toLowerCase());
  if (!match) throw new WorkspaceItemNotFound();
  return { kind: match[1] as WorkspaceItemKind, sourceId: match[2]! };
}

function escapedLike(value: string): string {
  return value.replace(/[\\%_[\]]/gu, (character) => `\\${character}`);
}

function oneLine(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? ' ' : character;
  }).join('').replace(/\s+/gu, ' ').trim();
}

async function query<T>(request: sql.Request, statement: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const cancel = () => { request.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await request.query<T>(statement);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export class WorkspaceItemsStore {
  constructor(private readonly pool: sql.ConnectionPool) {}

  async record(ownerObjectId: string, input: WorkspaceItemRecord, signal: AbortSignal): Promise<WorkspaceItem> {
    const record: WorkspaceItemRecord = { ...input, id: input.id.toLowerCase(), sourceId: input.sourceId.toLowerCase() };
    const parts = itemParts(record.id);
    const title = typeof record.title === 'string' ? oneLine(record.title) : '';
    const promptSummary = typeof record.promptSummary === 'string' ? oneLine(record.promptSummary) : '';
    // Existing reports can still be managed. Only current tools may create items.
    if (!ownerIdPattern.test(ownerObjectId) || parts.kind === 'research' || parts.kind !== record.kind ||
        parts.sourceId !== record.sourceId || !ownerIdPattern.test(record.sourceId) ||
        !title || title.length > 200 || !promptSummary || promptSummary.length > 500 ||
        !Number.isFinite(Date.parse(record.createdAt)) || new Date(record.createdAt).toISOString() !== record.createdAt ||
        (record.kind === 'knowledge_graph') !== (record.payload !== undefined) ||
        (record.payload && (typeof record.payload.query !== 'string' ||
          !Array.isArray(record.payload.highlight) || record.payload.query.length > 500 ||
          record.payload.highlight.length > 50 ||
          record.payload.highlight.some((id) => !/^[0-9a-f]{64}$/u.test(id))))) {
      throw new TypeError('Invalid Workspace item record');
    }
    const request = this.pool.request()
      .input('id', sql.NVarChar(80), record.id)
      .input('owner', sql.UniqueIdentifier, ownerObjectId.toLowerCase())
      .input('kind', sql.NVarChar(20), record.kind)
      .input('source', sql.UniqueIdentifier, record.sourceId)
      .input('title', sql.NVarChar(200), title)
      .input('summary', sql.NVarChar(500), promptSummary)
      .input('createdAt', sql.DateTime2(7), new Date(record.createdAt))
      .input('pinned', sql.Bit, record.pinned ?? false)
      .input('payload', sql.NVarChar(sql.MAX), record.payload ? JSON.stringify(record.payload) : null);
    const { recordset } = await query<WorkspaceItemRow>(request, `IF EXISTS (
        SELECT 1 FROM dbo.workspace_items WHERE item_id = @id AND owner_object_id = @owner
      )
      BEGIN
        UPDATE dbo.workspace_items
          SET title = @title, prompt_summary = @summary, payload_json = @payload
          OUTPUT inserted.item_id, inserted.kind, inserted.source_id, inserted.title,
            inserted.prompt_summary, inserted.created_at, inserted.pinned, inserted.payload_json
          WHERE item_id = @id AND owner_object_id = @owner;
      END
      ELSE
      BEGIN
        INSERT dbo.workspace_items
          (item_id, owner_object_id, kind, source_id, title, prompt_summary, created_at, pinned, payload_json)
        OUTPUT inserted.item_id, inserted.kind, inserted.source_id, inserted.title,
          inserted.prompt_summary, inserted.created_at, inserted.pinned, inserted.payload_json
        VALUES (@id, @owner, @kind, @source, @title, @summary, @createdAt, @pinned, @payload);
      END;`, signal);
    if (!recordset[0]) throw new Error('Workspace item was not saved');
    return mapItem(recordset[0]);
  }

  async search(ownerObjectId: string, filters: WorkspaceItemsSearch, signal: AbortSignal): Promise<WorkspaceItem[]> {
    if (!ownerIdPattern.test(ownerObjectId)) throw new TypeError('Invalid Workspace item owner');
    const terms = filters.q?.trim().split(/\s+/u)
      .filter((term) => term.length > 1 && !searchStopWords.has(term.toLowerCase())).slice(0, 8) ?? [];
    const request = databaseReadRequest(this.pool)
      .input('owner', sql.UniqueIdentifier, ownerObjectId.toLowerCase())
      .input('kind', sql.NVarChar(20), filters.kind ?? null)
      .input('before', sql.DateTime2(7), filters.before ? new Date(filters.before) : null);
    const termFilters = terms.map((term, index) => {
      request.input(`term${index}`, sql.NVarChar(250), `%${escapedLike(term)}%`);
      return `(title LIKE @term${index} ESCAPE N'\\' OR prompt_summary LIKE @term${index} ESCAPE N'\\'
        OR (kind IN (N'research', N'html_app') AND EXISTS (
          SELECT 1 FROM dbo.workspace_html_artifact_versions AS version
          WHERE version.artifact_id = item.source_id AND version.title LIKE @term${index} ESCAPE N'\\'
        )))`;
    });
    const matchTerms = termFilters.length ? termFilters.join(' AND ') : '1 = 1';
    const { recordset } = await query<WorkspaceItemRow>(request, `SELECT TOP (100) item_id, kind, source_id, title,
        prompt_summary, created_at, pinned, payload_json
      FROM dbo.workspace_items AS item
      WHERE owner_object_id = @owner
        AND (@kind IS NULL OR kind = @kind)
        AND (@before IS NULL OR created_at < @before)
        AND ${matchTerms}
      ORDER BY pinned DESC, created_at DESC, item_id;`, signal);
    return recordset.map(mapItem);
  }

  async get(ownerObjectId: string, id: string, signal: AbortSignal): Promise<{ item: WorkspaceItem; sourceId: string; payload?: WorkspaceGraphPayload }> {
    const { kind, sourceId } = itemParts(id);
    if (!ownerIdPattern.test(ownerObjectId)) throw new WorkspaceItemNotFound();
    const request = databaseReadRequest(this.pool)
      .input('id', sql.NVarChar(80), id.toLowerCase())
      .input('owner', sql.UniqueIdentifier, ownerObjectId.toLowerCase());
    const { recordset } = await query<WorkspaceItemRow>(request, `SELECT item_id, kind, source_id, title,
        prompt_summary, created_at, pinned, payload_json
      FROM dbo.workspace_items WHERE item_id = @id AND owner_object_id = @owner;`, signal);
    const row = recordset[0];
    if (!row || row.kind !== kind) throw new WorkspaceItemNotFound();
    const item = mapItem(row);
    if (kind !== 'knowledge_graph') return { item, sourceId };
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json ?? '');
    } catch {
      throw new Error('Stored Workspace graph view is invalid');
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload) ||
        typeof (payload as WorkspaceGraphPayload).query !== 'string' ||
        !(payload as WorkspaceGraphPayload).query.trim() || (payload as WorkspaceGraphPayload).query.length > 500 ||
        !Array.isArray((payload as WorkspaceGraphPayload).highlight) ||
        (payload as WorkspaceGraphPayload).highlight.length > 50 ||
        (payload as WorkspaceGraphPayload).highlight.some((nodeId) =>
          typeof nodeId !== 'string' || !/^[0-9a-f]{64}$/u.test(nodeId))) {
      throw new Error('Stored Workspace graph view is invalid');
    }
    return { item, sourceId, payload: payload as WorkspaceGraphPayload };
  }

  async update(ownerObjectId: string, id: string, patch: WorkspaceItemPatch, signal: AbortSignal): Promise<WorkspaceItem> {
    itemParts(id);
    if (!ownerIdPattern.test(ownerObjectId) || Object.keys(patch).length === 0 ||
        (patch.title !== undefined && (!patch.title.trim() || patch.title.trim().length > 200))) {
      throw new TypeError('Invalid Workspace item update');
    }
    const request = this.pool.request()
      .input('id', sql.NVarChar(80), id.toLowerCase())
      .input('owner', sql.UniqueIdentifier, ownerObjectId.toLowerCase())
      .input('title', sql.NVarChar(200), patch.title?.trim() ?? null)
      .input('pinned', sql.Bit, patch.pinned ?? null);
    const { recordset } = await query<WorkspaceItemRow>(request, `UPDATE dbo.workspace_items
      SET title = COALESCE(@title, title), pinned = COALESCE(@pinned, pinned)
      OUTPUT inserted.item_id, inserted.kind, inserted.source_id, inserted.title,
        inserted.prompt_summary, inserted.created_at, inserted.pinned, inserted.payload_json
      WHERE item_id = @id AND owner_object_id = @owner;`, signal);
    if (!recordset[0]) throw new WorkspaceItemNotFound();
    return mapItem(recordset[0]);
  }

  async delete(ownerObjectId: string, id: string, signal: AbortSignal): Promise<void> {
    itemParts(id);
    if (!ownerIdPattern.test(ownerObjectId)) throw new WorkspaceItemNotFound();
    const request = this.pool.request()
      .input('id', sql.NVarChar(80), id.toLowerCase())
      .input('owner', sql.UniqueIdentifier, ownerObjectId.toLowerCase());
    const { rowsAffected } = await query<{ item_id: string }>(request, `DELETE dbo.workspace_items
      OUTPUT deleted.item_id WHERE item_id = @id AND owner_object_id = @owner;`, signal);
    if (rowsAffected[0] !== 1) throw new WorkspaceItemNotFound();
  }
}
