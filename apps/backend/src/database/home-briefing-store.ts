import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import { brainSwitchSelect } from './pi-store.js';
import {
  situationMarkFromRows, situationMarkSelect, situationViewCheckSelect, situationViewFromRows, situationViewSelect,
} from './pi-situation-store.js';
import { proactiveSettingsSelect, storedProactiveSettings, type ProactiveSettingsRow } from './proactive-store.js';
import { operationalDocumentsFromRows, operationalDocumentsSelect } from './operational-documents.js';
import type { BriefingReads, BriefingStore } from '../home/briefing.js';
import type { PiSituationService } from '../pi/situation.js';
import { archivedPicturePath, picturePath, type createPicture } from '../pi/watch/picture.js';

// Cancel pool acquisition and active requests, but await driver settlement. An abort can race an autocommit.
async function query<T>(request: sql.Request, statement: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const cancel = () => request.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try { return await request.query<T>(statement); }
  finally { signal?.removeEventListener('abort', cancel); }
}

/**
 * The stored feed, situation, watch document, switches and settings for one judgement in a single round trip, so under
 * load a read waits for a connection once. The card is read first and permissions after the evidence they judge. A
 * situation commit between those statements is read again; any other change is applied by the next statement that reads
 * it, or by the next request.
 */
export function sqlBriefingReads(pool: sql.ConnectionPool, owner: string,
  situation: Pick<PiSituationService, 'view'>, watches: Pick<ReturnType<typeof createPicture>, 'active'>,
): () => BriefingReads {
  async function load(signal?: AbortSignal) {
    for (let attempt = 1; ; attempt++) {
      const request = databaseReadRequest(pool).input('owner', sql.UniqueIdentifier, owner)
        .input('documentOwner', sql.NVarChar(128), owner).input('document', sql.NVarChar(400), picturePath)
        .input('otherDocument', sql.NVarChar(400), archivedPicturePath);
      const result = await query<unknown>(request,
        `SELECT revision, state_json FROM dbo.home_briefing WITH (READCOMMITTEDLOCK) WHERE owner_object_id = @owner;
        ${situationViewSelect}
        ${operationalDocumentsSelect}
        ${brainSwitchSelect}
        ${proactiveSettingsSelect}
        ${situationViewCheckSelect}`, signal);
      const [rows, state, authority, cutover, documents, brain, settings, statuses, latest] =
        result.recordsets as unknown as [{ revision: string; state_json: string }[], unknown[], unknown[], unknown[],
          unknown[], { brain: boolean }[], ProactiveSettingsRow[], unknown[], unknown[]];
      const view = situationViewFromRows([state, authority, statuses, latest]);
      if (view.torn) {
        if (attempt === 3) throw new Error('briefing_contention');
        continue;
      }
      const saved = storedProactiveSettings(settings[0]);
      const row = rows[0];
      return {
        enabled: brain[0]?.brain === true, saved, view,
        documents: operationalDocumentsFromRows([cutover, documents]),
        row: row ? { revision: row.revision, state: JSON.parse(row.state_json),
          mark: situationMarkFromRows([settings, statuses, state, authority]) } : null,
      };
    }
  }
  return () => {
    let loaded: ReturnType<typeof load> | undefined;
    const once = (signal?: AbortSignal) => loaded ??= load(signal);
    return {
      settings: async signal => {
        const { enabled, saved } = await once(signal);
        return enabled ? saved : null;
      },
      row: async signal => (await once(signal)).row,
      situation: async (signal, settings) => {
        const { saved, view, documents } = await once(signal);
        const judging = settings ?? saved;
        return situation.view({
          settings: judging, statuses: view.statuses, record: view.record(),
          watches: stop => watches.active(stop, { settings: judging, documents }),
        }, signal);
      },
    };
  };
}

/** One bounded document per owner. A competing writer must re-read feedback and the assessment generation. */
export function sqlBriefingStore(pool: sql.ConnectionPool, owner: string): BriefingStore {
  const request = (read = false) => (read ? databaseReadRequest(pool) : pool.request()).input('owner', sql.UniqueIdentifier, owner);
  return {
    async read(signal) {
      // The later statements run after the row is read, so the mark is never older than the cards it is compared for.
      const result = await query<{ revision: string; state_json: string }>(request(true),
        `SELECT revision, state_json FROM dbo.home_briefing WITH (READCOMMITTEDLOCK) WHERE owner_object_id = @owner;
        ${situationMarkSelect}`, signal);
      const [rows, ...authority] = result.recordsets as unknown as [{ revision: string; state_json: string }[], ...unknown[][]];
      const row = rows[0];
      return row ? { revision: row.revision, state: JSON.parse(row.state_json), mark: situationMarkFromRows(authority) } : null;
    },
    async save(expected, state, signal) {
      const write = request().input('expected', sql.UniqueIdentifier, expected)
        .input('state', sql.NVarChar(sql.MAX), JSON.stringify(state));
      const result = await query(write, `
          IF @expected IS NULL
            INSERT INTO dbo.home_briefing(owner_object_id, revision, state_json)
              SELECT @owner, NEWID(), @state
              WHERE NOT EXISTS (SELECT 1 FROM dbo.home_briefing WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner);
          ELSE
            UPDATE dbo.home_briefing SET revision = NEWID(), state_json = @state
              WHERE owner_object_id = @owner AND revision = @expected;
        `, signal);
      return result.rowsAffected[0] === 1;
    },
  };
}
