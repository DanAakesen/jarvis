/** Only successful server reads can suppress a request. Encrypted copies are for display while checking. */
export type Read<T> = { data?: T; loading: boolean; error?: string; quiet?: boolean };
type Copy<T> = { slot: string; valid: (value: T) => boolean };
type Entry = {
  key: string; load: () => Promise<unknown>; state: Read<unknown>; run: number; mounted: number;
  slot?: string; checked?: number; inFlight?: boolean;
};
const waiting: Read<never> = { loading: true };
const lifetime = 60_000;
const revisionKey = "health:revision";

export function reportKey(account: string | null, operation: string, parameters: Record<string, string | number | boolean>, today: string) {
  return JSON.stringify([account, today, operation, Object.keys(parameters).sort().map(k => [k, parameters[k]])]);
}

export class HealthStore {
  private entries = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private latest = new Map<string, Entry>();
  private revision?: Promise<string>;
  private owner: string | null;
  private now: () => number;
  constructor(owner: string | null = null, now = () => Date.now()) { this.owner = owner; this.now = now; }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get<T>(key: string) { return (this.entries.get(key)?.state ?? waiting) as Read<T>; }
  revalidating = () => [...this.entries.values()].some(entry => entry.mounted && entry.state.loading && entry.state.quiet);

  watch<T>(key: string, load: () => Promise<T>, copy?: Copy<T>) {
    let entry = this.entries.get(key);
    if (!entry) {
      // Slots are fixed per report family. Dates and the complete query live inside the encrypted value.
      entry = { key, load, state: waiting, run: 0, mounted: 1, slot: copy && "health:" + copy.slot };
      this.entries.set(key, entry);
      void this.fetch(entry);
      if (copy && this.owner) void this.hydrate(key, entry, copy.valid);
    } else {
      entry.mounted++;
      if (entry.mounted === 1) {
        entry.load = load;
        this.check(entry);
      }
    }
    return () => {
      entry.mounted--;
      // Stepping through dates and workouts must not grow the session indefinitely.
      if (this.entries.size > 96) {
        for (const [id, old] of this.entries) {
          if (!old.mounted) { old.run++; this.entries.delete(id); break; }
        }
      }
    };
  }

  private async hydrate<T>(key: string, entry: Entry, valid: (value: T) => boolean) {
    const api = window.jarvisWindow, run = entry.run, owner = this.owner;
    if (!api || !owner) return;
    try {
      this.revision ??= api.workspace<string | null>("loadLocal", { owner, key: revisionKey }).then(value => value ?? "");
      const [revision, copy] = await Promise.all([this.revision,
        api.workspace<{ schema: number; key: string; revision: string; data: T }>("loadLocal", { owner, key: entry.slot })]);
      if (run !== entry.run || entry.state.data !== undefined || copy?.schema !== 1 || copy.key !== key ||
          copy.revision !== revision || !valid(copy.data)) return;
      entry.state = { ...entry.state, data: copy.data };
      this.emit();
    } catch { /* Missing, malformed and unreadable copies never replace the server read. */ }
  }

  discard() {
    for (const entry of this.entries.values()) entry.run++;
    this.entries.clear();
    this.latest.clear();
    this.revision = undefined;
  }

  /** A change supersedes even in-flight reads. A later mount checks an inactive report once. */
  invalidate() {
    if (this.owner && window.jarvisWindow) {
      const revision = crypto.randomUUID();
      this.revision = Promise.resolve(revision);
      void window.jarvisWindow.workspace("saveLocal", { owner: this.owner, key: revisionKey, value: revision }).catch(() => {});
    }
    for (const [key, entry] of this.entries) {
      entry.run++;
      entry.inFlight = false;
      entry.checked = undefined;
      if (!entry.mounted) this.entries.delete(key);
      else entry.state = { ...entry.state, loading: true, quiet: entry.state.data !== undefined };
    }
  }

  refresh(key?: string) {
    for (const [id, entry] of this.entries) {
      if (key && key !== id) continue;
      if (entry.mounted) void this.fetch(entry);
      else { entry.run++; this.entries.delete(id); }
    }
  }
  checkVisible() {
    for (const entry of this.entries.values()) if (entry.mounted) this.check(entry);
  }
  private check(entry: Entry) {
    const age = this.now() - (entry.checked ?? -Infinity);
    if (age < 0 || age >= lifetime) void this.fetch(entry);
  }
  private async fetch(entry: Entry) {
    if (entry.inFlight) return;
    entry.inFlight = true;
    if (entry.slot) this.latest.set(entry.slot, entry);
    const run = ++entry.run;
    entry.state = { ...entry.state, loading: true, quiet: entry.state.data !== undefined };
    this.emit();
    try {
      const data = await entry.load();
      if (run !== entry.run) return;
      entry.state = { data, loading: false };
      entry.checked = this.now();
      if (entry.slot && this.owner && window.jarvisWindow) {
        const { key, slot } = entry;
        void this.revision?.then(revision => {
          if (run === entry.run && this.latest.get(slot) === entry) return window.jarvisWindow?.workspace("saveLocal", {
            owner: this.owner, key: slot, value: { schema: 1, revision, key, data },
          });
        }).catch(() => {});
      }
    } catch (e) {
      if (run !== entry.run) return;
      entry.checked = undefined;
      entry.state = { data: entry.state.data, loading: false, error: e instanceof Error ? e.message : "Could not read your health data." };
    }
    entry.inFlight = false;
    this.emit();
  }
  private emit() { for (const listener of this.listeners) listener(); }
}
