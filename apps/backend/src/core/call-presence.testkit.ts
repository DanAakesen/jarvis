import type { SettingsStore } from './settings.js';
import type { CallPresence } from './call-presence.js';

/**
 * One database that several processes share, with the SQL presence's rules: a killed process loses every call it held, and a
 * database that is down establishes nothing. It also keeps the internal settings rows.
 */
export function createMemoryCallDatabase() {
  const holds = new Map<symbol, { readonly owner: string; readonly process: symbol }>();
  const rows = new Map<string, string>();
  const state = { down: false };
  const settings: SettingsStore = {
    read: async () => ({}),
    write: async () => {},
    readInternal: async key => rows.get(key),
    writeInternal: async (key, value) => { rows.set(key, value); },
    async compareAndWriteInternal(key, expected, value) {
      if (rows.get(key) !== expected) return { ok: false, current: rows.get(key) };
      rows.set(key, value);
      return { ok: true };
    },
  };
  return {
    state,
    rows,
    running: () => holds.size,
    process() {
      const self = Symbol('process');
      const presence: CallPresence = {
        async enter(owner, onlyIfIdle) {
          if (state.down) throw new Error('database down');
          if (onlyIfIdle && [...holds.values()].some(hold => hold.owner === owner.toLowerCase())) return 'busy';
          const held = Symbol('call');
          holds.set(held, { owner: owner.toLowerCase(), process: self });
          return {
            release: async () => { holds.delete(held); },
            alone: async () => {
              if (state.down) throw new Error('database down');
              return ![...holds].some(([key, hold]) => key !== held && hold.owner === owner.toLowerCase());
            },
          };
        },
      };
      return {
        presence,
        settings,
        kill(): void {
          for (const [key, hold] of holds) if (hold.process === self) holds.delete(key);
        },
      };
    },
  };
}
