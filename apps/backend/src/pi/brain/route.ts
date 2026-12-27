import type { SettingsStore } from '../../core/settings.js';

/** Which path PI's judgment runs on: the legacy hosted agent, or direct inference on PI's own model. */
export const BRAIN_ROUTE_KEY = 'pi.brain_route.v1';
export const BRAIN_ROUTES = ['legacy', 'direct'] as const;
export type BrainRoute = (typeof BRAIN_ROUTES)[number];

/** The route a run started on. A run keeps it: a switch or rollback ends the run's authority, it never moves the run. */
export interface BrainRoutePin { readonly route: BrainRoute; readonly epoch: number }

/** The stored route. While a switch drains it is paused: no new claims, and work in flight keeps the outgoing pin. */
export interface BrainRouteRecord extends BrainRoutePin { readonly paused?: true }

export type BrainRouteBlock = 'route_unreadable' | 'route_paused' | 'route_unsupported';

export interface BrainRouteGate {
  /** The route new work runs on, or why none may run. A blocked route claims nothing. */
  claimable(): Promise<{ readonly pin: BrainRoutePin } | { readonly blocked: BrainRouteBlock }>;
  /** True while a run's route is still the active one, at the same epoch. Rejects when the stored route cannot be read. */
  holds(pin: BrainRoutePin): Promise<boolean>;
}

const LEGACY: BrainRoutePin = Object.freeze({ route: 'legacy', epoch: 0 });

/** For a brain without route storage: always the legacy route, never a read. */
export const legacyRouteGate: BrainRouteGate = {
  claimable: async () => ({ pin: LEGACY }),
  holds: async () => true,
};

/** An absent value is the legacy route. A value that does not parse says nothing, so nothing may run on it. */
export function parseBrainRoute(stored: string | undefined): BrainRouteRecord | undefined {
  if (stored === undefined) return LEGACY;
  try {
    const value = (JSON.parse(stored) ?? {}) as { route?: unknown; from?: unknown; epoch?: unknown };
    const paused = value.route === 'paused';
    const route = paused ? value.from : value.route;
    const { epoch } = value;
    if (!BRAIN_ROUTES.includes(route as BrainRoute) || !Number.isSafeInteger(epoch) || (epoch as number) < 0) return undefined;
    return { route: route as BrainRoute, epoch: epoch as number, ...(paused ? { paused: true as const } : {}) };
  } catch { return undefined; }
}

export async function readBrainRoute(
  store: Pick<SettingsStore, 'readInternal'> | null | undefined,
): Promise<BrainRouteRecord | undefined> {
  if (!store?.readInternal) return LEGACY;
  try { return parseBrainRoute(await store.readInternal(BRAIN_ROUTE_KEY)); } catch { return undefined; }
}

/** `supported` names the routes this build can run. A worker never claims work for a route it cannot enforce. */
export function createBrainRouteGate(
  store: Pick<SettingsStore, 'readInternal'> | undefined,
  supported: readonly BrainRoute[],
): BrainRouteGate {
  return {
    async claimable() {
      const record = await readBrainRoute(store);
      if (!record) return { blocked: 'route_unreadable' };
      if (record.paused) return { blocked: 'route_paused' };
      return supported.includes(record.route)
        ? { pin: { route: record.route, epoch: record.epoch } }
        : { blocked: 'route_unsupported' };
    },
    async holds(pin) {
      // A pause keeps the outgoing route and epoch, so work already claimed finishes before the switch.
      // A read that fails rejects: unlike a stored route that differs, it says nothing about whether the route moved.
      const current = store?.readInternal ? parseBrainRoute(await store.readInternal(BRAIN_ROUTE_KEY)) : LEGACY;
      return current?.route === pin.route && current.epoch === pin.epoch;
    },
  };
}
