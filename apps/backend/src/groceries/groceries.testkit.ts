import type { SettingsStore } from '../core/settings.js';
import { createGroceryStore, type GroceryStore } from './store.js';

/** The settings compare-and-set as SQL behaves it: each call is atomic, and every await yields to other writers. */
export function createMemoryGrocerySettings(): { settings: SettingsStore; rows: Map<string, string> } {
  const rows = new Map<string, string>();
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const settings: SettingsStore = {
    async read() { return {}; },
    async write() {},
    async readInternal(key) { await tick(); return rows.get(key); },
    async compareAndWriteInternal(key, expected, value) {
      await tick();
      const current = rows.get(key);
      if (current !== expected) return { ok: false, current };
      rows.set(key, value);
      return { ok: true };
    },
  };
  return { settings, rows };
}

export function createMemoryGroceryStore(owner: string): { store: GroceryStore; settings: SettingsStore; rows: Map<string, string> } {
  const { settings, rows } = createMemoryGrocerySettings();
  return { store: createGroceryStore(settings, owner)!, settings, rows };
}
