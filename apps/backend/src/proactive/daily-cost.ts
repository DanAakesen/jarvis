import {
  azureRetryAfterMs,
  azureRetryScope,
  queryAzureActualCost,
  readCappedJson,
  type AzureUsageFailure, type AzureBill, type AzureTotal,
} from '../operations/azure-cost.js';
import type { UsagePart } from '../operations/usage-cache.js';
import type { PiProactiveEvidence, PiProactiveReceipt } from '../pi/store.js';
import { dayKey, localTimeLabel } from './time.js';

export type DailyCostScope = 'subscription' | 'group';

export interface DailyCostLogEvent {
  readonly reason:
    | 'daily_cost_retry'
    | 'daily_cost_fallback'
    | 'daily_cost_recovered'
    | 'daily_cost_exhausted'
    | 'daily_cost_delivery'
    | 'daily_cost_receipts';
  readonly scope?: DailyCostScope | 'token' | 'delivery' | 'receipts';
  readonly failure?: AzureUsageFailure | 'delivery' | 'receipts';
  readonly kind?: 'http' | 'auth' | 'transport' | 'protocol' | 'timeout' | 'internal';
  readonly retryScope?: 'shared' | 'entity';
  readonly statusCode?: number;
  readonly attempt?: number;
  readonly retryAfterMs?: number;
  readonly delayMs?: number;
  readonly unsettled?: number;
}

export interface DailyCostMessage {
  readonly runId: string;
  readonly kind: 'complete' | 'fallback' | 'recovery';
  readonly text: string;
  readonly subscriptionSummary: string;
  readonly evidence: readonly PiProactiveEvidence[];
}

export interface DailyCostOptions {
  subscription: string;
  group: string;
  readCost?: (scope: DailyCostScope, at: Date) => Promise<UsagePart<AzureBill> | UsagePart<AzureTotal>>;
  token(signal: AbortSignal): Promise<string>;
  deliver(day: string, report: DailyCostMessage, signal: AbortSignal): Promise<void>;
  warn(event: DailyCostLogEvent): void;
  info?: (event: DailyCostLogEvent) => void;
  readReceipts?: (since: Date, signal: AbortSignal) => Promise<readonly PiProactiveReceipt[]>;
  now?: () => Date;
  fetcher?: typeof fetch;
  firstTickDelayMs?: number;
  maxAttemptsPerDay?: number;
}

interface QueryResult {
  properties?: { columns?: unknown; rows?: unknown; nextLink?: unknown };
}

type SettledOutcome = {
  readonly kind: 'ok' | 'no_data' | 'access_denied';
  readonly text: string;
  readonly month: string;
  readonly asOf: string;
};

type TransientFailure = {
  readonly kind: 'transient';
  readonly failure: AzureUsageFailure;
  readonly errorKind: 'http' | 'transport' | 'protocol' | 'timeout';
  readonly receivedAtMs: number;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly retryScope?: 'shared' | 'entity';
};

type QueryOutcome = SettledOutcome | TransientFailure;

interface LastKnownCost {
  readonly formatted: string;
  readonly month: string;
  readonly asOf: string;
}

interface ScopeState {
  settled?: SettledOutcome;
  attempts: number;
  nextAttemptAt: number;
  exhaustedLogged: boolean;
}

const POLL_INTERVAL_MS = 5 * 60_000;
const MAX_PROVIDER_RETRY_AFTER_MS = 24 * 60 * 60_000;
const EARLIER_RESULT_AGE_MS = 15 * 60_000;
const BACKOFF_MS = [5 * 60_000, 10 * 60_000, 20 * 60_000, 40 * 60_000, 60 * 60_000] as const;
const DEFAULT_MAX_ATTEMPTS_PER_DAY = 16;
const DEFAULT_FIRST_TICK_MIN_MS = 30_000;
const DEFAULT_FIRST_TICK_SPAN_MS = 60_000;
const OWNER_TIME_ZONE = 'Europe/Copenhagen';

function backoffDelayMs(attempt: number): number {
  const index = Math.max(0, Math.min(attempt - 1, BACKOFF_MS.length - 1));
  return BACKOFF_MS[index]!;
}

function boundedProviderDelayMs(retryAfterMs: number | undefined): number | undefined {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return undefined;
  return Math.min(MAX_PROVIDER_RETRY_AFTER_MS, Math.ceil(retryAfterMs));
}

function retryDelayMs(attempt: number, retryAfterMs: number | undefined): number {
  const backoff = backoffDelayMs(attempt);
  const providerFloor = boundedProviderDelayMs(retryAfterMs);
  return providerFloor === undefined ? backoff : Math.max(backoff, providerFloor);
}

function safeTimestampAdd(baseMs: number, deltaMs: number): number {
  if (!Number.isFinite(baseMs) || !Number.isFinite(deltaMs) || deltaMs <= 0) return baseMs;
  const sum = baseMs + deltaMs;
  return Number.isSafeInteger(sum) ? sum : Number.MAX_SAFE_INTEGER;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function formatAsOf(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: OWNER_TIME_ZONE,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('day')} ${part('month')} ${part('hour')}:${part('minute')}`;
}

function isEarlierResult(asOf: string, reportNowMs: number): boolean {
  const observedMs = Date.parse(asOf);
  return Number.isFinite(observedMs) && reportNowMs - observedMs >= EARLIER_RESULT_AGE_MS;
}

function formatSettledTime(asOf: string, today: string): string {
  const date = new Date(asOf);
  return dayKey(date) === today ? localTimeLabel(date) : formatAsOf(asOf);
}

async function cachedOutcome(read: NonNullable<DailyCostOptions['readCost']>, key: DailyCostScope, month: string,
  now: () => Date, remember: (value: LastKnownCost) => void): Promise<QueryOutcome> {
  const at = now();
  const result = await read(key, at);
  if (result.status === 'not_connected') {
    return { kind: 'access_denied', text: 'Billing access unavailable', month, asOf: result.checkedAt };
  }
  if (result.status === 'ok' && result.stale && result.currency && result.from === month + '-01') {
    const formatted = new Intl.NumberFormat('en-GB', { style: 'currency', currency: result.currency, currencyDisplay: 'code' });
    remember({ formatted: formatted.format(result.total), month, asOf: result.fetchedAt });
  }
  // Do not settle a stale answer. The existing fallback and recovery state machine owns delivery.
  if (result.status !== 'ok' || result.stale || result.from !== month + '-01' || result.to !== dayKey(at)) {
    return { kind: 'transient', failure: 'cost_query', errorKind: 'transport', receivedAtMs: now().getTime() };
  }
  if (!result.currency) return { kind: 'no_data', text: 'No billing data posted yet', month, asOf: result.fetchedAt };
  const formatted = new Intl.NumberFormat('en-GB', { style: 'currency', currency: result.currency, currencyDisplay: 'code' });
  return { kind: 'ok', text: formatted.format(result.total), month, asOf: result.fetchedAt };
}

async function queryCost(
  scope: string,
  from: string,
  month: string,
  now: () => Date,
  token: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
  stopSignal: AbortSignal,
): Promise<QueryOutcome> {
  const asOf = now().toISOString();
  let response: Response;
  try {
    response = await queryAzureActualCost(scope, from, asOf, token, fetcher, signal);
  } catch (error) {
    if (stopSignal.aborted) throw error;
    return {
      kind: 'transient',
      failure: 'cost_query',
      errorKind: isTimeoutError(error) ? 'timeout' : 'transport',
      receivedAtMs: now().getTime(),
    };
  }
  const receivedAtMs = now().getTime();

  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'access_denied', text: 'Billing access unavailable', month, asOf };
  }
  if (response.status === 204) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'no_data', text: 'No billing data posted yet', month, asOf };
  }
  if (response.redirected || !response.ok) {
    const retryAfterMs = response.status === 429 || response.status === 503
      ? azureRetryAfterMs(response, receivedAtMs)
      : undefined;
    const retryScope = response.status === 429 || (response.status === 503 && retryAfterMs !== undefined && retryAfterMs > 0)
      ? azureRetryScope(response, receivedAtMs)
      : undefined;
    await response.body?.cancel().catch(() => undefined);
    return {
      kind: 'transient',
      failure: 'cost_query',
      errorKind: 'http',
      receivedAtMs,
      statusCode: response.status,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(retryScope === undefined ? {} : { retryScope }),
    };
  }

  let parsed: unknown;
  try {
    parsed = await readCappedJson(response);
  } catch (error) {
    if (stopSignal.aborted) throw error;
    return {
      kind: 'transient',
      failure: 'cost_response',
      errorKind: isTimeoutError(error) ? 'timeout' : 'protocol',
      receivedAtMs: now().getTime(),
    };
  }

  const data = parsed && typeof parsed === 'object' ? (parsed as QueryResult).properties : undefined;
  if (!data || typeof data !== 'object' || !Array.isArray(data.rows)) {
    return { kind: 'transient', failure: 'cost_response', errorKind: 'protocol', receivedAtMs };
  }
  if (data.nextLink) {
    return { kind: 'transient', failure: 'cost_paged', errorKind: 'protocol', receivedAtMs };
  }
  if (!data.rows.length) {
    return { kind: 'no_data', text: 'No billing data posted yet', month, asOf };
  }
  if (!Array.isArray(data.columns)) {
    return { kind: 'transient', failure: 'cost_columns', errorKind: 'protocol', receivedAtMs };
  }
  const columns = data.columns.map((column) =>
    column && typeof column === 'object' && typeof (column as { name?: unknown }).name === 'string'
      ? (column as { name: string }).name
      : '');
  const amount = columns.findIndex((name) => /^(PreTaxCost|Cost|totalCost|CostInBillingCurrency)$/iu.test(name));
  const currency = columns.findIndex((name) => name.toLowerCase() === 'currency');
  if (amount < 0 || currency < 0) {
    return { kind: 'transient', failure: 'cost_columns', errorKind: 'protocol', receivedAtMs };
  }

  const parts: string[] = [];
  for (const row of data.rows) {
    if (!Array.isArray(row)) {
      return { kind: 'transient', failure: 'cost_response', errorKind: 'protocol', receivedAtMs };
    }
    const value = row[amount];
    const unit = row[currency];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { kind: 'transient', failure: 'unexpected_amount', errorKind: 'protocol', receivedAtMs };
    }
    if (typeof unit !== 'string' || !/^[A-Z]{3}$/u.test(unit)) {
      return { kind: 'transient', failure: 'unexpected_currency', errorKind: 'protocol', receivedAtMs };
    }
    parts.push(new Intl.NumberFormat('en-GB', { style: 'currency', currency: unit, currencyDisplay: 'code' }).format(value));
  }
  return { kind: 'ok', text: parts.join(', '), month, asOf };
}

export function createDailyCostReport(options: DailyCostOptions) {
  const subscriptionScope = '/subscriptions/' + encodeURIComponent(options.subscription);
  const scopePaths: Record<DailyCostScope, string> = {
    subscription: subscriptionScope,
    group: subscriptionScope + '/resourceGroups/' + encodeURIComponent(options.group),
  };
  const scopeOrder: readonly DailyCostScope[] = ['subscription', 'group'];
  const maxAttemptsPerDay = Math.max(1, options.maxAttemptsPerDay ?? DEFAULT_MAX_ATTEMPTS_PER_DAY);
  const currentNow = () => options.now?.() ?? new Date();
  const controller = new AbortController();

  let stateDay: string | undefined;
  let hydrated = false;
  let completeDelivered = false;
  let fallbackDelivered = false;
  let sharedCooldownUntil = 0;
  let providerSharedCooldownUntil = 0;
  let tokenAttempts = 0;
  let tokenNextAttemptAt = 0;
  let receiptAttempts = 0;
  let receiptsNextAttemptAt = 0;
  const providerScopeCooldownUntil: Record<DailyCostScope, number> = { subscription: 0, group: 0 };
  const scopes: Record<DailyCostScope, ScopeState> = {
    subscription: { attempts: 0, nextAttemptAt: 0, exhaustedLogged: false },
    group: { attempts: 0, nextAttemptAt: 0, exhaustedLogged: false },
  };
  const lastKnown: Partial<Record<DailyCostScope, LastKnownCost>> = {};

  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<void> | undefined;

  function recordLastKnown(scope: DailyCostScope, next: LastKnownCost) {
    const existing = lastKnown[scope];
    if (!existing || existing.month !== next.month || Date.parse(next.asOf) > Date.parse(existing.asOf)) {
      lastKnown[scope] = next;
    }
  }

  function resetDay(today: string, monthKey: string, nowMs: number) {
    stateDay = today;
    hydrated = false;
    completeDelivered = false;
    fallbackDelivered = false;
    sharedCooldownUntil = providerSharedCooldownUntil > nowMs ? providerSharedCooldownUntil : 0;
    tokenAttempts = 0;
    tokenNextAttemptAt = 0;
    receiptAttempts = 0;
    receiptsNextAttemptAt = 0;
    for (const key of scopeOrder) {
      const providerFloor = providerScopeCooldownUntil[key] > nowMs ? providerScopeCooldownUntil[key] : 0;
      scopes[key] = { attempts: 0, nextAttemptAt: providerFloor, exhaustedLogged: false };
      if (lastKnown[key] && lastKnown[key]!.month !== monthKey) {
        delete lastKnown[key];
      }
    }
  }

  function hydrateFromReceipts(
    receipts: readonly PiProactiveReceipt[],
    today: string,
    monthKey: string,
    nowIso: string,
  ) {
    const completeRunId = 'azure-cost:' + today;
    const fallbackRunId = completeRunId + ':fallback';
    const nowMs = Date.parse(nowIso);
    for (const receipt of receipts) {
      if (receipt.runId === completeRunId) completeDelivered = true;
      if (receipt.runId === fallbackRunId) fallbackDelivered = true;
      for (const entry of receipt.evidence) {
        if (entry.source !== 'azure-cost') continue;
        if (entry.ref !== 'subscription' && entry.ref !== 'group') continue;
        if (entry.identity !== monthKey) continue;
        if (!entry.observedAt) continue;
        const observedMs = Date.parse(entry.observedAt);
        if (!Number.isFinite(observedMs) || observedMs > nowMs) continue;
        const label = entry.label.trim();
        if (!label || label.length > 120) continue;
        const status = entry.materialHash;
        if (status !== 'ok' && status !== 'no_data' && status !== 'access_denied') continue;
        if (status === 'ok') {
          recordLastKnown(entry.ref, { formatted: label, month: monthKey, asOf: entry.observedAt });
        }
        if (receipt.runId === fallbackRunId) {
          const current = scopes[entry.ref].settled;
          if (!current || observedMs > Date.parse(current.asOf)) {
            scopes[entry.ref].settled = { kind: status, text: label, month: monthKey, asOf: entry.observedAt };
          }
        }
      }
    }
  }

  function buildEvidence(): PiProactiveEvidence[] {
    const entries: PiProactiveEvidence[] = [];
    for (const key of scopeOrder) {
      const settled = scopes[key].settled;
      if (!settled) continue;
      entries.push({
        source: 'azure-cost',
        ref: key,
        identity: settled.month,
        label: settled.text,
        observedAt: settled.asOf,
        verifiedAt: settled.asOf,
        origin: 'event',
        materialHash: settled.kind,
      });
    }
    return entries;
  }

  function formatScopeLine(
    key: DailyCostScope,
    monthKey: string,
    period: string,
    today: string,
    reportNowMs: number,
  ): string {
    const settled = scopes[key].settled;
    if (settled) {
      return isEarlierResult(settled.asOf, reportNowMs)
        ? `${settled.text} (as of ${formatSettledTime(settled.asOf, today)})`
        : settled.text;
    }
    const prior = lastKnown[key];
    if (prior && prior.month === monthKey) {
      return `Billing temporarily unavailable (last known ${prior.formatted}, as of ${formatAsOf(prior.asOf)} for ${period})`;
    }
    return 'Billing temporarily unavailable';
  }

  function formatSubscriptionSummary(
    monthKey: string,
    period: string,
    today: string,
    reportNowMs: number,
    kind: DailyCostMessage['kind'],
  ): string {
    const settled = scopes.subscription.settled;
    if (settled) {
      if (isEarlierResult(settled.asOf, reportNowMs)) {
        return `${settled.text} (as of ${formatSettledTime(settled.asOf, today)}) · ${period}`;
      }
      return kind === 'recovery' ? `${settled.text} · ${period} (updated)` : `${settled.text} · ${period}`;
    }
    const prior = lastKnown.subscription;
    if (prior && prior.month === monthKey) {
      return `Billing temporarily unavailable (last known ${prior.formatted}, as of ${formatAsOf(prior.asOf)}) · ${period}`;
    }
    return `Billing temporarily unavailable · ${period}`;
  }

  function buildMessage(today: string, monthKey: string, now: Date, kind: DailyCostMessage['kind']): DailyCostMessage {
    const month = new Intl.DateTimeFormat('en-GB', { month: 'long', timeZone: OWNER_TIME_ZONE }).format(now);
    const period = month + ' so far';
    const reportNowMs = now.getTime();
    const anySettled = scopeOrder.some((key) => scopes[key].settled !== undefined);
    const header = kind === 'recovery'
      ? `Azure costs · ${period} (updated)`
      : kind === 'fallback'
        ? `Azure costs · ${period} (${anySettled ? 'partial' : 'temporarily unavailable'})`
        : `Azure costs · ${period}`;
    const subscriptionLine = formatScopeLine('subscription', monthKey, period, today, reportNowMs);
    const groupLine = formatScopeLine('group', monthKey, period, today, reportNowMs);
    const runId = kind === 'fallback' ? `azure-cost:${today}:fallback` : `azure-cost:${today}`;
    return {
      runId,
      kind,
      text: [header, 'Subscription: ' + subscriptionLine, options.group + ': ' + groupLine].join('\n'),
      subscriptionSummary: formatSubscriptionSummary(monthKey, period, today, reportNowMs, kind),
      evidence: buildEvidence(),
    };
  }

  async function run() {
    const now = currentNow();
    const nowMs = now.getTime();
    const today = dayKey(now);
    const local = localTimeLabel(now);
    if (local < '09:00' || local >= '22:00' || controller.signal.aborted) return;

    const monthKey = today.slice(0, 7);
    if (stateDay !== today) resetDay(today, monthKey, nowMs);
    if (completeDelivered) return;

    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);

    if (options.readReceipts && !hydrated) {
      if (nowMs < receiptsNextAttemptAt) return;
      try {
        // Subtract one day so Copenhagen-local month boundaries near 00:00 UTC are always included.
        const since = new Date(Date.parse(monthKey + '-01T00:00:00Z') - 86_400_000);
        const receipts = await options.readReceipts(since, signal);
        hydrateFromReceipts(receipts, today, monthKey, currentNow().toISOString());
        hydrated = true;
        receiptAttempts = 0;
        receiptsNextAttemptAt = 0;
      } catch (error) {
        if (controller.signal.aborted) return;
        receiptAttempts += 1;
        const delayMs = backoffDelayMs(receiptAttempts);
        receiptsNextAttemptAt = safeTimestampAdd(currentNow().getTime(), delayMs);
        options.warn({
          reason: 'daily_cost_receipts',
          scope: 'receipts',
          failure: 'receipts',
          kind: isTimeoutError(error) ? 'timeout' : 'internal',
          attempt: receiptAttempts,
          delayMs,
        });
        return;
      }
      if (completeDelivered) return;
    }

    const queryCheckMs = currentNow().getTime();
    const unsettled = scopeOrder.filter((key) => !scopes[key].settled);
    // With the shared Usage reader, give the primary bill first use of the quota. Keep message ordering.
    const dueScopes = (options.readCost ? unsettled.reverse() : unsettled).filter((key) =>
      scopes[key].attempts < maxAttemptsPerDay &&
      queryCheckMs >= sharedCooldownUntil &&
      queryCheckMs >= scopes[key].nextAttemptAt);

    if (dueScopes.length > 0 && tokenAttempts < maxAttemptsPerDay && queryCheckMs >= tokenNextAttemptAt) {
      let token: string | undefined;
      try {
        token = options.readCost ? '' : await options.token(signal);
        tokenAttempts = 0;
        tokenNextAttemptAt = 0;
      } catch (error) {
        if (controller.signal.aborted) return;
        tokenAttempts += 1;
        const delayMs = backoffDelayMs(tokenAttempts);
        tokenNextAttemptAt = safeTimestampAdd(currentNow().getTime(), delayMs);
        options.warn({
          reason: 'daily_cost_retry',
          scope: 'token',
          failure: 'token',
          kind: isTimeoutError(error) ? 'timeout' : 'auth',
          attempt: tokenAttempts,
          delayMs,
        });
      }

      if (token !== undefined) {
        const monthStart = monthKey + '-01T00:00:00Z';
        const fetcher = options.fetcher ?? fetch;
        // Query one scope at a time so Cost Management rate limits are respected and shared throttling stops the second call.
        for (const key of dueScopes) {
          if (controller.signal.aborted) return;
          if (currentNow().getTime() < sharedCooldownUntil) break;
          const state = scopes[key];
          state.attempts += 1;
          const outcome = options.readCost
            ? await cachedOutcome(options.readCost, key, monthKey, currentNow, value => recordLastKnown(key, value))
            : await queryCost(
              scopePaths[key], monthStart, monthKey, currentNow, token, fetcher, signal, controller.signal,
            );
          if (outcome.kind !== 'transient') {
            state.settled = outcome;
            if (outcome.kind === 'ok') {
              recordLastKnown(key, { formatted: outcome.text, month: outcome.month, asOf: outcome.asOf });
            }
            continue;
          }
          const delayMs = retryDelayMs(state.attempts, outcome.retryAfterMs);
          const nextAt = safeTimestampAdd(outcome.receivedAtMs, delayMs);
          state.nextAttemptAt = Math.max(state.nextAttemptAt, nextAt);
          const providerFloor = boundedProviderDelayMs(outcome.retryAfterMs);
          if (outcome.retryScope === 'shared') {
            sharedCooldownUntil = Math.max(sharedCooldownUntil, nextAt);
            if (providerFloor !== undefined && providerFloor > 0) {
              providerSharedCooldownUntil = Math.max(
                providerSharedCooldownUntil,
                safeTimestampAdd(outcome.receivedAtMs, providerFloor),
              );
            }
          } else if (providerFloor !== undefined && providerFloor > 0) {
            providerScopeCooldownUntil[key] = Math.max(
              providerScopeCooldownUntil[key],
              safeTimestampAdd(outcome.receivedAtMs, providerFloor),
            );
          }
          options.warn({
            reason: 'daily_cost_retry',
            scope: key,
            failure: outcome.failure,
            kind: outcome.errorKind,
            ...(outcome.statusCode === undefined ? {} : { statusCode: outcome.statusCode }),
            ...(providerFloor === undefined ? {} : { retryAfterMs: providerFloor }),
            ...(outcome.retryScope === undefined ? {} : { retryScope: outcome.retryScope }),
            attempt: state.attempts,
            delayMs,
          });
          if (state.attempts >= maxAttemptsPerDay && !state.exhaustedLogged) {
            state.exhaustedLogged = true;
            options.warn({
              reason: 'daily_cost_exhausted',
              scope: key,
              failure: outcome.failure,
              attempt: state.attempts,
            });
          }
        }
      }
    }

    const reportNow = currentNow();
    const remainingUnsettled = scopeOrder.filter((key) => !scopes[key].settled);
    if (remainingUnsettled.length === 0) {
      const kind: DailyCostMessage['kind'] = fallbackDelivered ? 'recovery' : 'complete';
      const message = buildMessage(today, monthKey, reportNow, kind);
      try {
        await options.deliver(today, message, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        options.warn({
          reason: 'daily_cost_delivery',
          scope: 'delivery',
          failure: 'delivery',
          kind: isTimeoutError(error) ? 'timeout' : 'internal',
        });
        return;
      }
      completeDelivered = true;
      if (kind === 'recovery') {
        options.info?.({ reason: 'daily_cost_recovered', unsettled: 0 });
      }
      return;
    }

    if (localTimeLabel(reportNow) >= '12:00' && !fallbackDelivered) {
      const message = buildMessage(today, monthKey, reportNow, 'fallback');
      try {
        await options.deliver(today, message, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        options.warn({
          reason: 'daily_cost_delivery',
          scope: 'delivery',
          failure: 'delivery',
          kind: isTimeoutError(error) ? 'timeout' : 'internal',
        });
        return;
      }
      fallbackDelivered = true;
      options.warn({ reason: 'daily_cost_fallback', unsettled: remainingUnsettled.length });
    }
  }

  function tick(): Promise<void> {
    pending ??= run().catch((error) => {
      if (!controller.signal.aborted) {
        options.warn({
          reason: 'daily_cost_retry',
          kind: isTimeoutError(error) ? 'timeout' : 'internal',
        });
      }
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return {
    tick,
    start() {
      if (timer || startTimer) return;
      const delay = options.firstTickDelayMs ?? (
        DEFAULT_FIRST_TICK_MIN_MS + Math.floor(Math.random() * DEFAULT_FIRST_TICK_SPAN_MS)
      );
      const runTick = () => { void tick(); };
      if (delay <= 0) {
        runTick();
        timer = setInterval(runTick, POLL_INTERVAL_MS);
        timer.unref();
      } else {
        startTimer = setTimeout(() => {
          startTimer = undefined;
          if (controller.signal.aborted) return;
          runTick();
          timer = setInterval(runTick, POLL_INTERVAL_MS);
          timer.unref();
        }, delay);
        startTimer.unref();
      }
    },
    async stop() {
      clearTimeout(startTimer);
      startTimer = undefined;
      clearInterval(timer);
      timer = undefined;
      controller.abort();
      await pending;
    },
  };
}
