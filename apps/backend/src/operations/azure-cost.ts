import { createHash } from 'node:crypto';
import type { AzureUsageStore } from './azure-usage-history.js';
import { costDependency, observedAt, UsageNotConnected } from './usage-cache.js';

// Azure Cost Management, shared by the daily cost push, the budget alert and the Usage routes (#2300).
const costApi = 'https://management.azure.com';
const costApiVersion = '2025-03-01';
const budgetApiVersion = '2019-10-01';
const maxResponseBytes = 2 * 1024 * 1024;
const maxPages = 10;
const costColumn = /^(PreTaxCost|Cost|totalCost|CostInBillingCurrency)$/iu;
const budgetResourceIdPattern = /^\/subscriptions\/[\da-f-]+\/resourceGroups\/[a-z\d._()-]+\/providers\/Microsoft\.Consumption\/budgets\/[a-z\d._()-]+$/iu;

function actualCostBody(from: string, to: string, granularity: 'None' | 'Daily', filter?: Record<string, unknown>, grouping?: string | string[]) {
  return JSON.stringify({
    type: 'ActualCost', timeframe: 'Custom',
    timePeriod: { from, to },
    dataset: {
      granularity, ...(filter && Object.keys(filter).length ? { filter } : {}),
      aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
      ...(grouping ? { grouping: [grouping].flat().map(name => ({ type: 'Dimension', name })) } : {}),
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
  granularity: 'None' | 'Daily' = 'None', filter?: Record<string, unknown>, grouping?: string | string[],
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

export interface AzureTotal {
  from: string;
  to: string;
  currency: string | null;
  billedThrough: string | null;
  total: number;
  partial: boolean;
  delayed: boolean;
}

const categories = ['infrastructure', 'models', 'voice', 'factory', 'shared', 'unclassified'] as const;
type Category = typeof categories[number];
export interface AzureBreakdown extends Pick<AzureTotal, 'from' | 'to' | 'currency' | 'billedThrough'> {
  categories: { key: Category; cost: number }[];
}
/** The GPT-Live 1.2 meter lines (active and standby) on the bill; null when it has none. */
export interface AzureLiveMeters { total: number; standby: number }
/** `liveMeters` is missing on a reading stored before the Live lines were read, which says nothing about them. */
export type AzureDetail = AzureBreakdown & { daily: Map<string, number>; liveMeters?: AzureLiveMeters | null };
// Exact Azure meter names. The standby meter is in Azure's price list but has not been seen on the bill.
const liveActiveMeter = 'gpt-live-12 Gl Unit';
const liveStandbyMeter = 'gpt-live-12 standby Gl Unit';

export interface AzureBill {
  /** ISO 4217 billing currency as Azure reports it; null when the period has no cost rows. */
  currency: string | null;
  from: string;
  to: string;
  days: number;
  /** The latest UTC usage day Azure has posted cost for in the period. */
  billedThrough: string | null;
  total: number;
  previous: { from: string; to: string; total: number } | null;
  previousAvailable: boolean;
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
  quotaFetch?: AzureQuotaFetch;
  onOptionalThrottle?: (part: 'forecast' | 'budget_actual', error: AzureUsageError) => void;
}

export interface AzureCostReader {
  readonly scope?: string;
  readonly resources?: { billScope?: string; budgetResourceId?: string };
  /** `groupKeys` and `dailyMicros` (each day's cost in millionths) stay on the server. */
  bill(period: AzureUsagePeriod, grouping: AzureCostGrouping, now: Date, signal: AbortSignal):
    Promise<AzureBill & { groupKeys: string[]; dailyMicros: number[] }>;
  subscription(period: AzureUsagePeriod, now: Date, signal: AbortSignal): Promise<AzureTotal>;
  detail(period: AzureUsagePeriod, now: Date, signal: AbortSignal): Promise<AzureDetail>;
  previous(period: AzureUsagePeriod, grouping: AzureCostGrouping, now: Date, signal: AbortSignal): Promise<Comparison>;
  budget(now: Date, signal: AbortSignal, current?: (AzureBill & { fetchedAt: string; dailyMicros?: number[] }) | null,
    revokeCost?: (domain: string) => Promise<void>): Promise<AzureBudget>;
}

// Money is summed in millionths of the currency unit so float noise never reaches the totals.
export const micro = (value: number) => Math.round(value * 1_000_000);
const money = (value: number) => Math.round(value / 100) / 10_000;

/** Whether spend, in millionths, has reached a percent of the budget. The alert and Usage both decide with this. */
export const reachesPercent = (spentMicros: number, amount: number, percent: number) =>
  spentMicros * 100 >= micro(amount) * percent;

/**
 * Each UTC day's charges in millionths, added before rounding. The alert asks Azure for one total per day and Usage for
 * the same day split into groups; rounding the parts one by one could put them on different sides of a threshold.
 */
export function dailyMicroTotals<Day>(charges: Iterable<readonly [day: Day, cost: number]>): Map<Day, number> {
  const totals = new Map<Day, number>();
  for (const [day, cost] of charges) totals.set(day, (totals.get(day) ?? 0) + cost);
  for (const [day, total] of totals) totals.set(day, micro(total));
  return totals;
}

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

/**
 * Which step of a Usage read failed, as a fixed code for the log (#2546). Never Azure's text, an amount, a currency or
 * an identifier. `token`: no identity token. `budget_*`: reading or understanding the budget resource. `cost_*`: a cost
 * query, its answer, too many pages or a missing column. `unexpected_*`: a cost row whose usage date is outside the
 * period, whose currency differs or is missing, or whose amount is not a number.
 */
export const azureUsageFailures = [
  'cache_storage', 'cost_cooldown', 'budget_cooldown', 'token', 'budget_read', 'budget_response', 'budget_unsupported',
  'cost_query', 'cost_response', 'cost_paged', 'cost_columns',
  'unexpected_date', 'unexpected_currency', 'unexpected_amount',
] as const;
export type AzureUsageFailure = typeof azureUsageFailures[number];

/** A failed Usage read. An HTTP refusal carries kind `http`, its status and, for a 429, how long Azure asked us to wait. */
export class AzureUsageError extends Error {
  readonly reason: AzureUsageFailure;
  readonly kind: 'http' | 'auth' | 'transport' | 'protocol';
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(reason: AzureUsageFailure, options: {
    kind?: 'auth' | 'transport' | 'protocol'; statusCode?: number; retryAfterMs?: number; cause?: unknown;
  } = {}) {
    super('Azure usage read failed: ' + reason, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AzureUsageError';
    this.reason = reason;
    this.kind = options.statusCode !== undefined ? 'http' : options.kind ?? 'protocol';
    if (options.statusCode !== undefined) this.statusCode = options.statusCode;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

const maxRetryAfterMs = 24 * 60 * 60_000;

const costManagementSharedRetryHeaders = [
  'x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after',
  'x-ms-ratelimit-microsoft.costmanagement-tenant-retry-after',
  'x-ms-ratelimit-microsoft.costmanagement-client-retry-after',
  'x-ms-ratelimit-microsoft.consumption-retry-after',
] as const;

const costManagementRetryHeaders = [
  ...costManagementSharedRetryHeaders,
  'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after',
  'retry-after',
] as const;

function parseRetryAfterHeader(name: string, raw: string | null, now: number): number | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/u.test(value)) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) return maxRetryAfterMs;
    return Math.min(maxRetryAfterMs, Math.max(0, Math.ceil(seconds * 1000)));
  }
  if (name === 'retry-after' && Number.isFinite(now)) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) {
      return Math.min(maxRetryAfterMs, Math.max(0, Math.ceil(date - now)));
    }
  }
  return undefined;
}

/**
 * How long Azure asked us to wait, in milliseconds: Cost Management names its limits per QPU, entity, tenant, client or
 * consumption quota, and other Azure APIs use `Retry-After` (delta seconds or HTTP-date). Returns the longest bounded wait.
 */
export function azureRetryAfterMs(response: Response, now = Date.now()): number | undefined {
  let max: number | undefined;
  for (const name of costManagementRetryHeaders) {
    const ms = parseRetryAfterHeader(name, response.headers.get(name), now);
    if (ms !== undefined && (max === undefined || ms > max)) max = ms;
  }
  return max;
}

/**
 * Whether a throttled Cost Management response reflects a shared quota (QPU, tenant, client, consumption or generic
 * `Retry-After`) or a single entity scope (`x-ms-ratelimit-microsoft.costmanagement-entity-retry-after` only).
 */
export function azureRetryScope(response: Response, now = Date.now()): 'shared' | 'entity' {
  for (const name of costManagementSharedRetryHeaders) {
    if (parseRetryAfterHeader(name, response.headers.get(name), now) !== undefined) return 'shared';
  }
  if (parseRetryAfterHeader(
    'x-ms-ratelimit-microsoft.costmanagement-entity-retry-after',
    response.headers.get('x-ms-ratelimit-microsoft.costmanagement-entity-retry-after'),
    now,
  ) !== undefined) {
    return 'entity';
  }
  return 'shared';
}

async function refuseUnreadable(response: Response, forbidden: string, missing: string, step: 'budget_read' | 'cost_query') {
  if (response.ok && !response.redirected) return;
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) throw new UsageNotConnected(forbidden);
  if (response.status === 404) throw new UsageNotConnected(missing);
  const wait = response.status === 429 || response.status === 503 ? azureRetryAfterMs(response) : undefined;
  throw new AzureUsageError(step, { statusCode: response.status, ...(wait === undefined ? {} : { retryAfterMs: wait }) });
}

/** Runs one Azure call; a transport failure becomes a step code, while cancellation and our own errors pass through. */
async function azureStep<T>(step: AzureUsageFailure, kind: 'auth' | 'transport' | 'protocol', signal: AbortSignal,
  work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (signal.aborted || error instanceof AzureUsageError || error instanceof UsageNotConnected) throw error;
    throw new AzureUsageError(step, { kind, cause: error });
  }
}

interface CostRow { meter?: string; day: string | null; key: string; cost: number; raw: number; currency: string; status?: string }

function usageDay(value: unknown): string {
  if (!Number.isInteger(value)) throw new AzureUsageError('unexpected_date');
  const text = String(value);
  const day = `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (text.length !== 8 || Number.isNaN(Date.parse(day + 'T00:00:00Z')) ||
      new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) !== day) throw new AzureUsageError('unexpected_date');
  return day;
}

function costRows(result: unknown, from: string, to: string, dimension?: string | string[]): { rows: CostRow[]; nextLink: string | null } {
  const data = object(result) ? result.properties : null;
  if (!object(data) || !Array.isArray(data.rows) || !Array.isArray(data.columns)) throw new AzureUsageError('cost_response');
  const names = data.columns.map(column => object(column) && typeof column.name === 'string' ? column.name.toLowerCase() : '');
  const cost = names.findIndex(name => costColumn.test(name));
  const currency = names.indexOf('currency');
  const date = names.indexOf('usagedate');
  const primary = Array.isArray(dimension) ? dimension[0] : dimension;
  const group = primary ? names.indexOf(primary.toLowerCase()) : -1;
  const meter = names.indexOf('meter');
  if (Array.isArray(dimension) && meter < 0) throw new AzureUsageError('cost_columns');
  const status = names.indexOf('coststatus');
  if (cost < 0 || currency < 0 || (dimension && group < 0)) throw new AzureUsageError('cost_columns');
  const rows = data.rows.map((row): CostRow => {
    if (!Array.isArray(row)) throw new AzureUsageError('cost_response');
    if (typeof row[cost] !== 'number' || !Number.isFinite(row[cost])) throw new AzureUsageError('unexpected_amount');
    if (typeof row[currency] !== 'string' || !/^[A-Z]{3}$/u.test(row[currency])) throw new AzureUsageError('unexpected_currency');
    const day = date < 0 ? null : usageDay(row[date]);
    if (day !== null && (day < from || day > to)) throw new AzureUsageError('unexpected_date');
    const key = group < 0 ? '' : row[group] == null ? '' : String(row[group]);
    return { day, key, ...(meter >= 0 ? { meter: String(row[meter] ?? '') } : {}), cost: micro(row[cost]), raw: row[cost], currency: row[currency], ...(status < 0 ? {} : { status: String(row[status]) }) };
  });
  const nextLink = typeof data.nextLink === 'string' && data.nextLink ? data.nextLink : null;
  return { rows, nextLink };
}

function singleCurrency(rows: readonly CostRow[]): string | null {
  const currencies = new Set(rows.map(row => row.currency));
  if (currencies.size > 1) throw new AzureUsageError('unexpected_currency');
  return currencies.values().next().value ?? null;
}

export function postingStatus(to: string, billedThrough: string | null, now: Date) {
  const utc = now.toISOString().slice(0, 10);
  const delayed = !billedThrough || billedThrough < (to < utc ? to : addDays(utc, -1));
  return { partial: to >= utc || delayed, delayed };
}

// Only assign charges where the resource type or the meter identifies the workload.
// A Foundry account serves several workloads. Its generic charges cannot be attributed to a model.
function category(row: CostRow): Category {
  const resource = row.key.toLowerCase();
  const meter = row.meter?.toLowerCase() ?? '';
  if (/\/microsoft\.app\/sessionpools\/jarvis-runner-|\/microsoft\.app\/sandboxgroups\/jarvis-factory(?:\/|$)/u.test(resource)) return 'factory';
  if (/\/microsoft\.cognitiveservices\/accounts\//u.test(resource)) {
    if (/real[- ]?time|gpt[- ]live|mai[- ]transcribe|speech to text|text to speech/u.test(meter)) return 'voice';
    if (/gpt|terra|luna|embedding|image[- ]tokens/u.test(meter)) return 'models';
    return 'shared';
  }
  if (/\/microsoft\.(operationalinsights|insights|storage|containerregistry|keyvault)\//u.test(resource)) return 'shared';
  if (/\/microsoft\.(sql|network|compute)\/|\/microsoft\.app\/(containerapps|managedenvironments)\//u.test(resource)) return 'infrastructure';
  return 'unclassified';
}

interface Comparison {
  from: string;
  to: string;
  total: number;
  currency: string | null;
  costs: Map<string, number>;
}

export function azureScopeKey(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function azureAccessDomain(kind: 'budget' | 'group' | 'subscription', id: string, timeZone: string) {
  return azureScopeKey('azure-actual-v1', kind, id.toLowerCase(), timeZone);
}

export type AzureQuotaFetch = typeof fetch & { checkCost(scope: string, signal?: AbortSignal): Promise<void> };

/** One transport for Usage, the morning report and the independent alert check. A Cost Management wait is not
 * a refusal from Microsoft.Consumption. Explicit consumption waits also apply to budget resource reads. */
export function createAzureQuotaFetch(fetcher: typeof fetch = fetch, store?: AzureUsageStore,
  onStorageError?: () => void): AzureQuotaFetch {
  const blocked = new Map<string, number>();
  // Another revision or the alert monitor can extend a wait after this instance first used the scope.
  async function restore(key: string, signal?: AbortSignal) {
    if (!store) return;
    try {
      const row = await store.read(key, 'wait', signal);
      if (row && row.version <= Date.now() + maxRetryAfterMs) {
        blocked.set(key, Math.max(blocked.get(key) ?? 0, row.version));
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      onStorageError?.();
      throw new AzureUsageError('cache_storage');
    }
  }
  async function block(key: string, until: number) {
    if ((blocked.get(key) ?? 0) >= until) return;
    blocked.set(key, until);
    await store?.write(key, 'wait', until, null).catch(() => { onStorageError?.(); });
  }
  async function check(path: string, budget: boolean, signal?: AbortSignal) {
    const provider = budget ? 'consumption' : 'costmanagement';
    const shared = azureScopeKey(provider);
    const entity = azureScopeKey(provider, path.split('/providers/')[0]!);
    await Promise.all([restore(shared, signal), restore(entity, signal)]);
    const until = Math.max(blocked.get(entity) ?? 0, blocked.get(shared) ?? 0);
    const remaining = until - Date.now();
    if (remaining > 0) throw new AzureUsageError(budget ? 'budget_cooldown' : 'cost_cooldown',
      { statusCode: 429, retryAfterMs: remaining });
    return { entity, shared };
  }
  const request: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.toLowerCase();
    const budget = path.includes('/providers/microsoft.consumption/');
    const { entity, shared } = await check(path, budget, init?.signal ?? undefined);
    init?.signal?.throwIfAborted();
    const response = await fetcher(url, init);
    const at = Date.now();
    const wait = azureRetryAfterMs(response, at);
    if (response.status === 429 || (response.status === 503 && wait)) {
      const duration = (name: string) => parseRetryAfterHeader(name, response.headers.get(name), at);
      const entityWait = duration('x-ms-ratelimit-microsoft.costmanagement-entity-retry-after');
      const consumptionWait = duration('x-ms-ratelimit-microsoft.consumption-retry-after');
      const writes: Promise<void>[] = [];
      // An entity may have a longer deadline than the tenant. Do not copy it to unrelated scopes.
      if (entityWait !== undefined) writes.push(block(entity, at + Math.max(300_000, entityWait)));
      if (duration('retry-after') !== undefined || azureRetryScope(response, at) === 'shared') {
        const sharedWait = Math.max(300_000, duration('retry-after') ?? 0,
          ...costManagementSharedRetryHeaders.map(header => duration(header) ?? 0));
        writes.push(block(shared, at + sharedWait));
      }
      if (!budget && consumptionWait) writes.push(block(azureScopeKey('consumption'), at + consumptionWait));
      await Promise.all(writes);
    }
    return response;
  };
  return Object.assign(request, { async checkCost(scope: string, signal?: AbortSignal) { await check(scope.toLowerCase(), false, signal); } });
}

export function createAzureCostReader(options: AzureCostReaderOptions): AzureCostReader {
  const fetcher = options.quotaFetch ?? createAzureQuotaFetch(options.fetcher);
  if (options.budgetResourceId !== undefined && !budgetResourceIdPattern.test(options.budgetResourceId)) {
    throw new Error('Invalid Azure budget resource ID');
  }

  async function token(signal: AbortSignal) {
    let value: string;
    try {
      value = await options.getToken(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      const status = object(error) ? error.statusCode : undefined;
      if ((error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
          (typeof status === 'number' && (status === 408 || status === 429 || status >= 500))) {
        throw new AzureUsageError('token', { kind: 'transport', cause: error });
      }
      throw new UsageNotConnected('Azure billing identity is unavailable.');
    }
    if (!value.trim() || /[\r\n]/u.test(value)) throw new UsageNotConnected('Azure billing identity is unavailable.');
    return value;
  }

  async function readCost(scope: string, from: string, to: string, accessToken: string, signal: AbortSignal,
    granularity: 'None' | 'Daily', dimension?: string | string[], filter?: Record<string, unknown>) {
    const body = actualCostBody(from + 'T00:00:00Z', to + 'T23:59:59Z', granularity, filter, dimension);
    let response = await azureStep('cost_query', 'transport', signal, () => fetcher(
      costApi + scope + '/providers/Microsoft.CostManagement/query?api-version=' + costApiVersion,
      costRequest(accessToken, signal, body)));
    const rows: CostRow[] = [];
    for (let page = 1; ; page += 1) {
      if (response.status === 204) return rows;
      await refuseUnreadable(response, costAccessReason, 'Azure did not find the billing resource group.', 'cost_query');
      const answer = response;
      const result = costRows(await azureStep('cost_response', 'protocol', signal, () => readCappedJson(answer)), from, to, dimension);
      rows.push(...result.rows);
      if (!result.nextLink) return rows;
      if (page >= maxPages || !result.nextLink.startsWith(costApi + '/')) throw new AzureUsageError('cost_paged');
      const next = result.nextLink;
      response = await azureStep('cost_query', 'transport', signal, () => fetcher(next, costRequest(accessToken, signal, body)));
    }
  }

  function groupLabel(grouping: AzureCostGrouping, key: string) {
    if (grouping === 'resource') return key ? key.slice(key.lastIndexOf('/') + 1) : 'No resource';
    return key || 'Unassigned';
  }

  async function dailyRows(period: AzureUsagePeriod, now: Date, signal: AbortSignal, detail: boolean) {
    if (!options.billScope) throw new UsageNotConnected('Azure billing is not set up on this server.');
    const { from, to } = usagePeriodDays(period, localDay(now, options.timeZone));
    const scope = detail ? options.billScope : options.billScope.split(/\/resourceGroups\//iu)[0]!;
    if (!detail && !/^\/subscriptions\/[^/]+$/iu.test(scope)) throw new AzureUsageError('cost_query');
    const rows = await readCost(scope, from, to, await token(signal), signal, 'Daily', detail ? ['ResourceId', 'Meter'] : undefined);
    if (rows.some(row => !row.day)) throw new AzureUsageError('cost_columns');
    const billedThrough = rows.map(row => row.day!).sort().at(-1) ?? null;
    return { rows, from, to, billedThrough, currency: singleCurrency(rows) };
  }

  return {
    resources: {
      ...(options.billScope ? { billScope: options.billScope } : {}),
      ...(options.budgetResourceId ? { budgetResourceId: options.budgetResourceId } : {}),
    },
    scope: options.billScope?.split('/').at(-1) ?? 'rg-jarvis',
    async subscription(period, now, signal) {
      const { rows, ...range } = await dailyRows(period, now, signal, false);
      return { ...range, ...postingStatus(range.to, range.billedThrough, now), total: money(rows.reduce((sum, row) => sum + row.cost, 0)) };
    },

    async detail(period, now, signal) {
      const { rows, ...range } = await dailyRows(period, now, signal, true);
      if (!rows.length) throw new AzureUsageError('cost_response');
      const daily = new Map<string, number>();
      const sums = new Map<Category, number>();
      let live: { total: number; standby: number } | undefined;
      for (const row of rows) {
        const key = category(row);
        sums.set(key, (sums.get(key) ?? 0) + row.cost);
        daily.set(row.day!, (daily.get(row.day!) ?? 0) + row.cost);
        const standby = row.meter === liveStandbyMeter;
        if (standby || row.meter === liveActiveMeter) {
          live ??= { total: 0, standby: 0 };
          live.total += row.cost;
          if (standby) live.standby += row.cost;
        }
      }
      return { ...range, daily, categories: categories.map(key => ({ key, cost: money(sums.get(key) ?? 0) })),
        liveMeters: live ? { total: money(live.total), standby: money(live.standby) } : null };
    },

    async previous(period, grouping, now, signal) {
      if (!options.billScope) throw new UsageNotConnected('Azure billing is not set up on this server.');
      const { previous } = usagePeriodDays(period, localDay(now, options.timeZone));
      const rows = await readCost(options.billScope, previous.from, previous.to, await token(signal), signal, 'None', dimensions[grouping]);
      const costs = new Map<string, number>();
      for (const row of rows) {
        const name = grouping === 'resource' ? row.key.toLowerCase() : row.key;
        costs.set(name, (costs.get(name) ?? 0) + row.cost);
      }
      return { ...previous, costs, currency: singleCurrency(rows), total: money(rows.reduce((sum, row) => sum + row.cost, 0)) };
    },

    async bill(period, grouping, now, signal) {
      if (!options.billScope) throw new UsageNotConnected('Azure billing is not set up on this server.');
      const days = usagePeriodDays(period, localDay(now, options.timeZone));
      const utcToday = now.toISOString().slice(0, 10);
      const dimension = dimensions[grouping];
      const accessToken = await token(signal);
      // One at a time: Cost Management limits queries per scope, and the cache already makes refreshes rare.
      const current = await readCost(options.billScope, days.from, days.to, accessToken, signal, 'Daily', dimension);
      if (current.some(row => row.day === null)) throw new AzureUsageError('cost_columns');
      const currency = singleCurrency(current);
      // ResourceId casing varies between rows; meters and services keep theirs.
      const keyOf = (row: CostRow) => grouping === 'resource' ? row.key.toLowerCase() : row.key;
      const totals = new Map<string, number>();
      for (const row of current) {
        totals.set(keyOf(row), (totals.get(keyOf(row)) ?? 0) + row.cost);
      }
      const ranked = [...totals].map(([key, cost]) => ({ key, name: groupLabel(grouping, key), cost }))
        .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
      const folded = ranked.length > seriesLimit;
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
      const dayMicros = dailyMicroTotals(current.map(row => [row.day!, row.raw] as const));
      const dailyMicros = Array.from({ length: days.days }, (_, index) => dayMicros.get(addDays(days.from, index)) ?? 0);
      const daily = dailyMicros.map((total, index) => {
        const date = addDays(days.from, index);
        const costs = byDay.get(date) ?? series.map(() => 0);
        return {
          date,
          // The current UTC day is still being charged, and Azure posts a day's cost hours later.
          complete: date < utcToday && billedThrough !== null && date <= billedThrough,
          total: money(total),
          costs: costs.map(money),
        };
      });
      return {
        currency,
        from: days.from,
        to: days.to,
        days: days.days,
        billedThrough,
        total: money(dailyMicros.reduce((sum, value) => sum + value, 0)),
        previous: null, previousAvailable: false,
        // Join comparisons by full dimension (resource names alone can collide). Never send these keys to a client.
        groupKeys: ranked.slice(0, groupLimit).map(group => group.key),
        groups: ranked.slice(0, groupLimit).map(group => ({ name: group.name, cost: money(group.cost), previousCost: 0 })),
        groupCount: ranked.length,
        series,
        daily,
        dailyMicros,
      };
    },

    async budget(now, signal, current, revokeCost) {
      const resourceId = options.budgetResourceId;
      if (!resourceId) throw new UsageNotConnected('No Azure budget is set up on this server.');
      const accessToken = await token(signal);
      const url = new URL(costApi + resourceId);
      url.searchParams.set('api-version', budgetApiVersion);
      const response = await azureStep('budget_read', 'transport', signal, () => fetcher(url, {
        headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' }, redirect: 'error', signal,
      }));
      await refuseUnreadable(response,
        'Jarvis’s Azure identity may not read the budget (it needs Microsoft.Consumption/budgets/read, part of Cost Management Reader).',
        'The monthly budget does not exist in Azure.', 'budget_read');
      const result = await azureStep('budget_response', 'protocol', signal, () => readCappedJson(response, 256 * 1024));
      const properties = object(result) && object(result.properties) ? result.properties : null;
      const currency = properties && object(properties.currentSpend) ? properties.currentSpend.unit : undefined;
      const amount = properties?.amount;
      if (!properties || properties.timeGrain !== 'Monthly' || properties.category !== 'Cost' ||
          typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 ||
          typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency)) {
        throw new AzureUsageError('budget_unsupported');
      }
      const today = localDay(now, options.timeZone);
      const from = today.slice(0, 7) + '-01';
      const period = object(properties.timePeriod) ? properties.timePeriod : {};
      const starts = Date.parse(String(period.startDate));
      const ends = period.endDate == null ? Infinity : Date.parse(String(period.endDate));
      if (!(starts <= now.getTime() && now.getTime() <= ends && Date.parse(from) <= ends)) {
        throw new UsageNotConnected('The Azure budget does not cover this month.');
      }
      const alertPercents = object(properties.notifications)
        ? [...new Set(Object.values(properties.notifications).flatMap(notification =>
          object(notification) && notification.enabled !== false && notification.thresholdType !== 'Forecasted' &&
            typeof notification.threshold === 'number' && Number.isFinite(notification.threshold) ? [notification.threshold] : []))]
          .sort((a, b) => a - b)
        : [];
      if (properties.filter != null && !object(properties.filter)) throw new AzureUsageError('budget_unsupported');
      const filter = object(properties.filter) ? properties.filter : undefined;
      const scope = resourceId.slice(0, resourceId.toLowerCase().indexOf('/providers/'));
      const domain = azureAccessDomain('group', scope, options.timeZone);
      const spentByDay = new Map<string, number>();
      let billedThrough: string;
      let spent: number;
      const reported = object(properties.currentSpend) ? properties.currentSpend.amount : undefined;
      const month = today.slice(0, 7);
      const sameGroup = scope.toLowerCase() === options.billScope?.toLowerCase() && !Object.keys(filter ?? {}).length;
      const matching = current && current.from === from && current.to === today && sameGroup;
      const resourceSpend = typeof reported === 'number' && Number.isFinite(reported) && month === now.toISOString().slice(0, 7)
        ? micro(reported) : undefined;
      // Both amounts are millionths: a decision never uses the rounded figures the answer shows.
      const alertFor = (value: number, projected = 0): AzureBudgetAlert =>
        reachesPercent(value, amount, 100) ? 'over_budget'
          : alertPercents.length && reachesPercent(value, amount, alertPercents[0]!) ? 'threshold_reached'
            : projected > micro(amount) ? 'forecast_over' : 'none';
      const withoutCoverage = (): AzureBudget => {
        if (resourceSpend === undefined) throw new AzureUsageError('cost_response');
        const forecast = { status: 'unavailable', reason: 'Azure did not return daily cost coverage.' } as const;
        return { month, currency, amount, spent: money(resourceSpend), billedThrough: null, alertPercents,
          alert: alertFor(resourceSpend), forecast };
      };
      if (current === null) {
        if (resourceSpend !== undefined) return withoutCoverage();
        if (sameGroup) {
          // A second query against the same failed group is not an independent source of budget spend.
          await fetcher.checkCost(scope, signal);
          throw new AzureUsageError('budget_response');
        }
      }
      if (matching) {
        // A bill pads unposted days with zeroes. Only an actual dated row establishes coverage.
        if (!current.billedThrough) return withoutCoverage();
        if (current.currency !== currency) throw new AzureUsageError('unexpected_currency');
        billedThrough = current.billedThrough;
        // Only a bill saved before it carried exact days falls back to the rounded figures.
        const exact = current.dailyMicros;
        current.daily.forEach((day, index) => spentByDay.set(day.date, exact?.[index] ?? micro(day.total)));
        spent = exact ? exact.reduce((sum, value) => sum + value, 0) : micro(current.total);
      } else {
        // Consumption supplies a real amount, but no daily coverage. Never infer a posting date or combine
        // this amount with a forecast. At a local/UTC month boundary its period is ambiguous.
        try {
          const costSignal = resourceSpend === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
          const actual = await readCost(scope, from, today, accessToken, costSignal, 'Daily', undefined, filter);
          if (!actual.length) return withoutCoverage();
          if (actual.some(row => row.day === null)) throw new AzureUsageError('cost_columns');
          if (actual.some(row => row.currency !== currency)) throw new AzureUsageError('unexpected_currency');
          for (const [day, cost] of dailyMicroTotals(actual.map(row => [row.day!, row.raw] as const))) spentByDay.set(day, cost);
          billedThrough = [...spentByDay.keys()].sort().at(-1)!;
          spent = [...spentByDay.values()].reduce((sum, value) => sum + value, 0);
        } catch (error) {
          if (signal.aborted || (error instanceof AzureUsageError && error.kind === 'protocol')) throw error;
          if (error instanceof UsageNotConnected) {
            // Permission to query actuals is separate from the successful Consumption GET.
            if (resourceSpend === undefined) throw new UsageNotConnected(error.reason, domain);
            await revokeCost?.(domain);
          }
          if (resourceSpend === undefined) throw error;
          if (error instanceof AzureUsageError && error.statusCode === 429) options.onOptionalThrottle?.('budget_actual', error);
          return withoutCoverage();
        }
      }
      const forecastFrom = addDays(billedThrough, 1);
      const forecastTo = monthEnd(today);
      let forecast: AzureBudget['forecast'];
      let projected: number | undefined;
      const forecastTimeout = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          forecastTimeout.abort();
          reject(new AzureUsageError('cost_response'));
        }, 1_500);
      });
      try {
        const forecastByDay = forecastFrom > forecastTo
          ? new Map<string, number>()
          : await Promise.race([deadline, readForecast(scope, forecastFrom, forecastTo, accessToken,
            AbortSignal.any([signal, forecastTimeout.signal]), currency, filter)]);
        if (forecastFrom <= forecastTo && !forecastByDay.size) throw new AzureUsageError('cost_response');
        let running = 0;
        let reachedOn: string | null = null;
        const timeline = [...spentByDay, ...forecastByDay].sort(([a], [b]) => a.localeCompare(b));
        for (const [day, cost] of timeline) {
          running += cost;
          if (reachedOn === null && running >= micro(amount)) reachedOn = day;
        }
        projected = spent + [...forecastByDay.values()].reduce((a, b) => a + b, 0);
        forecast = { status: 'ok', total: money(projected), reachedOn };
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof AzureUsageError && error.statusCode === 429) options.onOptionalThrottle?.('forecast', error);
        forecast = error instanceof UsageNotConnected
          ? { status: 'not_connected', reason: error.reason }
          : { status: 'unavailable', reason: 'Azure did not return a forecast just now.' };
      } finally { clearTimeout(timer); }
      const budget = { month, currency, amount, spent: money(spent), billedThrough, alertPercents, alert: alertFor(spent, projected), forecast };
      // Persist the permission dependency, including filtered actuals. Consumption-only spend has none.
      Object.defineProperty(budget, costDependency, { value: domain });
      if (matching) {
        Object.defineProperty(budget, observedAt, { value: Date.parse(current.fetchedAt) });
      }
      return budget;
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
      'Azure has no forecast for this scope.', 'cost_query');
    const { rows, nextLink } = costRows(await readCappedJson(response), from, to);
    if (nextLink) throw new AzureUsageError('cost_paged');
    for (const row of rows) {
      if (row.currency !== currency) throw new AzureUsageError('unexpected_currency');
      if (row.day === null || (row.status !== undefined && row.status.toLowerCase() !== 'forecast')) continue;
      byDay.set(row.day, (byDay.get(row.day) ?? 0) + row.cost);
    }
    return byDay;
  }
}
