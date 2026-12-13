import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ConfigurationError } from '../configuration-error.js';
import { createAppleMapsServer, loadAppleMapsServerConfig } from './apple-maps-server.js';
import { ToolFailure } from './tool-registry.js';

const privateKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const config = { teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const directions = {
  destination: { name: 'Invented Office', formattedAddressLines: ['1 Sample Street', 'Exampletown'], center: { latitude: 55.1, longitude: 12.2 } },
  routes: [{ distanceMeters: 18_400, durationSeconds: 1_440, transportType: 'AUTOMOBILE', hasTolls: false }],
};

describe('Apple Maps Server API client', () => {
  it('needs all three settings or none', () => {
    expect(loadAppleMapsServerConfig({})).toBeUndefined();
    expect(() => loadAppleMapsServerConfig({ APPLE_MAPS_KEY_ID: 'KEY1234567' })).toThrow(ConfigurationError);
    expect(loadAppleMapsServerConfig({ APPLE_MAPS_TEAM_ID: 'TEAM123456', APPLE_MAPS_KEY_ID: 'KEY1234567', APPLE_MAPS_PRIVATE_KEY: privateKey }))
      .toEqual(config);
  });

  it('exchanges the signed key for an access token once and plans a route that arrives on time', async () => {
    let clock = Date.parse('2027-03-01T07:00:00Z');
    const access = `eyJ.${'a'.repeat(600)}.sig`; // longer than any display-text bound
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith('/v1/token')
      ? json(200, { accessToken: access, expiresInSeconds: 1800 }) : json(200, directions));
    const maps = await createAppleMapsServer(config, fetcher, () => clock);
    const request = { origin: 'Invented Hotel', destination: 'Invented Office', arriveBy: '2027-03-01T09:00:00+01:00', bufferMinutes: 10 };
    const found = await maps.route(request, AbortSignal.timeout(1000));
    clock += 60_000;
    await maps.route(request, AbortSignal.timeout(1000));

    const urls = fetcher.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.map(url => url.pathname)).toEqual(['/v1/token', '/v1/directions', '/v1/directions']);
    const token = fetcher.mock.calls[0]![1]!.headers as Record<string, string>;
    const [header, claims] = token.authorization!.slice('Bearer '.length).split('.').slice(0, 2)
      .map(part => JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>);
    expect(header).toEqual({ alg: 'ES256', kid: 'KEY1234567', typ: 'JWT' });
    expect(claims).toMatchObject({ iss: 'TEAM123456', scope: 'server_api' });
    expect(fetcher.mock.calls[1]![1]!.headers).toEqual({ authorization: `Bearer ${access}` });
    expect(Object.fromEntries(urls[1]!.searchParams)).toEqual({
      origin: 'Invented Hotel', destination: 'Invented Office', transportType: 'Automobile', arrivalDate: '2027-03-01T08:00:00Z',
    });
    expect(found).toEqual({
      route: {
        from: { name: 'Invented Hotel' },
        to: { name: 'Invented Office', address: '1 Sample Street, Exampletown', latitude: 55.1, longitude: 12.2 },
        mode: 'driving', distanceMeters: 18_400, durationSeconds: 1_440, hasTolls: false,
        arriveBy: '2027-03-01T08:00:00Z', bufferMinutes: 10, leaveBy: '2027-03-01T07:26:00Z',
      },
      mapsUrl: 'https://maps.apple.com/directions?source=Invented+Hotel&destination=1+Sample+Street%2C+Exampletown&mode=driving',
    });
  });

  it('lets one caller stop waiting for the shared token without failing the others', async () => {
    let issue!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith('/v1/token')
      ? new Promise<Response>((resolve) => { issue = resolve; })
      : json(200, { results: [{ name: 'Invented Museum', coordinate: { latitude: 55.3, longitude: 12.4 } }] }));
    const maps = await createAppleMapsServer(config, fetcher);
    const stopped = new AbortController();
    const first = maps.search('Invented Museum', stopped.signal);
    const second = maps.search('Invented Museum', AbortSignal.timeout(1000));
    await vi.waitFor(() => expect(issue).toBeDefined());
    stopped.abort();
    await expect(first).rejects.toThrow('The Apple Maps lookup was cancelled.');
    issue(json(200, { accessToken: 'access-1', expiresInSeconds: 1800 }));
    await expect(second).resolves.toEqual([{ name: 'Invented Museum', latitude: 55.3, longitude: 12.4,
      mapsUrl: 'https://maps.apple.com/place?coordinate=55.3%2C12.4&name=Invented+Museum' }]);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/v1/token'))).toHaveLength(1);
  });

  it('does not start the shared exchange for a caller that was already cancelled, and never leaves a failed one unhandled', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      let refuse!: (response: Response) => void;
      const fetcher = vi.fn<typeof fetch>(async () => new Promise<Response>((resolve) => { refuse = resolve; }));
      const maps = await createAppleMapsServer(config, fetcher);
      await expect(maps.search('Invented Museum', AbortSignal.abort())).rejects.toThrow('The Apple Maps lookup was cancelled.');
      expect(fetcher).not.toHaveBeenCalled();
      const stopped = new AbortController();
      const waiting = maps.search('Invented Museum', stopped.signal);
      await vi.waitFor(() => expect(refuse).toBeDefined());
      stopped.abort();
      await expect(waiting).rejects.toThrow('cancelled');
      refuse(json(429, { message: 'Too many requests' }));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off('unhandledRejection', unhandled); }
  });

  it('turns the daily limit and a slow answer into a clear failure', async () => {
    const limited = await createAppleMapsServer(config, async () => json(429, { message: 'Too many requests' }));
    await expect(limited.search('Invented Museum', AbortSignal.timeout(1000))).rejects.toThrow(new ToolFailure('Apple Maps has reached its daily limit for Jarvis. Try again tomorrow.'));
    const silent = await createAppleMapsServer(config, async () => { throw new DOMException('timed out', 'TimeoutError'); });
    await expect(silent.search('Invented Museum', AbortSignal.timeout(1000))).rejects.toThrow('did not answer in time');
    // A 200 whose body breaks off or is not JSON is a failure, never "no matches".
    const token = json(200, { accessToken: 'access-1', expiresInSeconds: 1800 });
    const stalled = new Response(new ReadableStream({ start(controller) { controller.error(new DOMException('timed out', 'TimeoutError')); } }), { status: 200 });
    const cutOff = await createAppleMapsServer(config, vi.fn<typeof fetch>().mockResolvedValueOnce(token).mockResolvedValueOnce(stalled));
    await expect(cutOff.search('Invented Museum', AbortSignal.timeout(1000))).rejects.toThrow('did not answer in time');
    const garbled = await createAppleMapsServer(config, vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(200, { accessToken: 'access-1', expiresInSeconds: 1800 })).mockResolvedValueOnce(new Response('<html>', { status: 200 })));
    await expect(garbled.search('Invented Museum', AbortSignal.timeout(1000))).rejects.toThrow('Apple Maps on the server could not answer. Try again shortly.');
  });
});
