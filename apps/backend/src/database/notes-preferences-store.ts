import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import { renameTaskEvidence } from './proactive-store.js';
import {
  applyNotesPreferences, applyPreferenceOperations, emptyNotesPreferences, publicNotesPreferences,
  createRenameJournal, type RenameJournal, type NotesPreferencesStore, type StoredNotesPreferences, type VaultPreferenceChange,
} from '../vault/notes-preferences.js';

function decode(row?: { state_json: string }): StoredNotesPreferences {
  return row ? JSON.parse(row.state_json) as StoredNotesPreferences : emptyNotesPreferences();
}

export function createNotesPreferencesStore(pool: sql.ConnectionPool): NotesPreferencesStore & {
  renameJournal(owner: string): RenameJournal;
  reconcile(owner: string, operation: VaultPreferenceChange): Promise<void>;
} {
  async function modify(owner: string, apply: (state: StoredNotesPreferences, transaction: sql.Transaction) => boolean | Promise<boolean>) {
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      // The key-range lock also serializes two first writes when the owner has no row yet.
      const existing = await transaction.request().input('owner', sql.UniqueIdentifier, owner).query<{ state_json: string }>(
        'SELECT state_json FROM dbo.notes_preferences WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner',
      );
      const state = decode(existing.recordset[0]);
      if (await apply(state, transaction)) {
        await transaction.request().input('owner', sql.UniqueIdentifier, owner).input('state', sql.NVarChar(sql.MAX), JSON.stringify(state))
          .query(existing.recordset.length
            ? 'UPDATE dbo.notes_preferences SET state_json = @state WHERE owner_object_id = @owner'
            : 'INSERT dbo.notes_preferences (owner_object_id, state_json) VALUES (@owner, @state)');
      }
      await transaction.commit();
      return state;
    } catch (error) {
      try { await transaction.rollback(); } catch { /* The transaction may have been rolled back by SQL Server. */ }
      throw error;
    }
  }
  async function load(owner: string) {
    const row = await databaseReadRequest(pool).input('owner', sql.UniqueIdentifier, owner)
      .query<{ state_json: string }>('SELECT state_json FROM dbo.notes_preferences WHERE owner_object_id = @owner');
    return decode(row.recordset[0]);
  }
  return {
    renameJournal(owner) {
      return createRenameJournal(
        () => load(owner),
        apply => modify(owner, (state, transaction) => apply(state, async intent => {
          await renameTaskEvidence(transaction, owner, [intent], intent.versions);
        })),
      );
    },
    async read(owner) {
      return publicNotesPreferences(await load(owner));
    },
    async apply(owner, change) {
      const state = await modify(owner, current => applyNotesPreferences(current, change));
      return { ...publicNotesPreferences(state), appliedSequence: state.cursors[change.clientId]! };
    },
    async reconcile(owner, operation) {
      await modify(owner, state => { applyPreferenceOperations(state, [operation]); return true; });
    },
  };
}
