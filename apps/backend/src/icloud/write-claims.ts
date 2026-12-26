import { createHash, randomUUID } from 'node:crypto';
import type { SettingsStore } from '../core/settings.js';
import { CalendarError } from './credentials.js';
import { unavailable } from './caldav.js';

export type ClaimStore = Pick<SettingsStore, 'readInternal' | 'compareAndWriteInternal'>;
type Claim = { source: string; replacement?: string; request?: string; nonce: string; until: number; pending?: boolean };
export interface WriteGuard {
  resuming: boolean;
  reserve(): Promise<void>;
  absent(): void;
}
const resource = (file: string) => createHash('sha256').update(file).digest('hex');
const busy = () => new CalendarError(409, 'Another calendar edit is in progress. Finish the original edit before changing this series.');

// One SQL compare-and-set covers BOTH paths, without holding a transaction over CalDAV.
// Only opaque resource and request digests are retained. The worker lease outlasts the
// bounded network requests. An interrupted split stays reserved after that lease expires.
export async function withWriteClaim(store: ClaimStore | undefined, calendar: string, file: string,
  split: { slot: string; request: string } | undefined, now: () => Date,
  write: (guard: WriteGuard) => Promise<void>) {
  if (!store?.readInternal || !store.compareAndWriteInternal) throw unavailable();
  const key = 'icloud.writes.' + calendar;
  const claim: Claim = {
    source: resource(file), nonce: randomUUID(), until: now().getTime() + 30_000,
    ...(split ? { replacement: resource(split.slot), request: split.request } : {}),
  };
  const paths = new Set([claim.source, ...(claim.replacement ? [claim.replacement] : [])]);
  const overlaps = (other: Claim) => paths.has(other.source) || (other.replacement && paths.has(other.replacement));
  const read = store.readInternal.bind(store), compare = store.compareAndWriteInternal.bind(store);
  async function change(update: (active: Claim[]) => Claim[]) {
    let raw = await read(key);
    for (let attempt = 0; attempt < 8; attempt++) {
      const current: Claim[] = JSON.parse(raw ?? '[]');
      const next = update(current.filter(item => item.pending || item.until > now().getTime()));
      const result = await compare(key, raw, JSON.stringify(next));
      if (result.ok) return;
      raw = result.current;
    }
    throw busy();
  }
  await change(active => {
    const prior = active.find(overlaps);
    if (prior && (prior.until > now().getTime() || !split || prior.source !== claim.source ||
        prior.request !== split.request || prior.replacement !== claim.replacement)) throw busy();
    claim.pending = prior?.pending ?? false;
    return [...active.filter(item => item !== prior), claim];
  });
  async function reserve() {
    if (claim.pending) return;
    await change(active => {
      if (!active.some(item => item.nonce === claim.nonce)) throw busy();
      return active.map(item => item.nonce === claim.nonce ? { ...claim, pending: true } : item);
    });
    claim.pending = true;
  }
  try {
    await write({ resuming: !!claim.pending, reserve, absent: () => { claim.pending = false; } });
    claim.pending = false;
  } finally {
    await change(active => active.flatMap(item => item.nonce !== claim.nonce ? [item]
      : claim.pending ? [{ ...claim, until: 0 }] : []));
  }
}
