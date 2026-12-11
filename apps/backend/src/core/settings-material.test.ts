import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { flattenSettings, readSettings, validateSettingsPatch } from './settings.js';

describe('native surface appearance', () => {
  it('round-trips independent percentages without replacing existing colours', async () => {
    const appearance = { gradient: 0, frost: 100, glass: 42 };
    const patch = { appearance };
    expect(validateSettingsPatch(patch)).toEqual(patch);
    const saved = Object.fromEntries(flattenSettings(patch).map(({ key, value }) => [key, value]));
    saved['appearance.accent'] = JSON.stringify('#ffb45c');
    const settings = await readSettings({ read: async () => saved, write: async () => {} });
    expect(settings.appearance).toMatchObject({ ...appearance, accent: '#ffb45c' });
  });

  it('stores the glow source independently of the custom colour and palette', async () => {
    const appearance = { 'card-glow': 'custom', 'card-glow-color': '#BA55CC' } as const;
    const patch = { appearance };
    expect(validateSettingsPatch(patch)).toEqual(patch);
    const values = Object.fromEntries(flattenSettings(patch).map(({ key, value }) => [key, value]));
    const saved = await readSettings({ read: async () => values, write: async () => {} });
    expect(saved.appearance).toMatchObject(appearance);
    for (const source of ['primary', 'secondary']) {
      expect(validateSettingsPatch({ appearance: { 'card-glow': source } })).toBeTruthy();
    }
    expect(validateSettingsPatch({ appearance: { 'card-glow': 'auto' } })).toBeNull();
    expect(validateSettingsPatch({ appearance: { 'card-glow-color': 'red' } })).toBeNull();
  });

  it.each(['light', 'dark', 'system'])('preserves %s display mode when the orb accent changes', async (theme) => {
    const values: Record<string, string> = { 'appearance.theme': JSON.stringify(theme) };
    for (const { key, value } of flattenSettings({ appearance: { accent: '#F54253' } })) {
      values[key] = value;
    }
    const saved = await readSettings({ read: async () => values, write: async () => {} });
    expect(saved.appearance).toMatchObject({ theme, accent: '#F54253' });
  });

  it('rejects invalid percentages for each slider', () => {
    for (const key of ['gradient', 'frost', 'glass']) {
      for (const value of [-1, 101, 10.5, '30', null]) {
        expect(validateSettingsPatch({ appearance: { [key]: value } })).toBeNull();
      }
    }
  });
});

it('shares appearance through the owner API, preserves concurrent edits, and revalidates the desktop snapshot', async () => {
  const values: Record<string, string> = {};
  const config = loadConfig({});
  const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    settingsStore: {
      read: async () => ({ ...values }),
      write: async (patch, initial) => {
        for (const { key, value } of flattenSettings({ appearance: initial ?? {} })) values[key] ??= value;
        for (const { key, value } of flattenSettings(patch)) values[key] = value;
      },
    },
  });
  const headers = { authorization: 'Bearer a.b.c' };
  const path = '/settings/appearance';
  const refresh = (etag?: string) => app.inject({ method: 'GET', url: path, headers: { ...headers, ...(etag ? { 'if-none-match': etag } : {}) } });
  const save = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: '/settings', headers, payload });
  try {
    expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401);
    const first = await refresh();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      appearance: { theme: 'light' },
      effective: { 'app-icon': 'orange', accent: '#FFB45C', 'accent-secondary': '#52DCFA', 'surface-sleep': null,
        gradient: 50, frost: 20, glass: 65, 'background-motion': true, 'opening-screen': true },
      options: { orbPresets: expect.arrayContaining([{ id: 'teal', label: 'Teal', primary: '#14CBA5' }]),
        fields: { glass: { minimum: 0, maximum: 100 }, 'app-icon': { enum: ['orange', 'red', 'teal', 'violet'] } },
        registry: {
          glass: { group: 'basic', default: 65, schema: { minimum: 0, maximum: 100 } },
          radius: { group: 'advanced', label: { en: 'Corner radius' }, default: 18, schema: { minimum: 0, maximum: 48 } },
        } },
    });
    expect(first.json().appearance).not.toHaveProperty('opening-screen');
    const before = String(first.headers.etag);
    expect((await refresh(before)).statusCode).toBe(304);
    const writes = await Promise.all([
      save({ settings: { appearance: { 'app-icon': 'red', 'surface-sleep': '#122334' } } }),
      save({ initializeAppearance: { 'opening-screen': false, 'app-icon': 'violet' } }),
      save({ settings: { appearance: { 'background-motion': false } } }),
    ]);
    expect(writes.map(r => [r.statusCode, r.json().error])).toEqual(Array(3).fill([200, undefined]));
    const edited = await refresh(before);
    expect(edited.statusCode).toBe(200);
    expect(edited.headers.etag).not.toBe(before);
    expect(edited.json().appearance).toMatchObject({ 'opening-screen': false, 'app-icon': 'red', 'background-motion': false, 'surface-sleep': '#122334' });
    expect((await save({ settings: { appearance: { 'surface-sleep': null } } })).statusCode).toBe(200);
    expect((await refresh()).json().effective['surface-sleep']).toBeNull();
    for (const invalid of [{ 'app-icon': 'missing' }, { 'opening-screen': 'false' }, { unexpected: true }]) {
      expect((await save({ initializeAppearance: invalid })).statusCode).toBe(400);
    }
    expect((await save({ settings: { appearance: { 'background-motion': 'yes' } } })).statusCode).toBe(400);
  } finally { await app.close(); }
});
