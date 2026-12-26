import { createHash, randomUUID } from 'node:crypto';
import type { SettingsStore } from '../core/settings.js';
import { CalendarError } from './credentials.js';
import { unavailable } from './caldav.js';

export type ClaimStore = Pick<SettingsStore, 'readInternal' | 'compareAndWriteInternal'>;
type Claim = { source: string; replacement?: string; request?: string; nonce: string; until: number; pending?: boolean; recovery?: string };
export interface WriteGuard {
  resuming: boolean;
  reserve(): Promise<void>;
  verify(): Promise<void>;
  offerRecovery(): string;
  absent(): void;
}
const resource = (file: string) => createHash('sha256').update(file).digest('hex');
const busy = () => new CalendarError(409, 'Another calendar edit is in progress. Finish the original edit before changing this series.');

// One SQL compare-and-set covers BOTH paths, without holding a transaction over CalDAV.
// Only opaque resource and request digests are retained. The worker lease outlasts the
// bounded network requests. An interrupted split stays reserved after that lease expires.
export async function withWriteClaim(store: ClaimStore | undefined, calendar: string, file: string,
  split: { slot: string; request: string; keepOriginal?: string } | undefined, now: () => Date,
  write: (guard: WriteGuard) => Promise<void>) {
  if (!store?.readInternal || !store.compareAndWriteInternal) throw unavailable();
  const key = 'icloud.writes.' + resource(calendar);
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
    if (split?.keepOriginal !== undefined && (!prior?.pending || prior.recovery !== split.keepOriginal)) throw busy();
    claim.pending = prior?.pending ?? false;
    return [...active.filter(item => item !== prior), claim];
  });
  // A worker can be suspended during a SQL round trip. Check the durable nonce
  // after resuming and the clock immediately before dispatching a provider write.
  async function verify() {
    const active: Claim[] = JSON.parse(await read(key) ?? '[]');
    if (claim.until <= now().getTime() || !active.some(item => item.nonce === claim.nonce)) throw busy();
  }
  async function reserve() {
    if (claim.pending) return;
    await change(active => {
      if (!active.some(item => item.nonce === claim.nonce)) throw busy();
      return active.map(item => item.nonce === claim.nonce ? { ...claim, pending: true } : item);
    });
    claim.pending = true;
  }
  try {
    await write({
      resuming: !!claim.pending, reserve, verify,
      offerRecovery: () => (claim.recovery = randomUUID().replaceAll('-', '')),
      absent: () => { claim.pending = false; },
    });
    claim.pending = false;
  } finally {
    await change(active => {
      if (!active.some(item => item.nonce === claim.nonce) || claim.until <= now().getTime()) throw busy();
      return active.flatMap(item => item.nonce !== claim.nonce ? [item] : claim.pending ? [{ ...claim, until: 0 }] : []);
    });
  }
}
