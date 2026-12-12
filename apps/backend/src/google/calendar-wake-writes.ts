import { createHash } from 'node:crypto';
import type { SettingsStore } from '../core/settings.js';
import { ToolRefusal } from '../core/tool-registry.js';

const key = 'calendar.pi_writes';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type Proof = { id: string; version?: string; leg?: string; aliases?: string[] };

/** A bounded internal SQL setting. Only digests, including travel IDs. No event text or raw provider versions. */
export function calendarWakeWrites(store?: SettingsStore) {
  let local: Proof[] = [];
  let writing = Promise.resolve();
  async function read(): Promise<Proof[]> {
    if (!store?.readInternal) return local;
    try {
      const raw = await store.readInternal(key);
      return raw ? JSON.parse(raw) as Proof[] : [];
    } catch { throw new ToolRefusal('I could not verify my earlier calendar writes. Leave the calendar unchanged.'); }
  }

  return {
    async owns(id: string, etag: unknown) {
      if (typeof etag !== 'string' || !etag) return false;
      const hash = digest(id);
      return (await read()).find(row => row.id === hash)?.version === digest(etag);
    },
    async leg(aliases: string[]) {
      const rows = await read();
      for (const alias of aliases) {
        const match = rows.find(row => row.aliases?.includes(alias));
        if (match) return match.leg;
      }
      return undefined;
    },
    // Only a successful provider write response can grant authority. A later GET could already include an owner edit.
    record(id: string, written: Record<string, unknown> | undefined, aliases?: string[]) {
      writing = writing.then(async () => {
        const rows = await read();
        const hash = digest(id);
        const prior = rows.find(row => row.id === hash);
        // An existing block can teach us the other end of the transfer, never a new version.
        if (!written && aliases?.every(alias => prior?.aliases?.includes(alias))) return;
        const next: Proof = written ? { id: hash } : { ...prior, id: hash };
        if (written?.id === id && typeof written.etag === 'string' && written.etag) next.version = digest(written.etag);
        if (aliases || prior?.aliases) {
          next.leg = id;
          next.aliases = [...new Set([...(prior?.aliases ?? []), ...(aliases ?? [])])].slice(0, 12);
        }
        const updated = [next, ...rows.filter(row => row.id !== hash)].slice(0, 512);
        if (store?.writeInternal) await store.writeInternal(key, JSON.stringify(updated));
        else local = updated;
      }).catch(() => { /* Google already committed. Missing proof prevents future updates. */ });
      return writing;
    },
  };
}
