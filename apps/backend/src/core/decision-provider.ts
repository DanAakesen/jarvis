import { jevFailureFromStatus, type JevFailure } from './jev.js';

/**
 * One place that decides where "decisions" (reflex classification, browser steps and PC
 * actions) are scored. Jev (Typesafe) and Microsoft-Decision-1.1 (Foundry) accept the same request
 * (`model`, `state`, typed `questions`) and return `answers`, so a call site only needs a target:
 * an endpoint, the `model` value and a bearer token.
 */

export const decisionProviders = ['jev', 'microsoft'] as const;
export type DecisionProviderId = typeof decisionProviders[number];

export const defaultDecisionProvider: DecisionProviderId = 'jev';
export const jevDecisionEndpoint = 'https://api.typesafe.ai/v1/systemone';
export const jevDecisionModel = 'jev-latest';
export const microsoftDecisionModel = 'Microsoft-Decision-1.1';
export const microsoftDecisionVersion = '1';
export const microsoftDecisionDeployment = 'decision-1.1';
export const microsoftDecisionPath = '/providers/microsoft/v1/systemone';
export const microsoftDecisionScope = 'https://cognitiveservices.azure.com/.default';

export interface DecisionTarget {
  readonly provider: DecisionProviderId;
  readonly endpoint: string;
  /** Jev's model alias, or the Foundry deployment name. */
  readonly model: string;
  /** Bearer token: the Jev API key or a Microsoft Entra access token. */
  readonly token: string;
}

export type DecisionTargetResolver = (signal?: AbortSignal) => Promise<DecisionTarget | undefined>;

export function isDecisionProvider(value: unknown): value is DecisionProviderId {
  return typeof value === 'string' && (decisionProviders as readonly string[]).includes(value);
}

/** A bearer token is a single bounded header value. */
export function validDecisionToken(token: unknown): token is string {
  return typeof token === 'string' && token.trim().length > 0 && token.length <= 10_000 && !/[\r\n]/u.test(token);
}

/** A resolver for a fixed Jev key; used by tests and anywhere a key is already in hand. */
export function jevKeyResolver(key: string | undefined): DecisionTargetResolver {
  return async () => validDecisionToken(key)
    ? { provider: 'jev', endpoint: jevDecisionEndpoint, model: jevDecisionModel, token: key }
    : undefined;
}

/** Reads the provider setting at most once per `ttlMs`; any failure keeps the last value (default Jev). */
export function createCachedDecisionProviderReader(
  read: () => Promise<DecisionProviderId | undefined>,
  ttlMs = 3_000,
  now: () => number = Date.now,
): () => Promise<DecisionProviderId> {
  let value: DecisionProviderId = defaultDecisionProvider;
  let readAt = Number.NEGATIVE_INFINITY;
  let pending: Promise<void> | undefined;
  return async () => {
    if (now() - readAt < ttlMs) return value;
    pending ??= read()
      .then((next) => { if (isDecisionProvider(next)) value = next; })
      .catch(() => {})
      .finally(() => { readAt = now(); pending = undefined; });
    await pending;
    return value;
  };
}

export interface DecisionResolverOptions {
  readonly getProvider: () => Promise<DecisionProviderId>;
  readonly getJevApiKey: () => Promise<string | undefined>;
  /** Foundry resource origins to try, in order; the first that does not answer 404 is remembered. */
  readonly microsoft?: {
    readonly hosts: readonly string[];
    readonly deployment: string;
    readonly getToken: (signal?: AbortSignal) => Promise<string>;
  };
  /** Called when the selected provider cannot produce a target (callers then act as if no decision was made). */
  readonly onUnavailable?: (provider: DecisionProviderId) => void;
  readonly fetcher?: typeof fetch;
}

export interface DecisionResolver {
  readonly resolve: DecisionTargetResolver;
  /** Use for standard decision requests: retries a Microsoft 404 on the next candidate host. */
  readonly fetch: typeof fetch;
  /** Single-attempt fetch bound to the underlying transport: never loops across fallback hosts on 404. */
  readonly singleAttemptFetch: typeof fetch;
}

const singleAttemptFetchByResolverFetch = new WeakMap<typeof fetch, typeof fetch>();

/**
 * Returns the single-attempt underlying `fetch` for a resolver's `decisionFetch` so single-attempt
 * callers (such as Windows v2 turns) never silently loop across Microsoft Foundry hosts on HTTP 404.
 */
export function resolveSingleAttemptDecisionFetch(fetcher: typeof fetch): typeof fetch {
  return singleAttemptFetchByResolverFetch.get(fetcher) ?? fetcher;
}

const singleAttemptMaxResponseBytes = 64 * 1024;
const singleAttemptDefaultTimeoutMs = 1_200;

async function readBoundedDecisionJson(response: Response): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > singleAttemptMaxResponseBytes) {
    throw new Error('Decision response exceeded the size limit');
  }
  if (!response.body) throw new Error('Decision response was empty');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > singleAttemptMaxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('Decision response exceeded the size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown;
}

export interface SingleAttemptDecisionSendResult {
  readonly response: { readonly answers: Readonly<Record<string, unknown>> } | JevFailure | undefined;
  readonly providerAttempts: number;
}

export interface SingleAttemptDecisionSenderOptions {
  readonly timeoutMs?: number;
}

/**
 * Creates a real single-attempt Decision request sender suitable for `runWindowsAppDecisionTurn`:
 * - Performs at most ONE HTTP attempt (`maxAttempts: 1`).
 * - Never retries HTTP 429 rate-limit responses.
 * - Never loops across Microsoft Foundry fallback hosts on HTTP 404.
 * - Returns accurate `providerAttempts` (`0` on pre-fetch abort/unavailable, `1` once dispatched)
 *   and typed `JevFailure` (`rate_limited`, `timeout`, `invalid_answer`, `network_error`, `auth`, `billing`, `http_*`).
 */
export function createSingleAttemptDecisionSender(
  resolveTarget: DecisionTargetResolver,
  fetcher: typeof fetch = fetch,
  options: SingleAttemptDecisionSenderOptions = {},
): (
  request: { readonly model?: string; readonly state: Readonly<Record<string, unknown>>; readonly questions: Readonly<Record<string, unknown>> },
  signal: AbortSignal,
  context?: { readonly maxAttempts: 1 },
) => Promise<SingleAttemptDecisionSendResult> {
  const timeoutMs = options.timeoutMs ?? singleAttemptDefaultTimeoutMs;
  const singleAttemptFetcher = resolveSingleAttemptDecisionFetch(fetcher);

  return async (request, signal) => {
    if (signal.aborted) {
      return { response: undefined, providerAttempts: 0 };
    }
    let target: DecisionTarget | undefined;
    try {
      target = await resolveTarget(signal);
    } catch {
      return { response: undefined, providerAttempts: 0 };
    }
    if (!target || signal.aborted) {
      return { response: undefined, providerAttempts: 0 };
    }

    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const body = JSON.stringify({
      ...request,
      model: target.model,
    });

    let providerAttempts = 0;
    let response: Response;
    try {
      providerAttempts += 1;
      response = await singleAttemptFetcher(target.endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: 'Bearer '.concat(target.token),
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body,
        signal: requestSignal,
      });
    } catch {
      if (signal.aborted) {
        return { response: undefined, providerAttempts };
      }
      return {
        response: {
          failure: requestSignal.aborted ? 'timeout' : 'network_error',
          provider: target.provider,
        },
        providerAttempts,
      };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {
        response: { ...jevFailureFromStatus(response.status), provider: target.provider },
        providerAttempts,
      };
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      await response.body?.cancel().catch(() => {});
      return {
        response: { failure: 'invalid_answer', provider: target.provider },
        providerAttempts,
      };
    }

    let payload: unknown;
    try {
      payload = await readBoundedDecisionJson(response);
    } catch {
      if (signal.aborted) {
        return { response: undefined, providerAttempts };
      }
      return {
        response: {
          failure: requestSignal.aborted ? 'timeout' : 'invalid_answer',
          provider: target.provider,
        },
        providerAttempts,
      };
    }

    if (
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload) ||
      !('answers' in payload) ||
      typeof payload.answers !== 'object' ||
      payload.answers === null ||
      Array.isArray(payload.answers)
    ) {
      return {
        response: { failure: 'invalid_answer', provider: target.provider },
        providerAttempts,
      };
    }

    return {
      response: { answers: payload.answers as Readonly<Record<string, unknown>> },
      providerAttempts,
    };
  };
}

export function createDecisionResolver(options: DecisionResolverOptions): DecisionResolver {
  const base = options.fetcher ?? fetch;
  const microsoft = options.microsoft;
  const urls = (microsoft?.hosts ?? []).map((host) => new URL(microsoftDecisionPath, host).toString());
  let active = 0;
  let generation = 0;

  const resolve: DecisionTargetResolver = async (signal) => {
    let provider: DecisionProviderId;
    try { provider = await options.getProvider(); } catch { provider = defaultDecisionProvider; }
    try {
      if (provider === 'microsoft') {
        if (!microsoft || urls.length === 0) throw new Error('Microsoft decisions are not configured');
        const token = await microsoft.getToken(signal);
        if (!validDecisionToken(token)) throw new Error('Microsoft decision token unavailable');
        return { provider, endpoint: urls[active]!, model: microsoft.deployment, token };
      }
      const key = await options.getJevApiKey();
      if (!validDecisionToken(key)) throw new Error('Jev API key unavailable');
      return { provider, endpoint: jevDecisionEndpoint, model: jevDecisionModel, token: key };
    } catch {
      if (!signal?.aborted) options.onUnavailable?.(provider);
      return undefined;
    }
  };

  const singleAttemptFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const index = urls.indexOf(url);
    const startGeneration = generation;
    const response = await base(input, init);
    if (index !== -1 && urls.length >= 2 && active === index && startGeneration === generation) {
      if (response.status === 404) {
        active = (index + 1) % urls.length;
        generation += 1;
      } else if (response.ok) {
        generation += 1;
      }
    }
    return response;
  }) as typeof fetch;

  const decisionFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const index = urls.indexOf(url);
    let response = await base(input, init);
    if (index === -1 || response.status !== 404 || urls.length < 2) return response;
    for (let step = 1; step < urls.length; step += 1) {
      const next = (index + step) % urls.length;
      await response.body?.cancel().catch(() => {});
      response = await base(urls[next]!, init);
      if (response.status !== 404) { active = next; generation += 1; return response; }
    }
    return response;
  }) as typeof fetch;

  singleAttemptFetchByResolverFetch.set(decisionFetch, singleAttemptFetch);
  return { resolve, fetch: decisionFetch, singleAttemptFetch };
}
