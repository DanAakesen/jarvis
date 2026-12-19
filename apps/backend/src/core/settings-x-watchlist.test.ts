import { normalizeXWatches, defaultTiboResetWatch, type XWatch } from '@jarvis/contracts';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { defaultSettings, flattenSettings, validateSettingsPatch, xWatchlistStoreKey, XWatchlistConflict } from './settings.js';

const person: XWatch = { id: 'first', handle: '@Example', interest: 'Codex pricing changes', enabled: true, delivery: 'inbox' };

describe('global X settings', () => {
  it('requires a subject for both people and topics', () => {
    for (const change of [{ interest: '' }, { interest: 'anything interesting' }, { handle: '@' }, { enabled: 'true' }]) {
      expect(validateSettingsPatch({ xWatchlist: { watches: [{ ...person, ...change }] } })).toBeNull();
    }
    expect(validateSettingsPatch({ xWatchlist: { watches: [person, person] } })).toBeNull();
    expect(validateSettingsPatch({ xWatchlist: { watches: [] } })).toEqual({ xWatchlist: { watches: [] } });
  });

  it('bounds the daily X post cap, where zero keeps the stream closed', () => {
    expect(defaultSettings.global.xDailyPostCap).toBe(100);
    expect(validateSettingsPatch({ global: { xDailyPostCap: 0 } })).toEqual({ global: { xDailyPostCap: 0 } });
    for (const xDailyPostCap of [-1, 1001, 2.5, null]) expect(validateSettingsPatch({ global: { xDailyPostCap } })).toBeNull();
  });

  it('round trips person and topic choices and refuses stale edits through the owner API', async () => {
    const config = loadConfig({});
    const values: Record<string, string> = {};
    const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      settingsStore: {
        read: async () => ({ ...values }),
        write: async (patch, _appearance, expected) => {
          const prior = values[xWatchlistStoreKey] ?? JSON.stringify([defaultTiboResetWatch]);
          if (expected && JSON.stringify(expected) !== prior) throw new XWatchlistConflict();
          for (const { key, value } of flattenSettings(patch)) values[key] = value;
        },
        readXUsage: async () => [{ id: 'first', postReads: 1, estimatedUsd: 0.005 }],
      },
    });
    const headers = { authorization: 'Bearer a.b.c' };
    const get = (url: string) => app.inject({ method: 'GET', url, headers });
    const save = (watches: XWatch[], expectedXWatches: XWatch[]) => app.inject({
      method: 'PATCH', url: '/settings', headers, payload: { settings: { xWatchlist: { watches } }, expectedXWatches },
    });
    try {
      const plain = (await get('/settings')).json();
      expect(plain).not.toHaveProperty('watchPriorities');
      const defaults = plain.settings.xWatchlist.watches;
      expect(defaults).toEqual([defaultTiboResetWatch]);
      const url = '/settings?watchPriorities=1';
      const response = (await get(url)).json();
      expect(response.watchPriorities).toBe(1);
      const ranked = response.settings.xWatchlist.watches;
      expect(ranked).toEqual([{ ...defaultTiboResetWatch, priority: 'critical' }]);
      const edit = (watches: unknown, expectedXWatches?: unknown) => app.inject({
        method: 'PATCH', url, headers, payload: { settings: { xWatchlist: { watches } }, expectedXWatches },
      });
      const high = [{ ...ranked[0], priority: 'high' }];
      expect((await edit(high)).statusCode).toBe(400);
      expect((await edit(defaults, ranked)).statusCode).toBe(400);
      expect((await edit(high, defaults)).statusCode).toBe(400);
      expect((await save(high, defaults)).statusCode).toBe(400);
      const changed = (await edit(high, ranked)).json();
      expect(changed).not.toHaveProperty('watchPriorities');
      expect(changed.settings.xWatchlist.watches).toEqual(high);
      expect((await edit([], ranked)).statusCode).toBe(409);
      const old = (await get('/settings')).json().settings.xWatchlist.watches;
      expect(normalizeXWatches(old)).toEqual(defaults);
      const expanded = { ...old[0], interest: 'Codex resets and other launches' };
      const legacyEdit = await save([person, expanded], defaults);
      expect(normalizeXWatches(legacyEdit.json().settings.xWatchlist.watches)).toHaveLength(2);
      expect((await get(url)).json().settings.xWatchlist.watches).toEqual([
        { ...person, handle: 'example', priority: 'normal' }, { ...expanded, priority: 'high' },
      ]);
      expect((await save(defaults, legacyEdit.json().settings.xWatchlist.watches)).statusCode).toBe(200);
      const interest = Array.from({ length: 20 }, () => 'Codex pricing changes').join('\n');
      const topic: XWatch = { ...person, id: 'second', handle: null, interest, enabled: false, delivery: 'push' };
      expect((await save([person, topic], defaults)).statusCode).toBe(200);
      const saved = (await get('/settings')).json().settings.xWatchlist.watches;
      expect(saved).toEqual([{ ...person, handle: 'example' }, topic]);
      expect((await save([], defaults)).statusCode).toBe(409);
      expect((await app.inject({ method: 'GET', url: '/settings/x-usage' })).statusCode).toBe(401);
      expect((await get('/settings/x-usage')).json().watches).toEqual([{ id: 'first', postReads: 1, estimatedUsd: 0.005 }]);
      const cleared = await save([], saved);
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).not.toHaveProperty('watchPriorities');
      const empty = (await get('/settings')).json();
      expect(empty).not.toHaveProperty('watchPriorities');
      expect(empty.settings.xWatchlist.watches).toEqual([]);
      expect((await get(url)).json()).toMatchObject({ watchPriorities: 1, settings: { xWatchlist: { watches: [] } } });
      expect((await edit([], [])).json()).not.toHaveProperty('watchPriorities');
      expect((await app.inject({ method: 'GET', url })).json()).not.toHaveProperty('watchPriorities');
    } finally { await app.close(); }
  });
});
