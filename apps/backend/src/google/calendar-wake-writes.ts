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
    /**
     * Jarvis's proof for an event: `current` when it still has the version of Jarvis's last write, `changed` when it has
     * another, `unproven` when no version was kept, undefined when Jarvis has no proof row for it.
     */
    async proof(id: string, etag: unknown): Promise<'current' | 'changed' | 'unproven' | undefined> {
      const hash = digest(id);
      const row = (await read()).find(item => item.id === hash);
      if (!row) return undefined;
      if (!row.version || typeof etag !== 'string' || !etag) return 'unproven';
      return row.version === digest(etag) ? 'current' : 'changed';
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
          next.aliases = [...new Set([...(aliases ?? []), ...(prior?.aliases ?? [])])].slice(0, 12);
        }
        const updated = [next, ...rows.filter(row => row.id !== hash)].slice(0, 512);
        if (store?.writeInternal) await store.writeInternal(key, JSON.stringify(updated));
        else local = updated;
      }).catch(() => { /* Google already committed. Without proof, an entry with a Jarvis mark stays unchanged. */ });
      return writing;
    },
  };
}
