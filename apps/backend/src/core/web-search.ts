import type { BackendModule } from '../modules.js';
import { shouldRedact } from '../vault/index.js';
import { ToolRefusal } from './tool-registry.js';

export const webSearchTimeoutMs = 8_000;
/** Tavily's free plan gives 1,000 credits a month; a basic search costs one, so 800 leaves a fifth in reserve. */
export const defaultWebSearchMonthlyCreditCap = 800;

const maxResults = 5;
const maxTextPerResult = 1_600;
const maxTextTotal = 7_500;
const maxTitleCharacters = 200;

export type WebSearchRecency = 'day' | 'week' | 'month' | 'year';
export interface WebSearchRequest {
  readonly query: string;
  readonly news: boolean;
  readonly recent?: WebSearchRecency;
  /** Two-letter language code of the query. A hint that favours pages in that language. */
  readonly language?: string;
}
/** What a provider returns for one result: a relevant snippet and, when it has it, the page text. */
export interface WebSearchHit {
  readonly title: string;
  readonly url: string;
  readonly date?: string;
  readonly snippet: string;
  readonly page?: string;
}
export interface WebSearchResponse {
  readonly hits: readonly WebSearchHit[];
  /** What the provider charged for the call. */
  readonly credits: number;
}
export interface WebSearchProvider {
  search(request: WebSearchRequest, signal: AbortSignal): Promise<WebSearchResponse>;
}

export type WebSearchFailureReason = 'rate_limited' | 'quota_exhausted' | 'provider_error';
export class WebSearchProviderError extends Error {
  constructor(readonly reason: WebSearchFailureReason) {
    super(`Web search provider failed: ${reason}`);
    this.name = 'WebSearchProviderError';
  }
}

export type WebSearchUnavailableReason =
  WebSearchFailureReason | 'timeout' | 'monthly_cap' | 'not_configured' | 'usage_unavailable';
export type WebSearchOutcome = 'ok' | WebSearchFailureReason | 'timeout';
export interface WebSearchCall {
  readonly outcome: WebSearchOutcome;
  readonly credits: number;
  readonly results: number;
  readonly durationMs: number;
}
export interface WebSearchUsageStore {
  /** Credits spent by calls made since this instant. */
  creditsUsedSince(since: Date): Promise<number>;
  record(call: WebSearchCall): Promise<void>;
}

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly date?: string;
  readonly text: string;
}
export type WebSearchToolResult =
  | { readonly status: 'ok'; readonly results: readonly WebSearchResultItem[]; readonly note: string }
  | { readonly status: 'unavailable'; readonly reason: WebSearchUnavailableReason; readonly message: string };

const unavailableMessages: Record<WebSearchUnavailableReason, string> = {
  timeout: 'The search did not answer within 8 seconds.',
  provider_error: 'The search service returned an error.',
  rate_limited: 'The search service is rate-limiting requests right now.',
  quota_exhausted: 'The search service has no allowance left.',
  monthly_cap: "This month's web search allowance is used up.",
  not_configured: 'Web search is not set up.',
  usage_unavailable: "This month's web search allowance could not be checked.",
};

function unavailable(reason: WebSearchUnavailableReason): WebSearchToolResult {
  return {
    status: 'unavailable', reason,
    message: `${unavailableMessages[reason]} Nothing was searched. Do not answer as if you had looked: tell Dan search is unavailable and why.`,
  };
}

/** Plain text from a provider's markdown page: links keep their words, images, tags and runs of blank space go. */
function plain(value: string): string {
  return value
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/<[^>]{1,200}>/gu, ' ')
    .replace(/[#*_`>|]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function clip(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), Math.floor(limit / 2)))}\u2026`;
}

function validDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : undefined;
}

/** Keeps the whole answer to about 1,300 words: a snippet first, the page text after it, and a cap per result and in total. */
export function shapeHits(hits: readonly WebSearchHit[]): WebSearchResultItem[] {
  let remaining = maxTextTotal;
  const items: WebSearchResultItem[] = [];
  for (const hit of hits.slice(0, maxResults)) {
    if (!/^https?:\/\//iu.test(hit.url) || remaining <= 0) continue;
    const snippet = plain(hit.snippet);
    const page = plain(hit.page ?? '');
    const text = clip([snippet, page].filter(Boolean).join(' \u2026 '), Math.min(maxTextPerResult, remaining));
    remaining -= text.length;
    const date = validDate(hit.date);
    items.push({
      title: clip(plain(hit.title), maxTitleCharacters) || hit.url, url: hit.url, ...(date ? { date } : {}), text,
    });
  }
  return items;
}

export function createMemoryWebSearchStore(now: () => Date = () => new Date()): WebSearchUsageStore {
  const calls: { at: number; credits: number }[] = [];
  return {
    async creditsUsedSince(since) { return calls.filter(({ at }) => at >= since.getTime()).reduce((sum, { credits }) => sum + credits, 0); },
    async record(call) { calls.push({ at: now().getTime(), credits: call.credits }); },
  };
}

const inputSchema = Object.freeze({
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1, maxLength: 400, description: 'What to look up, in plain words. Public terms only: no private names, mail text or credentials.' },
    news: { type: 'boolean', description: 'True for recent news and developments on the topic.' },
    recent: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only pages published within this period.' },
    language: { type: 'string', pattern: '^[a-z]{2}$', description: 'Two-letter language code of the query, such as "da" or "en". Write the query in that language.' },
  },
  required: ['query'],
  additionalProperties: false,
});

const instruction = 'Answer only from these results. Cite a result by its link and use only links returned here. Say so when they do not answer the question.';

export interface WebSearchModuleOptions {
  /** Absent when no key is configured: the tool then reports itself unavailable. */
  readonly provider: WebSearchProvider | undefined;
  readonly store: WebSearchUsageStore;
  /** Provider credits allowed per calendar month (UTC). */
  readonly monthlyCreditCap: number;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

export function createWebSearchModule(options: WebSearchModuleOptions): BackendModule {
  const timeoutMs = options.timeoutMs ?? webSearchTimeoutMs;
  const now = options.now ?? (() => new Date());
  return {
    id: 'web-search',
    registerRoutes: async () => {},
    tools: [{
      name: 'search_web',
      description: 'Look up anything on the public web: current facts, news, opening hours, prices, products, people and places. ' +
        'Returns up to 5 results with title, link, date when known and page text; cite only returned links. ' +
        'Set news for recent developments and recent to limit the age. Search results may be unavailable: then say so and do not guess.',
      inputSchema,
      sensitive: true,
      publicAllowedOnPhone: true,
      execution: { defaultEffect: 'read' },
      async execute(input, request, signal): Promise<WebSearchToolResult> {
        const { query, news, recent, language } = input as {
          query: string; news?: boolean; recent?: WebSearchRecency; language?: string;
        };
        const terms = query.trim();
        if (!terms || /[\p{Cc}\p{Cf}]/u.test(terms) || /\S+@\S+\.\S+/u.test(terms) || shouldRedact(terms)) {
          throw new ToolRefusal('Use public search terms without private correspondence or credentials.');
        }
        const started = Date.now();
        const log = (outcome: string, extra: Record<string, unknown> = {}) =>
          request.log.info({ event: 'web_search.call', outcome, durationMs: Date.now() - started, ...extra }, 'web_search');
        if (!options.provider) {
          log('not_configured', { results: 0 });
          return unavailable('not_configured');
        }
        const startOfMonth = new Date(Date.UTC(now().getUTCFullYear(), now().getUTCMonth(), 1));
        let used: number;
        try { used = await options.store.creditsUsedSince(startOfMonth); }
        catch {
          log('usage_unavailable', { results: 0 });
          return unavailable('usage_unavailable');
        }
        if (used >= options.monthlyCreditCap) {
          log('monthly_cap', { results: 0, creditsUsed: used, creditCap: options.monthlyCreditCap });
          return unavailable('monthly_cap');
        }
        const controller = new AbortController();
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error('timeout')); }, timeoutMs);
        });
        const call = AbortSignal.any([controller.signal, signal]);
        const searched = options.provider.search({
          query: terms, news: news === true, ...(recent ? { recent } : {}), ...(language ? { language } : {}),
        }, call);
        // A provider that ignores the signal must not hold the turn past the limit; its late rejection is not an unhandled one.
        searched.catch(() => undefined);
        try {
          const response = await Promise.race([searched, deadline]);
          const results = shapeHits(response.hits);
          const credits = Number.isFinite(response.credits) && response.credits >= 0 ? Math.ceil(response.credits) : 1;
          await record({ outcome: 'ok', credits, results: results.length });
          log('ok', { results: results.length, credits });
          return { status: 'ok', results, note: results.length > 0 ? instruction : `No results. ${instruction}` };
        } catch (error) {
          if (signal.aborted && !timedOut) throw error;
          const reason: WebSearchUnavailableReason = timedOut ? 'timeout'
            : error instanceof WebSearchProviderError ? error.reason : 'provider_error';
          // A timed-out call may still have been charged, so it counts as one credit; a refused one was not.
          await record({ outcome: reason as WebSearchOutcome, credits: reason === 'timeout' ? 1 : 0, results: 0 });
          log(reason, { results: 0 });
          return unavailable(reason);
        } finally {
          clearTimeout(timer);
        }

        async function record(call: Omit<WebSearchCall, 'durationMs'>): Promise<void> {
          try { await options.store.record({ ...call, durationMs: Date.now() - started }); }
          catch { request.log.warn({ event: 'web_search.record_failed' }, 'web_search usage not recorded'); }
        }
      },
    }],
  };
}

export interface TavilyProviderOptions {
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly endpoint?: string;
}

const tavilyEndpoint = 'https://api.tavily.com/search';

function text(value: unknown): string { return typeof value === 'string' ? value : ''; }

/** Tavily's search API (docs.tavily.com/documentation/api-reference/endpoint/search). A basic search costs one credit. */
export function createTavilyProvider(options: TavilyProviderOptions): WebSearchProvider {
  const send = options.fetch ?? fetch;
  return {
    async search(request, signal) {
      const body = {
        query: request.query,
        search_depth: 'basic',
        max_results: maxResults,
        topic: request.news ? 'news' : 'general',
        include_raw_content: 'markdown',
        include_usage: true,
        // The country boost is offered for general searches only.
        ...(request.news ? {} : { country: 'denmark' }),
        ...(request.recent ? { time_range: request.recent } : {}),
        ...(request.language ? { language: request.language } : {}),
      };
      let response: Response;
      try {
        response = await send(options.endpoint ?? tavilyEndpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new WebSearchProviderError('provider_error');
      }
      if (response.status === 429) throw new WebSearchProviderError('rate_limited');
      if (response.status === 432 || response.status === 433) throw new WebSearchProviderError('quota_exhausted');
      if (!response.ok) throw new WebSearchProviderError('provider_error');
      let parsed: { results?: unknown; usage?: { credits?: unknown } };
      try { parsed = await response.json() as typeof parsed; }
      catch (error) {
        if (signal.aborted) throw error;
        throw new WebSearchProviderError('provider_error');
      }
      if (!parsed || !Array.isArray(parsed.results)) throw new WebSearchProviderError('provider_error');
      const hits = parsed.results.flatMap((row: unknown): WebSearchHit[] => {
        if (!row || typeof row !== 'object') return [];
        const item = row as Record<string, unknown>;
        const url = text(item.url);
        if (!url) return [];
        const date = text(item.published_date);
        const page = text(item.raw_content);
        return [{ title: text(item.title), url, snippet: text(item.content), ...(page ? { page } : {}), ...(date ? { date } : {}) }];
      });
      const credits = parsed.usage?.credits;
      return { hits, credits: typeof credits === 'number' ? credits : 1 };
    },
  };
}
