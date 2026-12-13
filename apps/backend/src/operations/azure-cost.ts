import { UsageNotConnected } from './usage-cache.js';

// Azure Cost Management, shared by the daily cost push, the budget alert and the Usage routes (#2300).
const costApi = 'https://management.azure.com';
const costApiVersion = '2025-03-01';
const budgetApiVersion = '2019-10-01';
const maxResponseBytes = 2 * 1024 * 1024;
const maxPages = 10;
const costColumn = /^(PreTaxCost|Cost|totalCost|CostInBillingCurrency)$/iu;
const budgetResourceIdPattern = /^\/subscriptions\/[\da-f-]+\/resourceGroups\/[a-z\d._()-]+\/providers\/Microsoft\.Consumption\/budgets\/[a-z\d._()-]+$/iu;

function actualCostBody(from: string, to: string, granularity: 'None' | 'Daily', filter?: Record<string, unknown>, grouping?: string) {
  return JSON.stringify({
    type: 'ActualCost', timeframe: 'Custom',
    timePeriod: { from, to },
    dataset: {
      granularity, ...(filter && Object.keys(filter).length ? { filter } : {}),
      aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
      ...(grouping ? { grouping: [{ type: 'Dimension', name: grouping }] } : {}),
    },
  });
}

function costRequest(token: string, signal: AbortSignal, body: string): RequestInit {
  return {
    method: 'POST', redirect: 'error', signal,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body,
  };
}

export function queryAzureActualCost(
  scope: string, from: string, to: string, token: string, fetcher: typeof fetch, signal: AbortSignal,
  granularity: 'None' | 'Daily' = 'None', filter?: Record<string, unknown>, grouping?: string,
) {
  return fetcher(costApi + scope + '/providers/Microsoft.CostManagement/query?api-version=' + costApiVersion,
    costRequest(token, signal, actualCostBody(from, to, granularity, filter, grouping)));
}

export type AzureUsagePeriod = '7d' | '30d' | '90d' | 'current_month' | 'last_month';
export type AzureCostGrouping = 'service' | 'resource' | 'meter';
export const azureUsagePeriods: readonly AzureUsagePeriod[] = ['7d', '30d', '90d', 'current_month', 'last_month'];
export const azureCostGroupings: readonly AzureCostGrouping[] = ['service', 'resource', 'meter'];
const dimensions: Record<AzureCostGrouping, string> = { service: 'ServiceName', resource: 'ResourceId', meter: 'Meter' };
/** The daily chart stacks this many groups and folds the rest into "Other". */
const seriesLimit = 5;
const groupLimit = 50;

export interface AzureBill {
  /** ISO 4217 billing currency as Azure reports it; null when the period has no cost rows. */
  currency: string | null;
  from: string;
  to: string;
  days: number;
  /** The latest UTC usage day Azure has posted cost for in the period. */
  billedThrough: string | null;
  total: number;
  previous: { from: string; to: string; total: number };
  groups: { name: string; cost: number; previousCost: number }[];
  groupCount: number;
  series: string[];
  daily: { date: string; complete: boolean; total: number; costs: number[] }[];
}

export type AzureBudgetAlert = 'none' | 'forecast_over' | 'threshold_reached' | 'over_budget';

export interface AzureBudget {
  month: string;
  currency: string;
  amount: number;
  spent: number;
  billedThrough: string | null;
  alertPercents: number[];
  alert: AzureBudgetAlert;
  forecast: { status: 'ok'; total: number; reachedOn: string | null } |
    { status: 'not_connected' | 'unavailable'; reason: string };
}

export interface AzureCostReaderOptions {
  /** Resource group scope `/subscriptions/{id}/resourceGroups/{name}`, or undefined when billing is not configured. */
  billScope?: string;
  budgetResourceId?: string;
  timeZone: string;
  getToken(signal: AbortSignal): Promise<string>;
  fetcher?: typeof fetch;
}

export interface AzureCostReader {
  bill(period: AzureUsagePeriod, grouping: AzureCostGrouping, now: Date, signal: AbortSignal): Promise<AzureBill>;
  budget(now: Date, signal: AbortSignal): Promise<AzureBudget>;
}

// Money is summed in millionths of the currency unit so float noise never reaches the totals.
const micro = (value: number) => Math.round(value * 1_000_000);
const money = (value: number) => Math.round(value / 100) / 10_000;

export function localDay(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

export function addDays(day: string, days: number): string {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const dayCount = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
const monthEnd = (day: string) => addDays(addDays(day.slice(0, 7) + '-01', 32).slice(0, 7) + '-01', -1);

/** Calendar days in the owner's time zone; the previous period is the same number of days just before. */
export function usagePeriodDays(period: AzureUsagePeriod, today: string) {
  let from: string;
  let to = today;
  if (period === 'current_month') from = today.slice(0, 7) + '-01';
  else if (period === 'last_month') {
    to = addDays(today.slice(0, 7) + '-01', -1);
    from = to.slice(0, 7) + '-01';
  } else from = addDays(today, 1 - Number(period.slice(0, -1)));
  const days = dayCount(from, to);
  return { from, to, days, previous: { from: addDays(from, -days), to: addDays(from, -1) } };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function readCappedJson(response: Response, maxBytes = maxResponseBytes): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Response too large');
  }
  if (!response.body) throw new Error('Empty response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Response too large');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new Error('Invalid JSON response'); }
}

const costAccessReason = 'Jarvis’s Azure identity may not read cost data here (it needs the Cost Management Reader role).';

async function refuseUnreadable(response: Response, forbidden: string, missing: string) {
  if (response.ok && !response.redirected) return;
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) throw new UsageNotConnected(forbidden);
  if (response.status === 404) throw new UsageNotConnected(missing);
  throw new Error('Azure request failed: ' + response.status);
}

interface CostRow { day: string | null; key: string; cost: number; currency: string; status?: string }

function usageDay(value: unknown): string {
  if (!Number.isInteger(value)) throw new Error('Unexpected usage date');
  const text = String(value);
  const day = `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (text.length !== 8 || new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) !== day) throw new Error('Unexpected usage date');
  return day;
}

function costRows(result: unknown, from: string, to: string, dimension?: string): { rows: CostRow[]; nextLink: string | null } {
  const data = object(result) ? result.properties : null;
  if (!object(data) || !Array.isArray(data.rows) || !Array.isArray(data.columns)) throw new Error('Incomplete cost response');
  const names = data.columns.map(column => object(column) && typeof column.name === 'string' ? column.name.toLowerCase() : '');
  const cost = names.findIndex(name => costColumn.test(name));
  const currency = names.indexOf('currency');
  const date = names.indexOf('usagedate');
  const group = dimension ? names.indexOf(dimension.toLowerCase()) : -1;
  const status = names.indexOf('coststatus');
  if (cost < 0 || currency < 0 || (dimension && group < 0)) throw new Error('Missing cost columns');
  const rows = data.rows.map((row): CostRow => {
    if (!Array.isArray(row) || typeof row[cost] !== 'number' || !Number.isFinite(row[cost]) ||
        typeof row[currency] !== 'string' || !/^[A-Z]{3}$/u.test(row[currency])) {
      throw new Error('Missing cost amount or currency');
    }
    const day = date < 0 ? null : usageDay(row[date]);
    if (day !== null && (day < from || day > to)) throw new Error('Cost row outside the period');
    const key = group < 0 ? '' : row[group] == null ? '' : String(row[group]);
    return { day, key, cost: micro(row[cost]), currency: row[currency], ...(status < 0 ? {} : { status: String(row[status]) }) };
  });
  const nextLink = typeof data.nextLink === 'string' && data.nextLink ? data.nextLink : null;
  return { rows, nextLink };
}

function singleCurrency(rows: readonly CostRow[]): string | null {
  const currencies = new Set(rows.map(row => row.currency));
  if (currencies.size > 1) throw new Error('Azure returned more than one currency');
  return currencies.values().next().value ?? null;
}

export function createAzureCostReader(options: AzureCostReaderOptions): AzureCostReader {
  const fetcher = options.fetcher ?? fetch;
  if (options.budgetResourceId !== undefined && !budgetResourceIdPattern.test(options.budgetResourceId)) {
    throw new Error('Invalid Azure budget resource ID');
  }

  async function token(signal: AbortSignal) {
    const value = await options.getToken(signal);
    if (!value.trim() || /[\r\n]/u.test(value)) throw new Error('Azure identity token unavailable');
    return value;
  }

  async function readCost(scope: string, from: string, to: string, accessToken: string, signal: AbortSignal,
    granularity: 'None' | 'Daily', dimension?: string, filter?: Record<string, unknown>) {
    const body = actualCostBody(from + 'T00:00:00Z', to + 'T23:59:59Z', granularity, filter, dimension);
    let response = await fetcher(costApi + scope + '/providers/Microsoft.CostManagement/query?api-version=' + costApiVersion,
      costRequest(accessToken, signal, body));
    const rows: CostRow[] = [];
    for (let page = 1; ; page += 1) {
      if (response.status === 204) return rows;
      await refuseUnreadable(response, costAccessReason, 'Azure did not find the billing resource group.');
      const result = costRows(await readCappedJson(response), from, to, dimension);
      rows.push(...result.rows);
      if (!result.nextLink) return rows;
      if (page >= maxPages || !result.nextLink.startsWith(costApi + '/')) throw new Error('Too many cost pages');
      response = await fetcher(result.nextLink, costRequest(accessToken, signal, body));
    }
  }

  function groupLabel(grouping: AzureCostGrouping, key: string) {
    if (grouping === 'resource') return key ? key.slice(key.lastIndexOf('/') + 1) : 'No resource';
    return key || 'Unassigned';
  }

  return {
    async bill(period, grouping, now, signal) {
      if (!options.billScope) throw new UsageNotConnected('Azure billing is not set up on this server.');
      const days = usagePeriodDays(period, localDay(now, options.timeZone));
      const utcToday = now.toISOString().slice(0, 10);
      const dimension = dimensions[grouping];
      const accessToken = await token(signal);
      // One at a time: Cost Management limits queries per scope, and the cache already makes refreshes rare.
      const current = await readCost(options.billScope, days.from, days.to, accessToken, signal, 'Daily', dimension);
      if (current.some(row => row.day === null)) throw new Error('Daily cost rows without a usage date');
      const previous = await readCost(options.billScope, days.previous.from, days.previous.to, accessToken, signal, 'None', dimension);
      const currency = singleCurrency([...current, ...previous]);
      // ResourceId casing varies between rows; meters and services keep theirs.
      const keyOf = (row: CostRow) => grouping === 'resource' ? row.key.toLowerCase() : row.key;
      const totals = new Map<string, { cost: number; previousCost: number }>();
      for (const row of current) {
        const total = totals.get(keyOf(row)) ?? { cost: 0, previousCost: 0 };
        total.cost += row.cost;
        totals.set(keyOf(row), total);
      }
      for (const row of previous) {
        const total = totals.get(keyOf(row));
        if (total) total.previousCost += row.cost;
      }
      const ranked = [...totals].map(([key, total]) => ({ key, name: groupLabel(grouping, key), ...total }))
        .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
      const folded = ranked.length > seriesLimit + 1;
      const shown = folded ? ranked.slice(0, seriesLimit) : ranked;
      const seriesIndex = new Map(shown.map((group, index) => [group.key, index]));
      const series = [...shown.map(group => group.name), ...(folded ? ['Other'] : [])];
      const byDay = new Map<string, number[]>();
      for (const row of current) {
        const costs = byDay.get(row.day!) ?? series.map(() => 0);
        costs[seriesIndex.get(keyOf(row)) ?? series.length - 1]! += row.cost;
        byDay.set(row.day!, costs);
      }
      const billedThrough = [...byDay.keys()].sort().at(-1) ?? null;
      const daily = Array.from({ length: days.days }, (_, index) => {
        const date = addDays(days.from, index);
        const costs = byDay.get(date) ?? series.map(() => 0);
        return {
          date,
          // The current UTC day is still being charged, and Azure posts a day's cost hours later.
          complete: date < utcToday && billedThrough !== null && date <= billedThrough,
          total: money(costs.reduce((sum, value) => sum + value, 0)),
          costs: costs.map(money),
        };
      });
      return {
        currency,
        from: days.from,
        to: days.to,
        days: days.days,
        billedThrough,
        total: money(current.reduce((sum, row) => sum + row.cost, 0)),
        previous: { ...days.previous, total: money(previous.reduce((sum, row) => sum + row.cost, 0)) },
        groups: ranked.slice(0, groupLimit).map(group => ({ name: group.name, cost: money(group.cost), previousCost: money(group.previousCost) })),
        groupCount: ranked.length,
        series,
        daily,
      };
    },

    async budget(now, signal) {
      const resourceId = options.budgetResourceId;
      if (!resourceId) throw new UsageNotConnected('No Azure budget is set up on this server.');
      const accessToken = await token(signal);
      const url = new URL(costApi + resourceId);
      url.searchParams.set('api-version', budgetApiVersion);
      const response = await fetcher(url, {
        headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' }, redirect: 'error', signal,
      });
      await refuseUnreadable(response,
        'Jarvis’s Azure identity may not read the budget (it needs Microsoft.Consumption/budgets/read, part of Cost Management Reader).',
        'The monthly budget does not exist in Azure.');
      const result = await readCappedJson(response, 256 * 1024);
      const properties = object(result) && object(result.properties) ? result.properties : null;
      const currency = properties && object(properties.currentSpend) ? properties.currentSpend.unit : undefined;
      const amount = properties?.amount;
      if (!properties || properties.timeGrain !== 'Monthly' || properties.category !== 'Cost' ||
          typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 ||
          typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency)) {
        throw new Error('Unsupported Azure budget');
      }
      const today = localDay(now, options.timeZone);
      const from = today.slice(0, 7) + '-01';
      const period = object(properties.timePeriod) ? properties.timePeriod : {};
      const starts = Date.parse(String(period.startDate));
      const ends = period.endDate == null ? Infinity : Date.parse(String(period.endDate));
      if (!(starts <= Date.parse(today)) || !(Date.parse(from) <= ends)) {
        throw new UsageNotConnected('The Azure budget does not cover this month.');
      }
      const alertPercents = object(properties.notifications)
        ? [...new Set(Object.values(properties.notifications).flatMap(notification =>
          object(notification) && notification.enabled !== false && notification.thresholdType !== 'Forecasted' &&
            typeof notification.threshold === 'number' && Number.isFinite(notification.threshold) ? [notification.threshold] : []))]
          .sort((a, b) => a - b)
        : [];
      const filter = object(properties.filter) ? properties.filter : undefined;
      const scope = resourceId.slice(0, resourceId.toLowerCase().indexOf('/providers/'));
      const actual = await readCost(scope, from, today, accessToken, signal, 'Daily', undefined, filter);
      if (actual.some(row => row.currency !== currency || row.day === null)) throw new Error('Unexpected month-to-date cost rows');
      const spentByDay = new Map<string, number>();
      for (const row of actual) spentByDay.set(row.day!, (spentByDay.get(row.day!) ?? 0) + row.cost);
      const billedThrough = [...spentByDay.keys()].sort().at(-1) ?? null;
      const spent = actual.reduce((sum, row) => sum + row.cost, 0);
      const forecastFrom = billedThrough ? addDays(billedThrough, 1) : from;
      const forecastTo = monthEnd(today);
      let forecast: AzureBudget['forecast'];
      try {
        const forecastByDay = forecastFrom > forecastTo
          ? new Map<string, number>()
          : await readForecast(scope, forecastFrom, forecastTo, accessToken, signal, currency, filter);
        let running = 0;
        let reachedOn: string | null = null;
        const timeline = [...spentByDay, ...forecastByDay].sort(([a], [b]) => a.localeCompare(b));
        for (const [day, cost] of timeline) {
          running += cost;
          if (reachedOn === null && running >= micro(amount)) reachedOn = day;
        }
        forecast = { status: 'ok', total: money(running), reachedOn };
      } catch (error) {
        if (signal.aborted) throw error;
        forecast = error instanceof UsageNotConnected
          ? { status: 'not_connected', reason: error.reason }
          : { status: 'unavailable', reason: 'Azure did not return a forecast just now.' };
      }
      const used = spent / micro(amount) * 100;
      const alert: AzureBudgetAlert = used >= 100 ? 'over_budget'
        : alertPercents.length && used >= alertPercents[0]! ? 'threshold_reached'
          : forecast.status === 'ok' && forecast.total > amount ? 'forecast_over' : 'none';
      return { month: today.slice(0, 7), currency, amount, spent: money(spent), billedThrough, alertPercents, alert, forecast };
    },
  };

  async function readForecast(scope: string, from: string, to: string, accessToken: string, signal: AbortSignal,
    currency: string, filter?: Record<string, unknown>) {
    const response = await fetcher(costApi + scope + '/providers/Microsoft.CostManagement/forecast?api-version=' + costApiVersion,
      costRequest(accessToken, signal, JSON.stringify({
        type: 'ActualCost', timeframe: 'Custom',
        timePeriod: { from: from + 'T00:00:00Z', to: to + 'T23:59:59Z' },
        dataset: {
          granularity: 'Daily', ...(filter && Object.keys(filter).length ? { filter } : {}),
          aggregation: { totalCost: { name: 'Cost', function: 'Sum' } },
        },
        includeActualCost: false, includeFreshPartialCost: false,
      })));
    const byDay = new Map<string, number>();
    if (response.status === 204) return byDay;
    await refuseUnreadable(response,
      'Jarvis’s Azure identity may not read the cost forecast (it needs Microsoft.CostManagement/forecast/action, part of Cost Management Reader).',
      'Azure has no forecast for this scope.');
    const { rows, nextLink } = costRows(await readCappedJson(response), from, to);
    if (nextLink) throw new Error('Paged forecast');
    for (const row of rows) {
      if (row.currency !== currency) throw new Error('Forecast currency differs from the budget');
      if (row.day === null || (row.status !== undefined && row.status.toLowerCase() !== 'forecast')) continue;
      byDay.set(row.day, (byDay.get(row.day) ?? 0) + row.cost);
    }
    return byDay;
  }
}
