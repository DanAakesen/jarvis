import { describe, expect, it } from 'vitest';
import { createBrainRouteGate } from './route.js';

const gate = (read: () => Promise<string | undefined>) => createBrainRouteGate({ readInternal: read }, ['legacy']);

describe('the brain route', () => {
  it('runs legacy while nothing is stored and blocks what it cannot read or run', async () => {
    await expect(gate(async () => undefined).claimable()).resolves.toEqual({ pin: { route: 'legacy', epoch: 0 } });
    await expect(createBrainRouteGate(undefined, ['legacy']).claimable()).resolves.toEqual({ pin: { route: 'legacy', epoch: 0 } });
    for (const stored of ['', 'null', '{"route":"other","epoch":1}', '{"route":"legacy","epoch":-1}', '{"route":"legacy"}']) {
      await expect(gate(async () => stored).claimable(), stored).resolves.toEqual({ blocked: 'route_unreadable' });
    }
    await expect(gate(async () => { throw new Error('offline'); }).claimable()).resolves.toEqual({ blocked: 'route_unreadable' });
    await expect(gate(async () => '{"route":"direct","epoch":1}').claimable()).resolves.toEqual({ blocked: 'route_unsupported' });
  });

  it('holds a run only while its own route and epoch are still active', async () => {
    let stored: string | undefined = '{"route":"legacy","epoch":2}';
    const route = gate(async () => stored);
    const pin = { route: 'legacy', epoch: 2 } as const;
    await expect(route.holds(pin)).resolves.toBe(true);
    stored = '{"route":"legacy","epoch":3}';
    await expect(route.holds(pin)).resolves.toBe(false);
    stored = 'not json';
    await expect(route.holds(pin)).resolves.toBe(false);
  });

  it('says nothing either way when the stored route cannot be read', async () => {
    const route = gate(async () => { throw new Error('offline'); });
    await expect(route.holds({ route: 'legacy', epoch: 0 })).rejects.toThrow('offline');
  });
});
