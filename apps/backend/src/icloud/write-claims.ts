import { createHash, randomUUID } from 'node:crypto';
import type { SettingsStore } from '../core/settings.js';
import { CalendarError } from './credentials.js';
import { unavailable } from './caldav.js';

export type ClaimStore = Pick<SettingsStore, 'readInternal' | 'compareAndWriteInternal'>;
type Claim = {
  source: string; replacement?: string; request?: string; nonce: string; until: number;
  // Older pending records lack a phase. Never infer that their PUT was not sent.
  pending?: boolean; phase?: 'reserved' | 'dispatched' | 'kept'; recovery?: string;
};
export interface WriteGuard {
  resuming: boolean;
  reserve(): Promise<void>;
  verify(): Promise<void>;
  dispatch(): Promise<void>;
  offerRecovery(): string | undefined;
  denied(): void;
}
const resource = (file: string) => createHash('sha256').update(file).digest('hex');
const busy = () => new CalendarError(409, 'Another calendar edit is in progress. Finish the original edit before changing this series.');

// One SQL compare-and-set covers BOTH paths, without holding a transaction over CalDAV.
// Store resource and request digests, never event data. Pending dispatches survive
// lease expiry. A kept fingerprint prevents the calendar row reverting to its old value.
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
      const next = update(current.filter(item => item.phase === 'kept' || item.pending || item.until > now().getTime()));
      const result = await compare(key, raw, JSON.stringify(next));
      if (result.ok) return;
      raw = result.current;
    }
    throw busy();
  }
  let observed: string | null | undefined;
  await change(active => {
    // A kept request stays fenced even if a contender read the formerly empty
    // calendar before the split. Other revisions, fields or dates are new work.
    if (split && active.some(item => item.phase === 'kept' && item.request === split.request && item.source === claim.source)) {
      throw new CalendarError(409, 'The original series was kept. Refresh and change the edit before saving again.');
    }
    const prior = active.find(item => item.phase !== 'kept' && overlaps(item));
    // Retry contention on unrelated files only. Losing a pending lease must
    // never turn a retry into a fresh create.
    const nonce = prior?.nonce ?? null;
    if (observed !== undefined && observed !== nonce) throw busy();
    observed = nonce;
    if (prior && (prior.until > now().getTime() || !split || prior.source !== claim.source ||
        prior.request !== split.request || prior.replacement !== claim.replacement)) throw busy();
    if (split?.keepOriginal !== undefined && (!prior?.pending || prior.phase !== 'reserved' || prior.recovery !== split.keepOriginal)) throw busy();
    claim.pending = prior?.pending ?? false;
    if (prior?.pending) claim.phase = prior.phase === 'reserved' ? 'reserved' : 'dispatched';
    return [...active.filter(item => item !== prior), claim];
  });
  // A worker can be suspended during a SQL round trip. Check the durable nonce
  // after resuming and the clock immediately before dispatching a provider write.
  async function verify() {
    const active: Claim[] = JSON.parse(await read(key) ?? '[]');
    const owned = active.find(item => item.nonce === claim.nonce);
    if (!owned || owned.phase !== claim.phase || owned.until !== claim.until || claim.until <= now().getTime()) throw busy();
  }
  async function transition(phase: 'reserved' | 'dispatched') {
    // An ambiguous SQL acknowledgement must not downgrade the state in finally.
    claim.pending = true;
    claim.phase = phase;
    await change(active => {
      if (claim.until <= now().getTime() || !active.some(item => item.nonce === claim.nonce)) throw busy();
      return active.map(item => item.nonce === claim.nonce ? claim : item);
    });
  }
  async function reserve() {
    if (!claim.pending) await transition('reserved');
  }
  async function dispatch() {
    if (claim.phase !== 'dispatched') await transition('dispatched');
    await verify();
  }
  try {
    await write({
      resuming: !!claim.pending, reserve, verify, dispatch,
      offerRecovery: () => claim.phase === 'reserved' ? (claim.recovery = randomUUID().replaceAll('-', '')) : undefined,
      denied: () => { claim.pending = false; },
    });
    claim.pending = false;
    if (split?.keepOriginal !== undefined) claim.phase = 'kept';
  } finally {
    await change(active => {
      if (!active.some(item => item.nonce === claim.nonce) || claim.until <= now().getTime()) throw busy();
      return active.flatMap(item => item.nonce !== claim.nonce ? [item]
        : claim.pending || claim.phase === 'kept' ? [{ ...claim, until: 0 }] : []);
    });
  }
}
