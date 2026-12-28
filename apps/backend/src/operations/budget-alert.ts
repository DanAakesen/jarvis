import {
  type AzureQuotaFetch, AzureUsageError, azureRetryAfterMs, dailyMicroTotals, micro, queryAzureActualCost, reachesPercent,
} from './azure-cost.js';
import type { ActivityAlert } from '../alerts.js';
import type { AlertActivityStore } from '../database/alert-store.js';

const budgetResourceIdPattern = /^\/subscriptions\/[\da-f-]+\/resourceGroups\/[a-z\d._()-]+\/providers\/Microsoft\.Consumption\/budgets\/[a-z\d._()-]+$/iu;
const armScope = 'https://management.azure.com/.default';
const apiVersion = '2019-10-01';
const requestTimeoutMs = 10_000;
const maxResponseBytes = 256 * 1024;

export interface BudgetSnapshot {
  amount: number;
  currentSpend: number;
  month: string;
  currency: string;
}

/** A check that read nothing to compare: the budget does not cover today, or Azure has posted no cost this month yet. */
export type BudgetSkip = 'outside_budget_period' | 'no_costs';

export interface BudgetReader {
  read(signal: AbortSignal, at: Date): Promise<BudgetSnapshot | BudgetSkip>;
}

/**
 * Which step of the budget check failed, as a fixed code for the log (#2518). Never Azure's text, an amount, a currency
 * or an identifier. `token`: no identity token. `budget_*`: reading or understanding the budget resource. `cost_*`: the
 * month-to-date cost query, its answer, a paged answer or a missing column. `unexpected_*`: a cost row whose UTC usage
 * date is outside this month, whose currency is not the budget's, or whose amount is not a number. `alert_record`:
 * saving the reached threshold.
 */
export const budgetCheckFailures = [
  'cost_cooldown', 'budget_cooldown', 'token', 'budget_read', 'budget_response', 'budget_unsupported', 'budget_period', 'budget_amount',
  'cost_query', 'cost_response', 'cost_paged', 'cost_columns',
  'unexpected_date', 'unexpected_currency', 'unexpected_amount', 'alert_record',
] as const;
export type BudgetCheckFailure = typeof budgetCheckFailures[number];

/** How a check that worked ended, for the log; no amounts. */
export const budgetCheckOutcomes = [
  'outside_budget_period', 'no_costs', 'below_threshold', 'alert_recorded', 'alert_already_recorded', 'month_changed',
] as const;
export type BudgetCheckOutcome = typeof budgetCheckOutcomes[number];

/**
 * A failed step. An HTTP refusal carries kind `http` and its status; a thrown cause (timeout, transport, identity) is kept
 * as `cause` so the log can report its kind.
 */
export class BudgetCheckError extends Error {
  readonly reason: BudgetCheckFailure;
  readonly kind?: 'http';
  readonly statusCode?: number;
  /** For a 429: how long Azure asked us to wait, when it said. */
  readonly retryAfterMs?: number;

  constructor(reason: BudgetCheckFailure, options: { statusCode?: number; retryAfterMs?: number; cause?: unknown } = {}) {
    super('Azure budget check failed: ' + reason, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'BudgetCheckError';
    this.reason = reason;
    if (options.statusCode !== undefined) {
      this.kind = 'http';
      this.statusCode = options.statusCode;
    }
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

function refused(reason: 'budget_read' | 'cost_query', response: Response) {
  const wait = response.status === 429 ? azureRetryAfterMs(response) : undefined;
  return new BudgetCheckError(reason, { statusCode: response.status, ...(wait === undefined ? {} : { retryAfterMs: wait }) });
}

async function step<T>(reason: BudgetCheckFailure, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AzureUsageError && error.statusCode === 429) {
      const step = error.reason === 'cost_cooldown' || error.reason === 'budget_cooldown' ? error.reason : reason;
      throw new BudgetCheckError(step, { statusCode: 429, retryAfterMs: error.retryAfterMs ?? 0 });
    }
    throw error instanceof BudgetCheckError ? error : new BudgetCheckError(reason, { cause: error });
  }
}

interface ArmBudgetReaderOptions {
  resourceId: string;
  getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  fetcher?: typeof fetch;
  quotaFetch?: AzureQuotaFetch;
  onAccessDenied?: (kind: 'group' | 'budget', id: string) => Promise<void>;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJson(response: Response): Promise<unknown> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxResponseBytes) {
    await response.body?.cancel();
    throw new Error('Azure budget response was too large');
  }
  if (!response.body) throw new Error('Azure budget response was empty');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) throw new Error('Azure budget response was too large');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as unknown; }
  catch { throw new Error('Azure budget response was invalid'); }
}

export function createArmBudgetReader({
  resourceId,
  getToken,
  quotaFetch,
  onAccessDenied,
  fetcher = quotaFetch ?? fetch,
}: ArmBudgetReaderOptions): BudgetReader {
  if (!budgetResourceIdPattern.test(resourceId)) throw new Error('Invalid Azure budget resource ID');
  const scope = resourceId.slice(0, resourceId.toLowerCase().indexOf('/providers/'));
  const url = new URL(`https://management.azure.com${resourceId}`);
  url.searchParams.set('api-version', apiVersion);

  async function checkAccess(response: Response, reason: 'budget_read' | 'cost_query') {
    if (response.ok && !response.redirected) return;
    await response.body?.cancel().catch(() => undefined);
    if (!response.redirected && [401, 403, 404].includes(response.status)) {
      if (reason === 'budget_read') await onAccessDenied?.('budget', resourceId);
      else await onAccessDenied?.('group', scope);
    }
    throw refused(reason, response);
  }

  return {
    async read(signal, at) {
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      const boundedSignal = AbortSignal.any([signal, timeout]);
      // An alert always requires a fresh UTC cost query. Skip even the resource GET while that query is blocked.
      if (quotaFetch) await step('cost_query', () => quotaFetch.checkCost(scope, boundedSignal));
      const token = await step('token', () => getToken(armScope, boundedSignal));
      if (!token.trim() || /[\r\n]/u.test(token)) throw new BudgetCheckError('token');
      const response = await step('budget_read', () => fetcher(url, {
        headers: { Authorization: ['Bear', 'er'].join('') + ' ' + token, Accept: 'application/json' },
        redirect: 'error',
        signal: boundedSignal,
      }));
      await checkAccess(response, 'budget_read');
      const result = await step('budget_response', () => readJson(response));
      if (!object(result) || !object(result.properties)) throw new BudgetCheckError('budget_response');
      const properties = result.properties;
      if (properties.timeGrain !== 'Monthly' || properties.category !== 'Cost' || !object(properties.timePeriod)) {
        throw new BudgetCheckError('budget_unsupported');
      }
      const start = Date.parse(String(properties.timePeriod.startDate));
      const end = properties.timePeriod.endDate == null ? Infinity : Date.parse(String(properties.timePeriod.endDate));
      if (!Number.isFinite(start) || Number.isNaN(end) || end < start || !Number.isFinite(at.getTime())) {
        throw new BudgetCheckError('budget_period');
      }
      if (at.getTime() < start || at.getTime() > end) return 'outside_budget_period';
      const currency = object(properties.currentSpend) ? properties.currentSpend.unit : undefined;
      const amount = properties.amount;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 ||
          typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency)) {
        throw new BudgetCheckError('budget_amount');
      }
      const month = at.toISOString().slice(0, 7);
      const from = month + '-01T00:00:00Z';
      const costs = await step('cost_query', () => queryAzureActualCost(scope, from, at.toISOString(), token, fetcher,
        boundedSignal, 'Daily', object(properties.filter) ? properties.filter : undefined));
      if (costs.status === 204) return 'no_costs';
      await checkAccess(costs, 'cost_query');
      const resultRows = await step('cost_response', () => readJson(costs));
      const data = object(resultRows) ? resultRows.properties : null;
      if (!object(data) || !Array.isArray(data.rows) || !Array.isArray(data.columns)) {
        throw new BudgetCheckError('cost_response');
      }
      if (data.nextLink) throw new BudgetCheckError('cost_paged');
      if (!data.rows.length) return 'no_costs';
      const names = data.columns.map(column => object(column) ? column.name : null);
      const cost = names.findIndex(name => typeof name === 'string' && /^(PreTaxCost|Cost|totalCost|CostInBillingCurrency)$/iu.test(name));
      const day = names.indexOf('UsageDate');
      const unit = names.indexOf('Currency');
      if (cost < 0 || day < 0 || unit < 0) throw new BudgetCheckError('cost_columns');
      const firstDay = Number(month.replace('-', '') + '01');
      const lastDay = Number(at.toISOString().slice(0, 10).replaceAll('-', ''));
      const charges: [day: number, cost: number][] = [];
      for (const row of data.rows) {
        if (!Array.isArray(row)) throw new BudgetCheckError('cost_response');
        if (!Number.isInteger(row[day]) || row[day] < firstDay || row[day] > lastDay) {
          throw new BudgetCheckError('unexpected_date');
        }
        if (row[unit] !== currency) throw new BudgetCheckError('unexpected_currency');
        if (typeof row[cost] !== 'number' || !Number.isFinite(row[cost])) throw new BudgetCheckError('unexpected_amount');
        charges.push([row[day], row[cost]]);
      }
      // The same daily millionths as Usage, so both show the same state for the same charges.
      const spentMicros = [...dailyMicroTotals(charges).values()].reduce((sum, value) => sum + value, 0);
      return { amount, month, currency, currentSpend: spentMicros / 1_000_000 };
    },
  };
}

export async function recordBudgetThresholdIfReached(
  reader: BudgetReader,
  alerts: AlertActivityStore,
  signal: AbortSignal,
  now: () => Date = () => new Date(),
): Promise<BudgetCheckOutcome> {
  const current = now();
  const budget = await reader.read(signal, current);
  if (typeof budget === 'string') return budget;
  if (budget.month !== now().toISOString().slice(0, 7)) return 'month_changed';
  if (!reachesPercent(micro(budget.currentSpend), budget.amount, 80)) return 'below_threshold';
  const monthLabel = new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(current);
  const spend = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(budget.currentSpend);
  const alert: ActivityAlert = {
    type: 'budget_threshold',
    dedupeKey: `budget-80:actual:${budget.month}`,
    title: `${monthLabel} Azure budget · ${budget.currency} ${spend} of ${budget.amount} (80% reached)`,
    link: null,
  };
  return await step('alert_record', () => alerts.record(alert)) ? 'alert_recorded' : 'alert_already_recorded';
}

export interface BudgetMonitorOptions {
  intervalMs?: number;
  /** Wait after a start before the first check, so new revisions and the other start-up cost queries do not ask at once. */
  firstCheckDelayMs?: number;
  /** Tries per run; only a 429 is tried again. */
  maxAttempts?: number;
}

// Defaults: every six hours, the first check 1 to 3 minutes after the start, at most four tries per run.
const defaultIntervalMs = 6 * 60 * 60_000;
const defaultMaxAttempts = 4;
const firstCheckDelayMs = () => 60_000 + Math.floor(Math.random() * 120_000);
const minRetryMs = 5_000;
const maxRetryMs = 60 * 60_000;
const fallbackRetryMs = 60_000;

/** How long to wait before trying again, or undefined to give up this run. Never shorter than 5 s, never past an hour. */
function budgetRetryDelayMs(error: unknown, attempt: number, maxAttempts: number): number | undefined {
  if (!(error instanceof BudgetCheckError) || error.statusCode !== 429 || attempt >= maxAttempts) return undefined;
  const asked = error.retryAfterMs ?? fallbackRetryMs * 2 ** (attempt - 1);
  return Math.min(maxRetryMs, Math.max(minRetryMs, asked));
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Checks once shortly after the start and then every interval. A run that Azure refuses with 429 waits as long as Azure
 * says (5 s to 1 h) and tries again, up to `maxAttempts`, then reports once: `onChecked` or `onError`, with the tries used.
 */
export function startBudgetAlertMonitor(
  reader: BudgetReader,
  alerts: AlertActivityStore,
  onError: (error: unknown, attempts: number) => void,
  onChecked: (outcome: BudgetCheckOutcome, attempts: number) => void,
  options: BudgetMonitorOptions = {},
): () => Promise<void> {
  const intervalMs = options.intervalMs ?? defaultIntervalMs;
  const maxAttempts = options.maxAttempts ?? defaultMaxAttempts;
  const lifetime = new AbortController();
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;

  const run = async (signal: AbortSignal) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const outcome = await recordBudgetThresholdIfReached(reader, alerts, signal);
        if (!signal.aborted) onChecked(outcome, attempt);
        return;
      } catch (error) {
        if (signal.aborted) return;
        const wait = budgetRetryDelayMs(error, attempt, maxAttempts);
        if (wait === undefined) {
          onError(error, attempt);
          return;
        }
        await pause(wait, signal);
        if (signal.aborted) return;
      }
    }
  };

  const check = () => {
    if (lifetime.signal.aborted || running) return;
    controller = new AbortController();
    const activeController = controller;
    running = run(activeController.signal)
      .catch((error: unknown) => { if (!activeController.signal.aborted) onError(error, 1); })
      .finally(() => {
        if (controller === activeController) controller = undefined;
        running = undefined;
      });
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  const first = pause(options.firstCheckDelayMs ?? firstCheckDelayMs(), lifetime.signal).then(() => {
    if (lifetime.signal.aborted) return;
    check();
    timer = setInterval(check, intervalMs);
    timer.unref();
  });
  return async () => {
    lifetime.abort();
    clearInterval(timer);
    controller?.abort();
    await first;
    await running;
  };
}
