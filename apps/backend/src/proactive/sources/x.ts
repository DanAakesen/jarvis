import { hasCredentialMarker } from '../../core/memory-policy.js';
import { paidLookup, xPostReadDkk } from '../../core/paid-lookup.js';
import type { ProactiveSource, SourceContext, SourceFact, SourceResult, SourceStatus } from '../types.js';
import { readBoundedJson } from './bounded-json.js';
import { cleanSourceText } from './shared.js';

const unavailable = (now: Date, reason: string): SourceResult => ({
  source: 'x', state: 'unavailable', observedAt: now.toISOString(), reason, facts: [],
});

export async function searchRecentX(query: string, token: string, { now, signal }: Pick<SourceContext, 'now' | 'signal'>,
  fetcher: typeof fetch = fetch, recordReads?: (ids: string[], at: Date) => Promise<void>): Promise<SourceResult> {
  const url = new URL('https://api.x.com/2/tweets/search/recent');
  url.searchParams.set('query', query);
  url.searchParams.set('max_results', '10');
  url.searchParams.set('tweet.fields', 'created_at');
  try {
    paidLookup.getStore()?.sent();
    const response = await fetcher(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { authorization: `Bearer ${token}` }, redirect: 'error' });
    if (!response.ok) {
      // X bills the posts it returns, and a refused or failed request returns none.
      paidLookup.getStore()?.charged(0);
      await response.body?.cancel();
      const reason = response.status === 402 ? 'credits_exhausted' : response.status === 429 ? 'rate_limited' : [401, 403].includes(response.status) ? 'not_authorised' : 'read_failed';
      return unavailable(now, reason);
    }
    const body = await readBoundedJson(response);
    if (!body || typeof body !== 'object' || !('meta' in body) || !body.meta || typeof body.meta !== 'object' ||
        !('result_count' in body.meta) || typeof body.meta.result_count !== 'number' || 'errors' in body) return unavailable(now, 'read_failed');
    const rows = 'data' in body ? body.data : body.meta.result_count === 0 ? [] : null;
    if (!Array.isArray(rows)) return unavailable(now, 'read_failed');
    paidLookup.getStore()?.charged(rows.length * xPostReadDkk);
    if (recordReads) {
      const ids = rows.slice(0, 10).map(row => row?.id).filter((id): id is string => typeof id === 'string' && /^\d{1,20}$/u.test(id));
      if (ids.length) await recordReads([...new Set(ids)], now);
    }
    const facts: SourceFact[] = [];
    for (const row of rows.slice(0, 10)) {
      if (typeof row?.id !== 'string' || !/^\d{1,20}$/u.test(row.id) || typeof row.text !== 'string' ||
          hasCredentialMarker(row.text) || typeof row.created_at !== 'string' || !Number.isFinite(Date.parse(row.created_at))) continue;
      facts.push({ ref: `x:post:${row.id}`, kind: 'news', label: `X post ${row.id}`,
        text: cleanSourceText(row.text, 350), observedAt: new Date(row.created_at).toISOString() });
    }
    return { source: 'x', state: 'ok', reason: null, observedAt: now.toISOString(), facts };
  } catch { return unavailable(now, signal.aborted ? 'timeout' : 'read_failed'); }
}

type StreamStatus = Pick<SourceStatus, 'state' | 'reason' | 'observedAt'>;

/**
 * The poller's X row reports the filtered stream's live state, so the stored status PI reads matches the app. It never calls X:
 * posts arrive through the stream as events, and search_x makes its own reads.
 */
export function createXStreamSource(status?: () => StreamStatus | undefined | Promise<StreamStatus | undefined>): ProactiveSource {
  return { id: 'x', label: 'X', async read({ now, settings }) {
    if (!settings.sources.x) return unavailable(now, 'disabled');
    const live = await status?.();
    if (!live) return unavailable(now, 'no_provider');
    if (live.state === 'ok') return { source: 'x', state: 'ok', reason: null, observedAt: live.observedAt ?? now.toISOString(), facts: [] };
    return unavailable(now, live.state === 'not_run' ? 'not_connected' : live.reason ?? 'read_failed');
  } };
}
