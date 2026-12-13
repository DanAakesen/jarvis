import { queryAzureActualCost } from './azure-cost.js';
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
  'token', 'budget_read', 'budget_response', 'budget_unsupported', 'budget_period', 'budget_amount',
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

  constructor(reason: BudgetCheckFailure, options: { statusCode?: number; cause?: unknown } = {}) {
    super('Azure budget check failed: ' + reason, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'BudgetCheckError';
    this.reason = reason;
    if (options.statusCode !== undefined) {
      this.kind = 'http';
      this.statusCode = options.statusCode;
    }
  }
}

async function step<T>(reason: BudgetCheckFailure, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof BudgetCheckError ? error : new BudgetCheckError(reason, { cause: error });
  }
}

interface ArmBudgetReaderOptions {
  resourceId: string;
  getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  fetcher?: typeof fetch;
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
  fetcher = fetch,
}: ArmBudgetReaderOptions): BudgetReader {
  if (!budgetResourceIdPattern.test(resourceId)) throw new Error('Invalid Azure budget resource ID');
  const url = new URL(`https://management.azure.com${resourceId}`);
  url.searchParams.set('api-version', apiVersion);

  return {
    async read(signal, at) {
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      const boundedSignal = AbortSignal.any([signal, timeout]);
      const token = await step('token', () => getToken(armScope, boundedSignal));
      if (!token.trim() || /[\r\n]/u.test(token)) throw new BudgetCheckError('token');
      const response = await step('budget_read', () => fetcher(url, {
        headers: { Authorization: ['Bear', 'er'].join('') + ' ' + token, Accept: 'application/json' },
        redirect: 'error',
        signal: boundedSignal,
      }));
      if (response.redirected || !response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new BudgetCheckError('budget_read', { statusCode: response.status });
      }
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
      const scope = resourceId.slice(0, resourceId.toLowerCase().indexOf('/providers/'));
      const costs = await step('cost_query', () => queryAzureActualCost(scope, from, at.toISOString(), token, fetcher,
        boundedSignal, 'Daily', object(properties.filter) ? properties.filter : undefined));
      if (costs.status === 204) return 'no_costs';
      if (!costs.ok || costs.redirected) {
        await costs.body?.cancel().catch(() => undefined);
        throw new BudgetCheckError('cost_query', { statusCode: costs.status });
      }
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
      let currentSpend = 0;
      for (const row of data.rows) {
        if (!Array.isArray(row)) throw new BudgetCheckError('cost_response');
        if (!Number.isInteger(row[day]) || row[day] < firstDay || row[day] > lastDay) {
          throw new BudgetCheckError('unexpected_date');
        }
        if (row[unit] !== currency) throw new BudgetCheckError('unexpected_currency');
        if (typeof row[cost] !== 'number' || !Number.isFinite(row[cost])) throw new BudgetCheckError('unexpected_amount');
        currentSpend += row[cost];
      }
      return { amount, month, currency, currentSpend };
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
  if (budget.currentSpend / budget.amount < 0.8) return 'below_threshold';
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

export function startBudgetAlertMonitor(
  reader: BudgetReader,
  alerts: AlertActivityStore,
  onError: (error: unknown) => void,
  onChecked: (outcome: BudgetCheckOutcome) => void,
  intervalMs = 6 * 60 * 60_000,
): () => Promise<void> {
  let stopped = false;
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;

  const check = () => {
    if (stopped || running) return;
    controller = new AbortController();
    const activeController = controller;
    running = recordBudgetThresholdIfReached(reader, alerts, activeController.signal)
      .then(outcome => { if (!activeController.signal.aborted) onChecked(outcome); })
      .catch((error: unknown) => { if (!activeController.signal.aborted) onError(error); })
      .finally(() => {
        if (controller === activeController) controller = undefined;
        running = undefined;
      });
  };
  check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    controller?.abort();
    await running;
  };
}
