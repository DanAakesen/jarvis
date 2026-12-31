import type { SettingsStore } from '../core/settings.js';
import { emptyGroceryRecord, GroceryError, type GroceryRecord } from './state.js';

export interface GroceryStore {
  read(): Promise<GroceryRecord>;
  /** Applies one transition atomically. Returning the same record writes nothing. */
  apply(transition: (record: GroceryRecord) => GroceryRecord): Promise<GroceryRecord>;
}

const attempts = 10;

/**
 * One owner-scoped row in `dbo.settings`, updated by compare-and-set, so concurrent phone syncs, receipts and client edits are
 * serialised without a new table. A loser re-applies its transition to the newer record.
 */
export function createGroceryStore(settings: SettingsStore, owner: string): GroceryStore | undefined {
  const { readInternal, compareAndWriteInternal } = settings;
  const key = `grocery.list.${owner.toLowerCase()}`;
  if (!readInternal || !compareAndWriteInternal || !/^[-a-z0-9._]{1,128}$/u.test(key)) return undefined;
  const parse = (raw: string | undefined): GroceryRecord => {
    if (raw === undefined) return emptyGroceryRecord();
    const record = JSON.parse(raw) as GroceryRecord;
    if (record.version !== 1) throw new GroceryError('grocery_unavailable', 503);
    return record;
  };
  return {
    async read() {
      return parse(await readInternal.call(settings, key));
    },
    async apply(transition) {
      let raw = await readInternal.call(settings, key);
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const record = parse(raw);
        const next = transition(record);
        if (next === record) return record;
        const written = await compareAndWriteInternal.call(settings, key, raw, JSON.stringify(next));
        if (written.ok) return next;
        raw = written.current;
      }
      throw new GroceryError('grocery_unavailable', 503);
    },
  };
}
