import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { coreModule } from './index.js';
import type { SettingsStore } from './settings.js';
import { flattenSettings, InternalSettingConflict } from './settings.js';
import {
  WORK_MIRROR_BACKFILL_KEY,
  WORK_MIRROR_CLEANUP_KEY,
  workMirrorNeedsBackfill,
} from '../google/calendar-mirror.js';
import { createLogger } from '../logging.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const OWNER = config.auth.ownerObjectId;
const OWNER_HEADERS = { authorization: 'Bearer owner.jwt.sig' };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function makeMemorySettingsStore(options: { failWrite?: () => boolean } = {}) {
  const raw: Record<string, string> = {};
  const internal = new Map<string, string>();
  const store: SettingsStore = {
    read: async () => ({ ...raw }),
    write: async (patch, _appearance, _watches, _profile, internalWrites) => {
      if (options.failWrite?.()) throw new Error('write failed');
      for (const entry of internalWrites ?? []) {
        if (entry.expected !== undefined && (internal.get(entry.key) ?? null) !== entry.expected) {
          throw new InternalSettingConflict(entry.key);
        }
      }
      for (const { key, value } of flattenSettings(patch)) {
        raw[key] = value;
      }
      for (const entry of internalWrites ?? []) internal.set(entry.key, entry.value);
    },
    readInternal: async (key: string) => internal.get(key),
    writeInternal: async (key: string, value: string) => { internal.set(key, value); },
  };
  return { store, raw, internal };
}

describe('Calendar defaults on PATCH /settings (Item 7)', () => {
  it('validates workMirrorEmail, workMirrorPrivate, and eventAlerts strictly and never triggers retroactive updates or restart backfill', async () => {
    const { store, internal } = makeMemorySettingsStore();
    const onCalendarWorkMirrorChanged = vi.fn(async () => {});
    const app = buildApp(
      config,
      createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({
          objectId: OWNER,
          tenantId: config.auth.tenantId,
          displayName: 'Dan',
        }),
        modules: [coreModule],
        settingsStore: store,
        onCalendarWorkMirrorChanged,
      },
    );
    await app.ready();
    cleanups.push(() => app.close());

    // Reject coerced/invalid types cleanly.
    for (const badCalendar of [
      { eventAlerts: 'false' },
      { workMirrorPrivate: 'true' },
      { workMirrorEmail: 12345 },
      { workMirrorEmail: 'not-an-email' },
    ]) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings',
        headers: OWNER_HEADERS,
        payload: { settings: { calendar: badCalendar } },
      });
      expect(res.statusCode).toBe(400);
    }

    // Saving calendar defaults succeeds and triggers zero retroactive callbacks/cleanup/restart backfill.
    const saved = await app.inject({
      method: 'PATCH',
      url: '/settings',
      headers: OWNER_HEADERS,
      payload: {
        settings: {
          calendar: {
            eventAlerts: false,
            workMirrorEmail: 'work.mirror@example.com',
            workMirrorPrivate: true,
          },
        },
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings.calendar).toEqual({
      eventAlerts: false,
      workMirrorEmail: 'work.mirror@example.com',
      workMirrorPrivate: true,
    });
    expect(onCalendarWorkMirrorChanged).not.toHaveBeenCalled();
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).toBeUndefined();
    expect(internal.get(WORK_MIRROR_BACKFILL_KEY)).toContain('"status":"completed"');

    // A subsequent container restart sees no retroactive backfill needed.
    expect(await workMirrorNeedsBackfill(store)).toEqual({ needed: false });

    // Changing or clearing workMirrorEmail still triggers zero retroactive cleanup or mail.
    const cleared = await app.inject({
      method: 'PATCH',
      url: '/settings',
      headers: OWNER_HEADERS,
      payload: { settings: { calendar: { workMirrorEmail: '' } } },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().settings.calendar.workMirrorEmail).toBe('');
    expect(onCalendarWorkMirrorChanged).not.toHaveBeenCalled();
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).toBeUndefined();
    expect(await workMirrorNeedsBackfill(store)).toEqual({ needed: false });
  });

  it('leaves neither the address nor its no-backfill marker when the save fails', async () => {
    const { store, raw, internal } = makeMemorySettingsStore({ failWrite: () => true });
    const app = buildApp(
      config,
      createLogger({ ...config, logLevel: 'silent' } as typeof config),
      {
        auth: async () => ({ objectId: OWNER, tenantId: config.auth.tenantId, displayName: 'Dan' }),
        modules: [coreModule],
        settingsStore: store,
      },
    );
    await app.ready();
    cleanups.push(() => app.close());
    const res = await app.inject({
      method: 'PATCH',
      url: '/settings',
      headers: OWNER_HEADERS,
      payload: { settings: { calendar: { workMirrorEmail: 'work.mirror@example.com' } } },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(Object.keys(raw)).toEqual([]);
    expect(internal.size).toBe(0);
  });
});
