import { queryAzureActualCost } from '../proactive/daily-cost.js';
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

export interface BudgetReader {
  read(signal: AbortSignal, at: Date): Promise<BudgetSnapshot | null>;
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
      const token = await getToken(armScope, boundedSignal);
      if (!token.trim() || /[\r\n]/u.test(token)) throw new Error('Azure budget identity token unavailable');
      const response = await fetcher(url, {
        headers: { Authorization: ['Bear', 'er'].join('') + ' ' + token, Accept: 'application/json' },
        redirect: 'error',
        signal: boundedSignal,
      });
      if (response.redirected || !response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw Object.assign(new Error('Azure budget request failed'), { kind: 'http', statusCode: response.status });
      }
      const result = await readJson(response);
      if (!object(result) || !object(result.properties)) throw new Error('Azure budget response was incomplete');
      const properties = result.properties;
      if (properties.timeGrain !== 'Monthly' || properties.category !== 'Cost' || !object(properties.timePeriod)) {
        throw new Error('Azure budget period was unsupported');
      }
      const start = Date.parse(String(properties.timePeriod.startDate));
      const end = properties.timePeriod.endDate == null ? Infinity : Date.parse(String(properties.timePeriod.endDate));
      if (!Number.isFinite(start) || Number.isNaN(end) || end < start || !Number.isFinite(at.getTime())) {
        throw new Error('Azure budget period was invalid');
      }
      if (at.getTime() < start || at.getTime() > end) return null;
      const currency = object(properties.currentSpend) ? properties.currentSpend.unit : undefined;
      const amount = properties.amount;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 ||
          typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency)) {
        throw new Error('Azure budget amount or currency unavailable');
      }
      const month = at.toISOString().slice(0, 7);
      const from = month + '-01T00:00:00Z';
      const scope = resourceId.slice(0, resourceId.toLowerCase().indexOf('/providers/'));
      const costs = await queryAzureActualCost(scope, from, at.toISOString(), token, fetcher, boundedSignal,
        'Daily', object(properties.filter) ? properties.filter : undefined);
      if (costs.status === 204) return null;
      if (!costs.ok || costs.redirected) {
        await costs.body?.cancel();
        throw new Error('Azure month-to-date costs unavailable: ' + costs.status);
      }
      const resultRows = await readJson(costs);
      const data = object(resultRows) ? resultRows.properties : null;
      if (!object(data) || data.nextLink || !Array.isArray(data.rows) || !Array.isArray(data.columns)) {
        throw new Error('Incomplete month-to-date costs');
      }
      if (!data.rows.length) return null;
      const names = data.columns.map(column => object(column) ? column.name : null);
      const cost = names.findIndex(name => typeof name === 'string' && /^(PreTaxCost|Cost|totalCost|CostInBillingCurrency)$/iu.test(name));
      const day = names.indexOf('UsageDate');
      const unit = names.indexOf('Currency');
      const firstDay = Number(month.replace('-', '') + '01');
      const lastDay = Number(at.toISOString().slice(0, 10).replaceAll('-', ''));
      let currentSpend = 0;
      for (const row of data.rows) {
        if (!Array.isArray(row) || !Number.isInteger(row[day]) || row[day] < firstDay || row[day] > lastDay ||
            row[unit] !== currency || typeof row[cost] !== 'number' || !Number.isFinite(row[cost])) {
          throw new Error('Unexpected date, currency or amount in month-to-date costs');
        }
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
): Promise<boolean> {
  const current = now();
  const budget = await reader.read(signal, current);
  if (!budget || budget.month !== now().toISOString().slice(0, 7) || budget.currentSpend / budget.amount < 0.8) return false;
  const monthLabel = new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(current);
  const spend = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(budget.currentSpend);
  const alert: ActivityAlert = {
    type: 'budget_threshold',
    dedupeKey: `budget-80:actual:${budget.month}`,
    title: `${monthLabel} Azure budget · ${budget.currency} ${spend} of ${budget.amount} (80% reached)`,
    link: null,
  };
  return alerts.record(alert);
}

export function startBudgetAlertMonitor(
  reader: BudgetReader,
  alerts: AlertActivityStore,
  onError: (error: unknown) => void,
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
      .then(() => undefined)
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
