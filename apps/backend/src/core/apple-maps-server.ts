import { importPKCS8, SignJWT } from 'jose';
import { ConfigurationError } from '../configuration-error.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';

// Apple Maps Server API (developer.apple.com/documentation/applemapsserverapi): a route between two given places and a
// place search, answered without an iPhone. Results are returned to the caller and never kept; only the access token is cached.
const base = 'https://maps-api.apple.com';
const callTimeoutMs = 10_000;
const tokenMarginMs = 60_000;

export interface AppleMapsServerConfig { teamId: string; keyId: string; privateKey: string }

/** Absent when none of the three settings is present, so Maps keeps today's iPhone-only behaviour. */
export function loadAppleMapsServerConfig(env: NodeJS.ProcessEnv = process.env): AppleMapsServerConfig | undefined {
  const { APPLE_MAPS_TEAM_ID: teamId, APPLE_MAPS_KEY_ID: keyId, APPLE_MAPS_PRIVATE_KEY: privateKey } = env;
  if (teamId === undefined && keyId === undefined && privateKey === undefined) return undefined;
  if (!teamId || !/^[A-Z0-9]{10}$/u.test(teamId) || !keyId || !/^[A-Z0-9]{10}$/u.test(keyId) ||
      !privateKey || privateKey.length > 4096 || !privateKey.startsWith('-----BEGIN PRIVATE KEY-----')) {
    throw new ConfigurationError('Apple Maps on the server requires valid APPLE_MAPS_TEAM_ID, APPLE_MAPS_KEY_ID and APPLE_MAPS_PRIVATE_KEY');
  }
  return { teamId, keyId, privateKey };
}

export interface MapsPlace { name: string; address?: string; latitude: number; longitude: number; mapsUrl: string }
export interface MapsRouteEnd { name: string; address?: string; latitude?: number; longitude?: number }
export interface MapsRoute {
  from: MapsRouteEnd; to: MapsRouteEnd; mode: 'driving' | 'walking';
  distanceMeters: number; durationSeconds: number; hasTolls?: boolean;
  arriveBy?: string; bufferMinutes?: number; leaveBy?: string;
}
export interface RouteRequest { origin: string; destination: string; mode?: 'driving' | 'walking'; arriveBy?: string; bufferMinutes?: number }

export interface AppleMapsServer {
  route(request: RouteRequest, signal: AbortSignal): Promise<{ route: MapsRoute; mapsUrl: string } | undefined>;
  search(query: string, signal: AbortSignal): Promise<MapsPlace[]>;
}

type Json = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : undefined;
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const utc = (instant: number) => new Date(instant).toISOString().replace(/\.\d{3}Z$/u, 'Z');

function place(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Json;
  const point = (raw.coordinate ?? raw.center) as Json | undefined;
  const latitude = finite(point?.latitude);
  const longitude = finite(point?.longitude);
  const lines = Array.isArray(raw.formattedAddressLines) ? raw.formattedAddressLines.map(text).filter(Boolean) : [];
  const address = lines.length ? lines.join(', ').slice(0, 650) : undefined;
  const name = text(raw.name) ?? address;
  return { name, address, latitude, longitude };
}

function mapsLink(path: string, params: Record<string, string | undefined>) {
  const url = new URL(path, 'https://maps.apple.com');
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return url.toString();
}
const at = (end: { latitude?: number; longitude?: number }) =>
  end.latitude !== undefined && end.longitude !== undefined ? `${end.latitude},${end.longitude}` : undefined;

export async function createAppleMapsServer(config: AppleMapsServerConfig, fetcher: typeof fetch = fetch,
  now: () => number = Date.now): Promise<AppleMapsServer> {
  let key: Awaited<ReturnType<typeof importPKCS8>>;
  try { key = await importPKCS8(config.privateKey, 'ES256'); }
  catch { throw new ConfigurationError('APPLE_MAPS_PRIVATE_KEY must be an ES256 PKCS8 private key'); }
  let token: { value: string; expiresAt: number } | undefined;
  let minting: Promise<string> | undefined;

  async function call(path: string, headers: Record<string, string>, signal: AbortSignal): Promise<{ status: number; body: Json }> {
    let response: Response;
    let raw: string;
    try {
      // The timeout covers reading the body too, so a stalled body is a failure, not an empty answer.
      response = await fetcher(base + path, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(callTimeoutMs)]) });
      raw = await response.text();
    } catch {
      if (signal.aborted) throw new ToolFailure('The Apple Maps lookup was cancelled.');
      throw new ToolFailure('Apple Maps on the server did not answer in time. Try again shortly.');
    }
    // Only a success body is read; an error is judged by its status alone.
    if (!response.ok) return { status: response.status, body: {} };
    let body: unknown;
    try { body = JSON.parse(raw); } catch { body = undefined; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ToolFailure('Apple Maps on the server could not answer. Try again shortly.');
    }
    return { status: response.status, body: body as Json };
  }

  /** Shared by every waiting lookup, so it is bounded only by its own timeout, never by one caller's cancellation. */
  async function mint(): Promise<string> {
    const signal = new AbortController().signal;
    const issuedAt = Math.floor(now() / 1000);
    const assertion = await new SignJWT({ scope: 'server_api' })
      .setProtectedHeader({ alg: 'ES256', kid: config.keyId, typ: 'JWT' })
      .setIssuer(config.teamId).setIssuedAt(issuedAt).setExpirationTime(issuedAt + 3600)
      .sign(key);
    const { status, body } = await call('/v1/token', { authorization: `Bearer ${assertion}` }, signal);
    // The access token is a JWT: kept whole, only checked to be a sane bearer value.
    const accessToken = typeof body.accessToken === 'string' && /^[A-Za-z0-9._~+/=-]{1,8192}$/u.test(body.accessToken)
      ? body.accessToken : undefined;
    const lifetime = finite(body.expiresInSeconds);
    if (status === 429) throw new ToolFailure('Apple Maps has reached its daily limit for Jarvis. Try again tomorrow.');
    if (status !== 200 || !accessToken || !lifetime) {
      throw new ToolFailure('Apple Maps on the server refused the Jarvis key. The owner must check the Apple Maps key settings.');
    }
    token = { value: accessToken, expiresAt: now() + lifetime * 1000 - tokenMarginMs };
    return accessToken;
  }

  async function accessToken(signal: AbortSignal): Promise<string> {
    if (token && now() < token.expiresAt) return token.value;
    if (signal.aborted) throw new ToolFailure('The Apple Maps lookup was cancelled.');
    if (!minting) {
      minting = mint().finally(() => { minting = undefined; });
      // Every waiter may stop waiting; this handler keeps a later failure from ever being an unhandled rejection.
      minting.catch(() => {});
    }
    const shared = minting;
    // A cancelled caller stops waiting; the exchange carries on for the others.
    let stop!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(new ToolFailure('The Apple Maps lookup was cancelled.'));
      signal.addEventListener('abort', stop, { once: true });
    });
    try { return await Promise.race([shared, cancelled]); }
    finally { signal.removeEventListener('abort', stop); }
  }

  async function get(path: string, params: Record<string, string | undefined>, signal: AbortSignal): Promise<Json | undefined> {
    const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined));
    for (let attempt = 0; ; attempt += 1) {
      const { status, body } = await call(`${path}?${query}`, { authorization: `Bearer ${await accessToken(signal)}` }, signal);
      if (status === 200) return body;
      if (status === 401 && attempt === 0) { token = undefined; continue; }
      if (status === 401) throw new ToolFailure('Apple Maps on the server refused the Jarvis key. The owner must check the Apple Maps key settings.');
      if (status === 404) return undefined;
      if (status === 400) throw new ToolRefusal('Apple Maps could not use these places or times. Give a fuller start and destination, or a future arrival time.');
      if (status === 429) throw new ToolFailure('Apple Maps has reached its daily limit for Jarvis. Try again tomorrow.');
      throw new ToolFailure('Apple Maps on the server could not answer. Try again shortly.');
    }
  }

  return {
    async route(request, signal) {
      const mode = request.mode ?? 'driving';
      const arrival = request.arriveBy === undefined ? undefined : Date.parse(request.arriveBy);
      const body = await get('/v1/directions', {
        origin: request.origin, destination: request.destination,
        transportType: mode === 'walking' ? 'Walking' : 'Automobile',
        ...(arrival === undefined ? {} : { arrivalDate: utc(arrival) }),
      }, signal);
      const first = Array.isArray(body?.routes) ? body.routes[0] as Json | undefined : undefined;
      const distanceMeters = finite(first?.distanceMeters);
      const durationSeconds = finite(first?.durationSeconds);
      if (distanceMeters === undefined || durationSeconds === undefined) return undefined;
      const origin = place(body?.origin);
      const destination = place(body?.destination);
      const from = { name: origin?.name ?? request.origin, ...(origin?.address ? { address: origin.address } : {}),
        ...(origin?.latitude !== undefined && origin.longitude !== undefined ? { latitude: origin.latitude, longitude: origin.longitude } : {}) };
      const to = { name: destination?.name ?? request.destination, ...(destination?.address ? { address: destination.address } : {}),
        ...(destination?.latitude !== undefined && destination.longitude !== undefined ? { latitude: destination.latitude, longitude: destination.longitude } : {}) };
      const buffer = request.bufferMinutes;
      const route: MapsRoute = {
        from, to, mode, distanceMeters: Math.round(distanceMeters), durationSeconds: Math.round(durationSeconds),
        ...(typeof first?.hasTolls === 'boolean' ? { hasTolls: first.hasTolls } : {}),
        ...(arrival === undefined ? {} : { arriveBy: utc(arrival) }),
        ...(buffer === undefined ? {} : { bufferMinutes: buffer }),
        ...(arrival === undefined ? {} : { leaveBy: utc(arrival - durationSeconds * 1000 - (buffer ?? 0) * 60_000) }),
      };
      const mapsUrl = mapsLink('/directions', {
        source: from.address ?? at(from) ?? request.origin,
        destination: to.address ?? at(to) ?? request.destination,
        mode,
      });
      return { route, mapsUrl };
    },

    async search(query, signal) {
      const body = await get('/v1/search', { q: query }, signal);
      const results = Array.isArray(body?.results) ? body.results : [];
      return results.map(place).flatMap((found) => {
        if (!found?.name || found.latitude === undefined || found.longitude === undefined) return [];
        const { latitude, longitude, name, address } = found;
        return [{ name, ...(address ? { address } : {}), latitude, longitude,
          mapsUrl: mapsLink('/place', { coordinate: `${latitude},${longitude}`, name }) }];
      }).slice(0, 3);
    },
  };
}
