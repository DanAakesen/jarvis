import { afterEach, describe, expect, it, vi } from 'vitest';
import { factoryColorDefaults, factoryColorKeys } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { flattenSettings } from './settings.js';

const config = loadConfig({});
const owner = { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
const headers = { authorization: 'Bearer a.b.c' };
const apps: ReturnType<typeof buildApp>[] = [];

afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

/** Two devices are two requests to one backend over one store, which is all either of them shares. */
function world(stored: Record<string, string> = {}, options: { failWrite?: boolean } = {}) {
  const values = { ...stored };
  const onFactoryColoursChanged = vi.fn();
  const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
    auth: async () => owner,
    toolCallStore: { record: async () => {} },
    settingsStore: {
      read: async () => ({ ...values }),
      write: async (patch, initial) => {
        if (options.failWrite) throw new Error('write failed');
        for (const { key, value } of flattenSettings({ appearance: initial ?? {} })) values[key] ??= value;
        for (const { key, value } of flattenSettings(patch)) values[key] = value;
      },
    },
    onFactoryColoursChanged,
  });
  apps.push(app);
  return {
    values,
    onFactoryColoursChanged,
    save: (appearance: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: '/settings', headers, payload: { settings: { appearance } } }),
    read: async () => (await app.inject({ method: 'GET', url: '/settings/appearance', headers })).json() as {
      appearance: Record<string, unknown>;
      effective: Record<string, unknown>;
      options: { fields: Record<string, unknown> };
    },
    tool: async (name: 'set_theme' | 'update_settings', payload: unknown) => (await app.inject({
      method: 'POST', url: `/tools/${name}`, payload, headers: { ...headers, 'x-jarvis-message-id': '101' },
    })).json() as { outcome: string },
  };
}

const factory = (profile: Record<string, unknown>) =>
  Object.fromEntries(factoryColorKeys.map((key) => [key, profile[key]]));
const nulls = Object.fromEntries(factoryColorKeys.map((key) => [key, null]));

describe('shared Factory colours', () => {
  it('gives a profile saved before this change the defaults, and never acts on a read', async () => {
    const shared = world({ 'appearance.theme': JSON.stringify('dark'), 'appearance.accent': JSON.stringify('#123456') });
    const profile = await shared.read();
    expect(factory(profile.effective)).toEqual(factoryColorDefaults);
    expect(factory(profile.appearance)).toEqual(Object.fromEntries(factoryColorKeys.map((key) => [key, undefined])));
    expect(Object.keys(profile.options.fields)).toEqual(expect.arrayContaining([...factoryColorKeys]));
    expect(profile.effective.accent).toBe('#123456');
    expect(shared.onFactoryColoursChanged).not.toHaveBeenCalled();
    expect(Object.keys(shared.values)).toEqual(['appearance.theme', 'appearance.accent']);
  });

  it.each(['first', 'second'])('keeps what each device queued offline when the %s device reconnects last', async (last) => {
    const shared = world();
    const first = { 'factory-test': '#112233' };
    const second = { 'factory-decision': '#445566', accent: '#778899' };
    for (const queued of last === 'first' ? [second, first] : [first, second]) {
      expect((await shared.save(queued)).statusCode).toBe(200);
    }
    expect((await shared.read()).effective).toMatchObject({
      ...factoryColorDefaults, ...first, ...second,
    });
  });

  it('resets only the five Factory colours, in either order against another device', async () => {
    const shared = world();
    await shared.save({ accent: '#778899', 'surface-tint': '#101010', ...factoryColorDefaults, 'factory-test': '#112233', 'factory-done': '#000000' });
    expect((await shared.save(nulls)).statusCode).toBe(200);
    const reset = await shared.read();
    expect(factory(reset.effective)).toEqual(factoryColorDefaults);
    expect(factory(reset.appearance)).toEqual(Object.fromEntries(factoryColorKeys.map((key) => [key, undefined])));
    expect(reset.effective).toMatchObject({ accent: '#778899', 'surface-tint': '#101010' });

    await shared.save({ 'factory-queued': '#abcdef' });
    expect(factory((await shared.read()).effective)).toEqual({ ...factoryColorDefaults, 'factory-queued': '#abcdef' });
  });

  it('leaves the colours alone when anything else changes, including a theme reset', async () => {
    const shared = world({ 'appearance.factory-working': JSON.stringify('#010203') });
    expect((await shared.save({ accent: '#778899', theme: 'light' })).statusCode).toBe(200);
    expect((await shared.tool('set_theme', { tokens: { reset: true } })).outcome).toBe('ok');
    expect((await shared.read()).effective['factory-working']).toBe('#010203');
    expect(shared.onFactoryColoursChanged).not.toHaveBeenCalled();
    // A done colour has no GitHub label.
    await shared.save({ 'factory-done': '#040506' });
    expect(shared.onFactoryColoursChanged).not.toHaveBeenCalled();
  });

  it('announces a saved labelled colour from Settings and from Jarvis, and its reset', async () => {
    const shared = world();
    await shared.save({ 'factory-test': '#112233' });
    expect((await shared.tool('set_theme', { tokens: { 'factory-queued': '#223344' } })).outcome).toBe('ok');
    expect((await shared.tool('update_settings', { settings: { appearance: { 'factory-decision': null } } })).outcome).toBe('ok');
    expect(shared.onFactoryColoursChanged).toHaveBeenCalledTimes(3);
    expect(factory((await shared.read()).effective)).toEqual({
      ...factoryColorDefaults, 'factory-test': '#112233', 'factory-queued': '#223344',
    });
  });

  it('saves and announces nothing for a value that is not #RRGGBB or a save that fails', async () => {
    const shared = world();
    for (const bad of ['red', '#12345', '#1234567', 17, '']) {
      expect((await shared.save({ 'factory-test': bad, 'factory-queued': '#223344' })).statusCode).toBe(400);
    }
    expect(shared.values).toEqual({});
    expect(shared.onFactoryColoursChanged).not.toHaveBeenCalled();

    const failing = world({}, { failWrite: true });
    expect((await failing.save({ 'factory-test': '#112233' })).statusCode).toBeGreaterThanOrEqual(500);
    expect(failing.onFactoryColoursChanged).not.toHaveBeenCalled();
  });
});
