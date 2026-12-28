import { z } from 'zod';
import { addDays, azureAccessDomain, usagePeriodDays, type AzureUsagePeriod } from './azure-cost.js';
import { costDependency, type UsageHistory } from './usage-cache.js';

/** Bound to the authenticated owner by the SQL adapter. No access tokens, raw responses or errors. */
export interface AzureUsageStore {
  claim(scope: string, part: string, signal: AbortSignal): Promise<(() => Promise<void>) | undefined>;
  revocations(signal: AbortSignal): Promise<{ scope: string; part: string; at: number }[]>;
  read(scope: string, part: string, signal?: AbortSignal): Promise<{ version: number; payload: string | null } | undefined>;
  write(scope: string, part: string, version: number, payload: string | null): Promise<void>;
}

const date = z.iso.date();
const currency = z.string().regex(/^[A-Z]{3}$/u);
const range = { from: date, to: date, currency: currency.nullable(), billedThrough: date.nullable() };
const pairs = z.array(z.tuple([z.string(), z.int()])).transform(rows => new Map(rows));
const schemas = {
  bill: z.object({
    ...range, days: z.int().min(1).max(90), total: z.number(), previous: z.null(), previousAvailable: z.literal(false),
    groups: z.array(z.object({ name: z.string(), cost: z.number(), previousCost: z.literal(0) })).max(50),
    groupCount: z.int().nonnegative(), groupKeys: z.array(z.string()).max(50), series: z.array(z.string()).max(6),
    daily: z.array(z.object({ date, complete: z.boolean(), total: z.number(), costs: z.array(z.number()) })).max(90),
    // Optional: snapshots saved before exact days were kept must still restore.
    dailyMicros: z.array(z.int()).max(90).optional(),
  }).refine(bill => bill.groupKeys.length === bill.groups.length && bill.daily.length === bill.days &&
    (!bill.dailyMicros || bill.dailyMicros.length === bill.days) &&
    bill.daily.at(-1)?.date === bill.to && bill.daily.every((d, i) =>
      d.date === addDays(bill.from, i) && d.costs.length === bill.series.length)),
  subscription: z.object({ ...range, partial: z.boolean(), delayed: z.boolean(), total: z.number() }),
  detail: z.object({ ...range, daily: pairs, categories: z.array(z.object({
    key: z.enum(['infrastructure', 'models', 'voice', 'factory', 'shared', 'unclassified']), cost: z.number(),
  })).length(6), liveMeters: z.object({ total: z.number(), standby: z.number() }).nullable().optional() }),
  previous: z.object({ from: date, to: date, currency: currency.nullable(), total: z.number(), costs: pairs }),
  budget: z.object({
    month: z.string(), currency, amount: z.number().positive(), spent: z.number(), billedThrough: date.nullable(),
    alertPercents: z.array(z.number()), alert: z.enum(['none', 'threshold_reached', 'over_budget', 'forecast_over']),
    forecast: z.union([z.object({ status: z.literal('ok'), total: z.number(), reachedOn: date.nullable() }),
      z.object({ status: z.enum(['unavailable', 'not_connected']), reason: z.string() })]),
  }),
};

const envelope = z.object({
  dependency: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  slot: z.string(), scope: z.string(), day: date, at: z.int().positive(), currency: currency.nullable(), value: z.unknown(),
});

/** Dates are part of the validated envelope, not unbounded daily rows. Only an expanding month may reuse a shorter
 * range, always stale with the original dates. An equal-length rolling window or comparison must match exactly. */
export function createAzureUsageHistory(store: AzureUsageStore | undefined, timeZone: string,
  config: { billScope?: string; budgetResourceId?: string }): UsageHistory {
  const budgetGroup = config.budgetResourceId?.split(/\/providers\//iu)[0];
  const budgetDependency = budgetGroup ? azureAccessDomain('group', budgetGroup, timeZone) : undefined;
  function domain(key: string) {
    const kind = key.startsWith('budget:') ? 'budget' : key.startsWith('subscription:') ? 'subscription' : 'group';
    const id = kind === 'budget' ? config.budgetResourceId : config.billScope;
    return id ? azureAccessDomain(kind, id, timeZone) : '';
  }
  function address(key: string) {
    const split = key.lastIndexOf(':');
    const optional = key.startsWith('detail:') || key.startsWith('previous:');
    return { scope: domain(key), slot: key.slice(0, split), day: key.slice(split + 1), optional };
  }
  return {
    // An optional dimension or comparison can be unavailable even while Azure authorizes the main bill.
    domain(key) {
      const { scope, slot, optional } = address(key);
      return optional ? scope + ':' + slot : scope;
    },
    possibleDependency: key => key.startsWith('budget:') ? budgetDependency : undefined,
    async revocations(signal) {
      const rows = await store?.revocations(signal) ?? [];
      return rows.map(({ scope, part, at }) => ({ domain: part === 'denied' ? scope : scope + ':' + part, at }));
    },
    async claim(key, signal) {
      const { scope, slot } = address(key);
      if (!store || !scope) return null;
      return store.claim(scope, slot, signal);
    },
    async restore(key, signal) {
      const { scope, slot, day } = address(key);
      if (!scope) return;
      const row = await store?.read(scope, slot, signal);
      if (!row?.payload) return;
      const saved = envelope.parse(JSON.parse(row.payload));
      if (saved.scope !== scope || saved.slot !== slot || saved.day > day) return;
      const [part, period] = slot.split(':') as [keyof typeof schemas, AzureUsagePeriod];
      const value = schemas[part].parse(saved.value);
      if (value.currency !== saved.currency) return;
      let olderRange: boolean;
      if ('month' in value) {
        // A daily calculation needs a posted date. Only a Consumption reading can stand alone.
        if (value.billedThrough ? !budgetDependency || saved.dependency !== budgetDependency
          : saved.dependency || value.forecast.status !== 'unavailable') return;
        if (value.month !== day.slice(0, 7) || value.month !== saved.day.slice(0, 7) ||
            (value.billedThrough && (value.billedThrough.slice(0, 7) !== value.month || value.billedThrough > saved.day))) return;
        olderRange = saved.day !== day;
      } else {
        const original = usagePeriodDays(period, saved.day);
        const wanted = usagePeriodDays(period, day);
        const range = part === 'previous' ? original.previous : original;
        const target = part === 'previous' ? wanted.previous : wanted;
        if (value.from !== range.from || value.to !== range.to || value.from !== target.from) return;
        olderRange = value.to !== target.to;
        if (olderRange && (period !== 'current_month' || part === 'previous')) return;
        if ('billedThrough' in value && value.billedThrough &&
            (value.billedThrough < value.from || value.billedThrough > value.to)) return;
      }
      if (saved.dependency) Object.defineProperty(value, costDependency, { value: saved.dependency });
      return { value, at: saved.at, started: row.version, olderRange };
    },
    async save(key, { value, at }, started) {
      const { scope, slot, day } = address(key);
      if (!store || !scope || !('currency' in value)) return;
      const payload = JSON.stringify({ scope, slot, day, at, currency: value.currency, value,
        dependency: costDependency in value ? value[costDependency] : undefined },
        (_, item: unknown) => item instanceof Map ? [...item] : item);
      if (payload.length > 524_288) throw new Error('Azure usage snapshot too large');
      await store.write(scope, slot, started, payload);
    },
    async revoke(domain, at) {
      if (!domain) return;
      const [scope, ...slot] = domain.split(':');
      if (scope) await store?.write(scope, slot.join(':') || 'denied', at, null);
    },
  };
}
