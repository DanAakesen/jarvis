import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { fallbackModelCatalogue } from './model-catalog.js';
import { defaultSettings, flattenSettings, readSettings, settingsFieldsForCatalogue, validateSettingsPatch } from './settings.js';

it('returns current settings without writing when an installed client saves only retired research preferences', async () => {
  const config = loadConfig({});
  const write = vi.fn(async () => {});
  const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    settingsStore: { read: async () => ({ 'appearance.theme': '"dark"' }), write },
  });
  const headers = { authorization: 'Bearer a.b.c' };
  try {
    const current = (await app.inject({ url: '/settings', headers })).json().settings;
    expect(current.appearance.theme).toBe('dark');
    const saved = await app.inject({ method: 'PATCH', url: '/settings', headers,
      payload: { settings: { research: { depth: 'deep' } } } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings).toEqual(current);
    expect(write).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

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
      appearance: { theme: 'system' },
      effective: { 'app-icon': 'orange', accent: '#FFB45C', 'accent-secondary': '#5F9FF9', 'surface-sleep': null,
        gradient: 85, frost: 60, glass: 48, radius: 24, density: 'cosy', 'background-motion': true, 'opening-screen': true,
        themes: [], 'theme-id': null },
      options: {
        orbPresets: [
          { id: 'orange', label: 'Orange', primary: '#FFB45C', secondary: '#5F9FF9' },
          { id: 'red', label: 'Red', primary: '#F66E5D', secondary: '#5F9FF9' },
          { id: 'teal', label: 'Teal', primary: '#14CBA5', secondary: '#F0B24F' },
          { id: 'blue', label: 'Blue', primary: '#629DFD', secondary: '#FFB45C' },
        ],
        builtInThemeAccents: {
          orange: { accent: '#FFB45C', 'accent-secondary': '#5F9FF9' },
          red: { accent: '#F66E5D', 'accent-secondary': '#5F9FF9' },
          teal: { accent: '#14CBA5', 'accent-secondary': '#F0B24F' },
          blue: { accent: '#629DFD', 'accent-secondary': '#FFB45C' },
        },
        fields: {
          glass: { minimum: 0, maximum: 100 },
          'app-icon': { enum: ['orange', 'red', 'teal', 'blue', 'violet'] },
          density: { enum: ['compact', 'cosy', 'standard', 'spacious', 'comfortable'] },
        },
        registry: {
          glass: { group: 'basic', default: 48, schema: { minimum: 0, maximum: 100 } },
          radius: { group: 'advanced', label: { en: 'Corner radius' }, default: 24, schema: { minimum: 0, maximum: 48 } },
          density: { group: 'advanced', default: 'cosy', schema: { enum: ['compact', 'cosy', 'standard', 'spacious', 'comfortable'] } },
        } },
    });
    expect(first.json().options.orbPresets.map((preset: { id: string }) => preset.id)).toEqual(['orange', 'red', 'teal', 'blue']);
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

describe('saved themes, theme-id, blue/violet compatibility, and four-step density', () => {
  const validThemes = [
    { id: 'sunset_1', name: '  Warm Sunset  ', values: { accent: '#FFB45C', 'accent-secondary': '#5F9FF9', 'card-glow': 'custom', 'card-glow-color': null, gradient: 85, frost: 60, glass: 48, glow: 0.7, radius: 24, background: 'living-aurora', 'app-icon': 'blue' } },
    { id: 'blue', name: 'My Blue', values: { accent: '#629DFD', 'app-icon': 'violet' } },
  ];

  it('validates appearance.themes entries, trims names, and enforces forbidden keys, limits, and case-insensitive uniqueness', () => {
    expect(validateSettingsPatch({ appearance: { themes: validThemes } })).toEqual({
      appearance: {
        themes: [
          { ...validThemes[0]!, name: 'Warm Sunset' },
          validThemes[1]!,
        ],
      },
    });
    // Behaviour keys, per-card surface tint keys, and theme-management keys are rejected inside theme values.
    for (const forbidden of [
      { theme: 'dark' }, { motion: 'calm' }, { density: 'cosy' }, { 'opening-screen': false },
      { 'background-motion': false }, { 'surface-tint': '#102030' }, { 'surface-card': '#102030' },
      { themes: [] }, { 'theme-id': 'blue' }, { unknown: true },
    ]) {
      expect(validateSettingsPatch({ appearance: { themes: [{ id: 'bad', name: 'Bad', values: forbidden }] } })).toBeNull();
    }
    // Too many entries (25 > 24).
    const tooMany = Array.from({ length: 25 }, (_, i) => ({ id: `t_${i}`, name: `Theme ${i}`, values: {} }));
    expect(validateSettingsPatch({ appearance: { themes: tooMany } })).toBeNull();
    // Duplicate id (exact and differing only by case).
    for (const pair of [['dup', 'dup'], ['Teal', 'teal']]) {
      expect(validateSettingsPatch({ appearance: { themes: [
        { id: pair[0]!, name: 'First', values: {} },
        { id: pair[1]!, name: 'Second', values: {} },
      ] } })).toBeNull();
    }
    // Invalid name (blank after trim, control char, > 40 chars) and invalid id.
    for (const bad of [
      { id: 'ok', name: '   ', values: {} },
      { id: 'ok', name: 'Line1\nLine2', values: {} },
      { id: 'ok', name: 'a'.repeat(41), values: {} },
      { id: 'bad id!', name: 'Bad Id', values: {} },
      { id: 'ok', name: 'Bad Value', values: { gradient: null } },
    ]) {
      expect(validateSettingsPatch({ appearance: { themes: [bad] } })).toBeNull();
    }
    // Catalogue passes maxItems and items through for appearance.themes.
    const themesField = settingsFieldsForCatalogue(fallbackModelCatalogue(), defaultSettings)
      .find(field => field.path === 'appearance.themes');
    expect(themesField).toMatchObject({ type: 'array', maxItems: 24, items: { type: 'object' } });
  });

  it('validates theme-id against resulting themes, clears removed selected theme, and does not copy values into flat keys', async () => {
    const values: Record<string, string> = {};
    const config = loadConfig({});
    const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      settingsStore: {
        read: async () => ({ ...values }),
        write: async (patch) => {
          for (const { key, value } of flattenSettings(patch)) values[key] = value;
        },
      },
    });
    const headers = { authorization: 'Bearer a.b.c' };
    const save = (appearance: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: '/settings', headers, payload: { settings: { appearance } } });
    try {
      // Unknown theme-id rejected; violet is not a built-in theme-id.
      expect((await save({ 'theme-id': 'missing' })).statusCode).toBe(400);
      expect((await save({ 'theme-id': 'violet' })).statusCode).toBe(400);
      // Coercion guard rejects invalid nested types before AJV coerces them.
      expect((await save({ themes: [{ id: 123, name: 'Bad', values: { gradient: null } }] })).statusCode).toBe(400);
      // Creating and selecting a custom theme in the same save trims its name without copying values into flat keys.
      const created = await save({ themes: validThemes, 'theme-id': 'sunset_1' });
      expect(created.statusCode).toBe(200);
      expect(created.json().settings.appearance.themes[0].name).toBe('Warm Sunset');
      expect(created.json().settings.appearance['theme-id']).toBe('sunset_1');
      expect(created.json().settings.appearance.accent).toBeUndefined();
      // Built-in theme-id matches case-insensitively and stores the id as given.
      const caseBuiltIn = await save({ 'theme-id': 'Teal' });
      expect(caseBuiltIn.statusCode).toBe(200);
      expect(caseBuiltIn.json().settings.appearance['theme-id']).toBe('Teal');
      expect((await save({ 'theme-id': 'sunset_1' })).statusCode).toBe(200);
      // Removing the selected custom theme while still specifying it in the same save is rejected.
      expect((await save({ themes: [validThemes[1]!], 'theme-id': 'sunset_1' })).statusCode).toBe(400);
      // Removing the selected custom theme without setting theme-id clears theme-id to null in that same save.
      const removed = await save({ themes: [validThemes[1]!] });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().settings.appearance['theme-id']).toBeNull();
      const snapshot = await app.inject({ method: 'GET', url: '/settings/appearance', headers });
      expect(snapshot.json().effective['theme-id']).toBeNull();
      // Built-in theme-id stays selected even if its edited entry is removed from themes.
      expect((await save({ 'theme-id': 'blue' })).statusCode).toBe(200);
      const reverted = await save({ themes: [] });
      expect(reverted.statusCode).toBe(200);
      expect(reverted.json().settings.appearance['theme-id']).toBe('blue');
    } finally { await app.close(); }
  });

  it('accepts blue and legacy violet for app-icon without rewriting stored violet, and accepts all density steps', async () => {
    for (const icon of ['blue', 'violet']) {
      const saved = Object.fromEntries(flattenSettings({ appearance: { 'app-icon': icon as 'blue' | 'violet' } }).map(({ key, value }) => [key, value]));
      const read = await readSettings({ read: async () => saved, write: async () => {} });
      expect(read.appearance['app-icon']).toBe(icon);
    }
    for (const density of ['compact', 'cosy', 'standard', 'spacious', 'comfortable'] as const) {
      expect(validateSettingsPatch({ appearance: { density } })).toEqual({ appearance: { density } });
      const saved = Object.fromEntries(flattenSettings({ appearance: { density } }).map(({ key, value }) => [key, value]));
      const read = await readSettings({ read: async () => saved, write: async () => {} });
      expect(read.appearance.density).toBe(density);
    }
    expect(validateSettingsPatch({ appearance: { density: 'wide' } })).toBeNull();
  });
});
