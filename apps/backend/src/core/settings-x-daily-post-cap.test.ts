import { describe, expect, it } from 'vitest';
import { compareAndWriteXDailyPostCap, InternalSettingConflict, type SettingsStore } from './settings.js';

const key = 'global.x_daily_post_cap';

function memoryStore(initial?: string) {
  const state = { raw: initial, writes: 0, beforeRead: undefined as (() => void) | undefined, afterRead: undefined as (() => void) | undefined };
  const store: SettingsStore = {
    async read() {
      state.beforeRead?.();
      const snapshot = state.raw === undefined ? {} : { [key]: state.raw };
      state.afterRead?.();
      return snapshot;
    },
    async write(_patch, _a, _b, _c, internalWrites = []) {
      for (const write of internalWrites) {
        if (write.expected !== undefined && (write.expected ?? undefined) !== state.raw) throw new InternalSettingConflict(write.key);
      }
      for (const write of internalWrites) { state.raw = write.value; state.writes += 1; }
    },
  };
  return { state, store };
}

describe('compareAndWriteXDailyPostCap', () => {
  it('treats an absent row as the default and saves zero', async () => {
    const { state, store } = memoryStore();
    expect(await compareAndWriteXDailyPostCap(store, 99, 0)).toEqual({ ok: false, current: 100 });
    expect(await compareAndWriteXDailyPostCap(store, 100, 0)).toEqual({ ok: true, changed: true });
    expect(state.raw).toBe('0');
  });

  it('writes nothing and reports no change for the same value', async () => {
    const { state, store } = memoryStore('40');
    expect(await compareAndWriteXDailyPostCap(store, 40, 40)).toEqual({ ok: true, changed: false });
    expect(state.writes).toBe(0);
  });

  it('refuses a save when another save landed between the read and the write', async () => {
    const { state, store } = memoryStore('100');
    state.afterRead = () => { state.afterRead = undefined; state.raw = '25'; };
    expect(await compareAndWriteXDailyPostCap(store, 100, 60)).toEqual({ ok: false, current: 25 });
    expect(state.raw).toBe('25');
  });

  it('retries when a competing writer stored the same logical value', async () => {
    const { state, store } = memoryStore();
    state.afterRead = () => { state.afterRead = undefined; state.raw = '100'; };
    expect(await compareAndWriteXDailyPostCap(store, 100, 60)).toEqual({ ok: true, changed: true });
    expect(state.raw).toBe('60');
  });

  it('treats an unreadable stored value as the default', async () => {
    const { state, store } = memoryStore('not json');
    expect(await compareAndWriteXDailyPostCap(store, 100, 5)).toEqual({ ok: true, changed: true });
    expect(state.raw).toBe('5');
  });
});
