import { createHash } from 'node:crypto';
import { z } from 'zod';
import { GoogleOAuthError, type GoogleTokenProvider } from './oauth.js';

const ORIGINS = {
  calendar: { origin: 'https://www.googleapis.com', prefix: '/calendar/v3' },
  gmail: { origin: 'https://gmail.googleapis.com', prefix: '/gmail/v1' },
  drive: { origin: 'https://www.googleapis.com', prefix: '/drive/v3' },
} as const;
/** Drive's upload endpoint: only `uploadFile` uses it, and the upload session it opens must stay on it. */
const DRIVE_UPLOAD = { origin: 'https://www.googleapis.com', prefix: '/upload/drive/v3' } as const;
const REQUEST_TIMEOUT_MS = 20_000;
/** A download or upload of a whole file may take longer than an API call. */
const TRANSFER_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** The largest JSON answer a caller may ask for (a Gmail attachment arrives as base64 inside JSON). */
const MAX_REQUESTED_RESPONSE_BYTES = 200 * 1024 * 1024;

export type GoogleApi = keyof typeof ORIGINS;

export interface GoogleApiRequest {
  readonly ifMatch?: string;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly signal: AbortSignal;
  /** Checked after token acquisition, never forwarded to an already dispatched write. */
  readonly dispatchSignal?: AbortSignal;
  /** Synchronous handoff observation after token acquisition and the final abort checks. */
  readonly onDispatch?: () => void;
  /** A larger JSON answer than the default 1 MiB, for a call that returns a file's content as base64. */
  readonly maxResponseBytes?: number;
}

export interface GoogleReadSession {
  /** Local cache generation for a single access token; changes on refresh or account switch. */
  readonly cacheKey: string;
  readonly grantKey?: string;
  get(path: string): Promise<Record<string, unknown>>;
}

export interface GmailSession {
  /** Process-local credential generation, never a mailbox identity or a log field. */
  readonly cacheKey?: string;
  /** The linked Google grant, stable across access-token refreshes and different after a reconnect or account switch. Opaque, never logged. */
  readonly grantKey?: string;
  readonly scopes: readonly string[];
  call(path: string, options?: Omit<GoogleApiRequest, 'signal'>): Promise<Record<string, unknown>>;
}

export interface GoogleApiClient {
  openGmailSession?(signal: AbortSignal): Promise<GmailSession>;
  readonly calendarProviders?: readonly import('../proactive/sources/calendar-reader.js').CalendarProvider[];
  readonly calendarCounts?: (counts: import('../proactive/sources/calendar-reader.js').CalendarCounts) => void;
  openReadSession?(api: GoogleApi, signal: AbortSignal): Promise<GoogleReadSession>;
  request(api: GoogleApi, path: string, options: GoogleApiRequest): Promise<Record<string, unknown>>;
  /** A file's bytes (a media download or an export), at most `maxBytes`; a larger file fails with reason `too-large`. */
  download?(api: GoogleApi, path: string, options: { readonly signal: AbortSignal; readonly maxBytes: number }): Promise<Buffer>;
  /** Creates one Drive file with a resumable upload (metadata first, then the bytes) and returns the new file's fields. */
  uploadFile?(
    query: string, metadata: Record<string, unknown>, content: { readonly bytes: Buffer; readonly contentType: string }, signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
}

/**
 * Why Google refused, when it said so: the stored sign-in lacks the scope (`insufficient-scope`), the API is not enabled in the
 * Google Cloud project (`api-disabled`), or a download was larger than the caller allowed (`too-large`).
 */
export type GoogleApiErrorReason = 'insufficient-scope' | 'api-disabled' | 'too-large' | 'rate-limit' | 'quota';

export class GoogleApiError extends Error {
  constructor(
    readonly kind: 'throttled' | 'unavailable' | 'forbidden' | 'not-found' | 'rejected' | 'uncertain' | 'credentials-expired',
    readonly statusCode?: number,
    readonly reason?: GoogleApiErrorReason,
    /** Seconds Google asked us to wait, from a throttle's Retry-After header, bounded to 1-300. */
    readonly retryAfterSeconds?: number,
  ) {
    super('Google API request failed');
    this.name = 'GoogleApiError';
  }
}

/** Positive evidence that the resource write never reached fetch. */
export class GoogleWriteNotStarted extends GoogleApiError {
  constructor() { super('unavailable'); }
}

export interface GoogleApiClientOptions {
  readonly tokens: GoogleTokenProvider;
  readonly fetch?: typeof fetch;
}

/** The whole body, at most `maxBytes`; a longer body fails with `tooLarge`. */
async function readBytes(response: Response, maxBytes: number, tooLarge: () => GoogleApiError): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new GoogleApiError('unavailable');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof GoogleApiError) throw error;
    throw new GoogleApiError('unavailable');
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function readJson(response: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<Record<string, unknown>> {
  let text: string;
  try {
    // Over the limit stays `unavailable` for every caller, and says why, so a caller that set the limit can answer it as a size refusal.
    text = new TextDecoder('utf-8', { fatal: false }).decode(await readBytes(response, maxBytes, () => new GoogleApiError('unavailable', undefined, 'too-large')));
  } catch (error) {
    if (error instanceof GoogleApiError) throw error;
    throw new GoogleApiError('unavailable');
  }
  let payload: unknown;
  try { payload = JSON.parse(text); } catch { throw new GoogleApiError('unavailable'); }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new GoogleApiError('unavailable');
  }
  return payload as Record<string, unknown>;
}

const rateReasons = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'USER_RATE_LIMIT_EXCEEDED']);
const quotaReasons = new Set(['quotaExceeded', 'dailyLimitExceeded', 'QUOTA_EXCEEDED', 'DAILY_LIMIT_EXCEEDED']);
const gmailRefusal = z.object({error:z.object({
  errors:z.array(z.object({reason:z.string()})).default([]),
  details:z.array(z.object({reason:z.string().optional()})).default([]),
})});

/** Read the challenge or a bounded error envelope. Retain only the fixed reason. */
async function forbiddenReason(response: Response, gmail: boolean): Promise<GoogleApiErrorReason | undefined> {
  if (/insufficient_scope/iu.test(response.headers.get('www-authenticate') ?? '')) return 'insufficient-scope';
  let text: string;
  try { text = new TextDecoder().decode(await readBytes(response, 16_384, () => new GoogleApiError('unavailable'))); }
  catch { return undefined; }
  if (gmail) {
    // Never infer a throttle from prose, a malformed body or mixed permission and quota errors.
    try {
      const { error } = gmailRefusal.parse(JSON.parse(text));
      const reasons = [...error.errors, ...error.details].map(item => item.reason).filter(reason => reason !== undefined);
      if (reasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') || reasons.includes('insufficientPermissions')) return 'insufficient-scope';
      if (reasons.includes('SERVICE_DISABLED') || reasons.includes('accessNotConfigured')) return 'api-disabled';
      if (reasons.length && reasons.every(reason => rateReasons.has(reason) || quotaReasons.has(reason))) {
        return reasons.some(reason => quotaReasons.has(reason)) ? 'quota' : 'rate-limit';
      }
    } catch { /* unknown 403 */ }
    return undefined;
  }
  if (/ACCESS_TOKEN_SCOPE_INSUFFICIENT|"insufficientPermissions"/u.test(text)) return 'insufficient-scope';
  if (/SERVICE_DISABLED|"accessNotConfigured"/u.test(text)) return 'api-disabled';
  return undefined;
}

/** Retry-After as whole seconds (delta or HTTP date), or undefined when absent or unusable. */
function retryAfter(response: Response, now = Date.now()): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return undefined;
  const seconds = /^\d{1,9}$/u.test(value) ? Number(value) : (Date.parse(value) - now) / 1000;
  return Number.isFinite(seconds) ? Math.min(300, Math.max(1, Math.ceil(seconds))) : undefined;
}

function requestError(statusCode: number, write: boolean, reason?: GoogleApiErrorReason, retryAfterSeconds?: number): GoogleApiError {
  if (write && statusCode >= 500) return new GoogleApiError('uncertain', statusCode);
  if (statusCode === 401) return new GoogleApiError('credentials-expired', statusCode);
  if (statusCode === 403 && (reason === 'rate-limit' || reason === 'quota')) return new GoogleApiError('throttled', statusCode, reason, retryAfterSeconds);
  if (statusCode === 403) return new GoogleApiError('forbidden', statusCode, reason);
  if (statusCode === 404) return new GoogleApiError('not-found', statusCode);
  if (statusCode === 429) return new GoogleApiError('throttled', statusCode, undefined, retryAfterSeconds);
  if (statusCode >= 500) return new GoogleApiError('unavailable', statusCode);
  return new GoogleApiError('rejected', statusCode);
}

export function createGoogleApiClient({
  tokens,
  fetch: fetcher = fetch,
}: GoogleApiClientOptions): GoogleApiClient {
  async function accessToken(signal: AbortSignal): Promise<string> {
    let token: string;
    try { token = await tokens.getToken(signal); }
    catch (error) {
      if (error instanceof GoogleOAuthError && error.kind === 'invalid-grant') {
        throw new GoogleApiError('credentials-expired');
      }
      throw new GoogleApiError('unavailable');
    }
    if (typeof token !== 'string' || !token.trim() || /[\r\n]/u.test(token)) {
      throw new GoogleApiError('unavailable');
    }
    return token;
  }

  function apiUrl(apiRoot: { readonly origin: string; readonly prefix: string }, path: string): URL {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\r\n]/u.test(path)) {
      throw new GoogleApiError('rejected');
    }
    const url = new URL(`${apiRoot.prefix}${path}`, apiRoot.origin);
    if (url.origin !== apiRoot.origin || !url.pathname.startsWith(`${apiRoot.prefix}/`)) {
      throw new GoogleApiError('rejected');
    }
    return url;
  }

  /** A failed answer as an error, with the 403 reason read first. The body is always released. */
  async function failedResponse(response: Response, write: boolean, gmail = false): Promise<GoogleApiError> {
    const reason = response.status === 403 ? await forbiddenReason(response, gmail) : undefined;
    const wait = retryAfter(response);
    await response.body?.cancel().catch(() => undefined);
    return requestError(response.status, write, reason, wait);
  }

  async function request(api: GoogleApi, path: string, options: GoogleApiRequest, boundToken?: string): Promise<Record<string, unknown>> {
    if (!Object.hasOwn(ORIGINS, api)) throw new GoogleApiError('rejected');
    const url = apiUrl(ORIGINS[api], path);
    const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > MAX_REQUESTED_RESPONSE_BYTES) {
      throw new GoogleApiError('rejected');
    }
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(maxResponseBytes > MAX_RESPONSE_BYTES ? TRANSFER_TIMEOUT_MS : REQUEST_TIMEOUT_MS)]);
    const method = options.method ?? 'GET';
    const write = method !== 'GET';
    let token: string;
    try {
      signal.throwIfAborted();
      token = boundToken ?? await accessToken(signal);
      signal.throwIfAborted();
      options.dispatchSignal?.throwIfAborted();
    } catch (error) {
      if (!write || (error instanceof GoogleApiError && error.kind === 'credentials-expired')) throw error;
      throw new GoogleWriteNotStarted();
    }
    let response: Response;
    try {
      const init: RequestInit = {
        method,
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/json',
          ...(options.ifMatch ? { 'If-Match': options.ifMatch } : {}),
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        redirect: 'error',
        signal,
      };
      try { options.onDispatch?.(); } catch { /* Observation cannot change a request. */ }
      response = await fetcher(url, init);
    } catch {
      throw new GoogleApiError(write ? 'uncertain' : 'unavailable');
    }
    if (!response.ok) throw await failedResponse(response, write, api === 'gmail');
    if (response.status === 204) {
      await response.body?.cancel().catch(() => undefined);
      return {};
    }
    try {
      return await readJson(response, maxResponseBytes);
    } catch (error) {
      if (write) throw new GoogleApiError('uncertain', response.status);
      throw error;
    }
  }

  return {
    request: (api, path, options) => request(api, path, options),
    async download(api, path, { signal: callerSignal, maxBytes }) {
      if (!Object.hasOwn(ORIGINS, api) || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new GoogleApiError('rejected');
      const url = apiUrl(ORIGINS[api], path);
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]);
      signal.throwIfAborted();
      const token = await accessToken(signal);
      let response: Response;
      try {
        response = await fetcher(url, { method: 'GET', headers: { Authorization: 'Bearer ' + token, Accept: '*/*' }, redirect: 'error', signal });
      } catch {
        throw new GoogleApiError('unavailable');
      }
      if (!response.ok) throw await failedResponse(response, false);
      return readBytes(response, maxBytes, () => new GoogleApiError('rejected', undefined, 'too-large'));
    },
    async uploadFile(query, metadata, content, callerSignal) {
      // The session is opened on the upload endpoint; Google answers with the session's address, which must stay on it.
      const url = apiUrl(DRIVE_UPLOAD, `/files?${new URLSearchParams({ uploadType: 'resumable' })}${query ? `&${query}` : ''}`);
      if (!/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/u.test(content.contentType)) throw new GoogleApiError('rejected');
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]);
      signal.throwIfAborted();
      const token = await accessToken(signal);
      let opened: Response;
      try {
        opened = await fetcher(url, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': content.contentType,
            'X-Upload-Content-Length': String(content.bytes.byteLength),
          },
          body: JSON.stringify(metadata),
          redirect: 'error',
          signal,
        });
      } catch {
        // Opening a session creates no file, so a lost answer here changed nothing.
        throw new GoogleApiError('unavailable');
      }
      if (!opened.ok) throw await failedResponse(opened, false);
      await opened.body?.cancel().catch(() => undefined);
      let session: URL;
      try { session = new URL(opened.headers.get('location') ?? ''); }
      catch { throw new GoogleApiError('unavailable'); }
      if (session.origin !== DRIVE_UPLOAD.origin || session.pathname !== `${DRIVE_UPLOAD.prefix}/files`) throw new GoogleApiError('unavailable');
      let response: Response;
      try {
        response = await fetcher(session, {
          method: 'PUT',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': content.contentType },
          body: new Uint8Array(content.bytes.buffer, content.bytes.byteOffset, content.bytes.byteLength),
          redirect: 'error',
          signal,
        });
      } catch {
        throw new GoogleApiError('uncertain');
      }
      if (!response.ok) throw await failedResponse(response, true);
      try { return await readJson(response); }
      catch { throw new GoogleApiError('uncertain', response.status); }
    },
    // Profile, preconditions and writes must use the very same credential even across a refresh.
    async openGmailSession(signal) {
      const token = await accessToken(signal);
      const grantKey = tokens.grantKeyFor?.(token);
      return {
        cacheKey: createHash('sha256').update(token).digest('hex'),
        ...(grantKey ? { grantKey } : {}),
        scopes: tokens.scopesFor?.(token) ?? [],
        call: (path, options) => request('gmail', '/users/me' + path, { ...options, signal }, token),
      };
    },
    async openReadSession(api, signal) {
      const token = await accessToken(signal);
      const grantKey = tokens.grantKeyFor?.(token);
      return {
        cacheKey: createHash('sha256').update(token).digest('hex'),
        ...(grantKey ? { grantKey } : {}),
        get: path => request(api, path, { method: 'GET', signal }, token),
      };
    },
  };
}
