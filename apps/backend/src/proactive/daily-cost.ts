import { dayKey, localTimeLabel } from './time.js';

interface ReportOptions {
  subscription: string;
  group: string;
  token(signal: AbortSignal): Promise<string>;
  deliver(day: string, report: { text: string; subscriptionSummary: string }, signal: AbortSignal): Promise<void>;
  warn(): void;
  now?: () => Date;
  fetcher?: typeof fetch;
}

interface QueryResult {
  properties?: { columns?: { name: string }[]; rows?: unknown[][]; nextLink?: string | null };
}

export function queryAzureActualCost(
  scope: string, from: string, to: string, token: string, fetcher: typeof fetch, signal: AbortSignal,
  granularity: 'None' | 'Daily' = 'None', filter?: Record<string, unknown>,
) {
  return fetcher('https://management.azure.com' + scope +
    '/providers/Microsoft.CostManagement/query?api-version=2025-03-01', {
    method: 'POST', redirect: 'error', signal,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'ActualCost', timeframe: 'Custom',
      timePeriod: { from, to },
      dataset: { granularity, ...(filter && Object.keys(filter).length ? { filter } : {}), aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } } },
    }),
  });
}

async function queryCost(scope: string, from: string, to: string, token: string, fetcher: typeof fetch, signal: AbortSignal) {
  const response = await queryAzureActualCost(scope, from, to, token, fetcher, signal);
  if (response.status === 401 || response.status === 403) return 'Billing access unavailable';
  if (response.status === 204) return 'No billing data posted yet';
  if (!response.ok) throw new Error('Billing query failed: ' + response.status);
  const data = (await response.json() as QueryResult).properties;
  if (!data || !Array.isArray(data.rows) || data.nextLink) throw new Error('Incomplete billing response');
  if (!data.rows.length) return 'No billing data posted yet';
  const amount = data.columns?.findIndex(c => /^(PreTaxCost|Cost|totalCost|CostInBillingCurrency)$/iu.test(c.name)) ?? -1;
  const currency = data.columns?.findIndex(c => c.name.toLowerCase() === 'currency') ?? -1;
  return data.rows.map(row => {
    const value = row[amount];
    const unit = row[currency];
    if (typeof value !== 'number' || !Number.isFinite(value) || typeof unit !== 'string' || !/^[A-Z]{3}$/u.test(unit)) {
      throw new Error('Missing billing amount or currency');
    }
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency: unit, currencyDisplay: 'code' }).format(value);
  }).join(', ');
}

export function createDailyCostReport(options: ReportOptions) {
  const scope = '/subscriptions/' + encodeURIComponent(options.subscription);
  const scopes = [scope, scope + '/resourceGroups/' + encodeURIComponent(options.group)];
  const controller = new AbortController();
  let delivered: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<void> | undefined;
  async function run() {
    const now = options.now?.() ?? new Date();
    const today = dayKey(now);
    const local = localTimeLabel(now);
    if (delivered === today || local < '09:00' || local >= '22:00' || controller.signal.aborted) return;
    const monthStart = today.slice(0, 7) + '-01T00:00:00Z';
    const asOf = now.toISOString();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    const token = await options.token(signal);
    const results = await Promise.allSettled(scopes.map(s => queryCost(s, monthStart, asOf, token, options.fetcher ?? fetch, signal)));
    // Retry transient billing failures through the morning. After noon, send the available scopes.
    if (local < '12:00' && results.some(result => result.status === 'rejected')) throw new Error('Retry billing query');
    const [subscription, group] = results.map(result => result.status === 'fulfilled' ? result.value : 'Billing temporarily unavailable');
    const month = new Intl.DateTimeFormat('en-GB', { month: 'long', timeZone: 'Europe/Copenhagen' }).format(now);
    const period = month + ' so far';
    await options.deliver(today, {
      text: ['Azure costs · ' + period, 'Subscription: ' + subscription, options.group + ': ' + group].join('\n'),
      subscriptionSummary: subscription + ' · ' + period,
    }, controller.signal);
    delivered = today;
  }
  function tick(): Promise<void> {
    pending ??= run().catch(() => { if (!controller.signal.aborted) options.warn(); }).finally(() => { pending = undefined; });
    return pending;
  }
  return {
    tick,
    start() {
      if (timer) return;
      void tick();
      timer = setInterval(() => { void tick(); }, 5 * 60_000);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      controller.abort();
      await pending;
    },
  };
}
