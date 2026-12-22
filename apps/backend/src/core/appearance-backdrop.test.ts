import { afterEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { buildApp, type BuildAppOptions } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { piDispatchObjectId } from '../auth/pi-credential.js';
import { createMemoryAppearanceBackdropStore } from '../database/appearance-backdrop-store.js';
import { flattenSettings } from './settings.js';

const config = loadConfig({});
const owner = { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
const headers = { authorization: 'Bearer a.b.c' };

// Every picture here is generated in the test; no real or personal image is used.
const picture = (width = 3200, height = 1800, format: 'png' | 'jpeg' | 'webp' = 'png') =>
  sharp({ create: { width, height, channels: 3, background: '#336699' } })
    .withMetadata({ exif: { IFD0: { Copyright: 'private owner' } } })[format]().toBuffer();

function multipart(bytes: Buffer, filename = 'backdrop.png') {
  const boundary = 'backdrop-fixture';
  return {
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
    headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

function world(options: { principal?: typeof owner; store?: boolean; confirm?: boolean } = {}) {
  const values: Record<string, string> = {};
  const pictures = createMemoryAppearanceBackdropStore();
  const apps: ReturnType<typeof buildApp>[] = [];
  /** What PI asked the owner interaction to run, as "kind: summary". Empty when nothing needed owner authority. */
  const requested: string[] = [];
  const ownerInteractions = {
    runRequested: async (kind: string, summary: string, action: () => Promise<unknown>) => { requested.push(`${kind}: ${summary}`); return action(); },
  } as unknown as BuildAppOptions['ownerInteractions'];
  /** One running backend. A new one over the same stores is a restart; a second caller on it is a second device. */
  const boot = (principal: { objectId: string; tenantId: string; displayName?: string; kind?: 'jarvis-agent' } = options.principal ?? owner) => {
    const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
      auth: async () => principal,
      toolCallStore: { record: async () => {} },
      settingsStore: {
        read: async () => ({ ...values }),
        write: async (patch, initial) => {
          for (const { key, value } of flattenSettings({ appearance: initial ?? {} })) values[key] ??= value;
          for (const { key, value } of flattenSettings(patch)) values[key] = value;
        },
      },
      ...(options.store === false ? {} : { appearanceBackdrop: pictures }),
      ...(options.confirm ? { ownerInteractions } : {}),
    });
    apps.push(app);
    return {
      app,
      upload: (bytes: Buffer, filename?: string) => app.inject({ method: 'POST', url: '/settings/appearance/backdrop', ...multipart(bytes, filename) }),
      save: (appearance: Record<string, unknown>) => app.inject({ method: 'PATCH', url: '/settings', headers, payload: { settings: { appearance } } }),
      profile: async () => (await app.inject({ method: 'GET', url: '/settings/appearance', headers })).json().effective as Record<string, unknown>,
      image: (revision: string) => app.inject({ method: 'GET', url: `/settings/appearance/backdrop/${revision}`, headers }),
      tool: async (name: 'set_theme' | 'update_settings', payload: unknown, pi?: 'turn' | 'wake') => (await app.inject({
        method: 'POST', url: `/tools/${name}`, payload,
        headers: { ...headers, 'x-jarvis-message-id': '101', ...(pi ? { 'x-jarvis-pi': pi } : {}) },
      })).json() as { outcome: string; result: { refused?: string } },
    };
  };
  return { boot, pictures, values, apps, requested };
}

describe('shared Backdrop', () => {
  const running: ReturnType<typeof world>[] = [];
  afterEach(async () => { await Promise.all(running.splice(0).flatMap(({ apps }) => apps.map((app) => app.close()))); });
  const start = (options?: Parameters<typeof world>[0]) => { const next = world(options); running.push(next); return next; };

  it('keeps an uploaded picture for every device, through a restart, and stores no metadata', async () => {
    const shared = start();
    const phone = shared.boot();
    expect(await phone.profile()).toMatchObject({ backdrop: 'dots', 'backdrop-color': null, 'backdrop-image': null });

    const uploaded = await phone.upload(await picture());
    expect(uploaded.statusCode).toBe(201);
    const receipt = uploaded.json() as { revision: string; width: number; height: number; size: number };
    expect(receipt).toMatchObject({ width: 2880, height: 1620 });
    expect(receipt.revision).toMatch(/^[0-9a-f]{32}$/u);
    // Uploading alone changes nothing that is saved.
    expect(await phone.profile()).toMatchObject({ backdrop: 'dots', 'backdrop-image': null });

    expect((await phone.save({ backdrop: 'image', 'backdrop-image': receipt.revision })).statusCode).toBe(200);
    const windows = shared.boot();
    expect(await windows.profile()).toMatchObject({ backdrop: 'image', 'backdrop-image': receipt.revision });
    const downloaded = await windows.image(receipt.revision);
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.headers['content-type']).toBe('image/jpeg');
    expect(downloaded.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(downloaded.headers['x-content-type-options']).toBe('nosniff');
    const stored = await sharp(downloaded.rawPayload).metadata();
    expect(stored).toMatchObject({ format: 'jpeg', width: 2880, height: 1620 });
    expect(stored.exif).toBeUndefined();
    expect(downloaded.rawPayload.length).toBe(receipt.size);
  });

  it('accepts JPEG and WebP, applies a transparent PNG onto grey and never enlarges a small picture', async () => {
    const { boot } = start();
    const device = boot();
    for (const format of ['jpeg', 'webp'] as const) {
      expect((await device.upload(await picture(640, 480, format))).json()).toMatchObject({ width: 640, height: 480 });
    }
    const transparent = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const { revision } = (await device.upload(transparent)).json() as { revision: string };
    const { channels } = await sharp((await device.image(revision)).rawPayload).metadata();
    expect(channels).toBe(3);
  });

  it('goes back to the dotted page without losing the picture, and removing it deletes the stored copy', async () => {
    const { boot, pictures } = start();
    const device = boot();
    const { revision } = (await device.upload(await picture(800, 600))).json() as { revision: string };
    await device.save({ backdrop: 'image', 'backdrop-image': revision });

    expect((await device.save({ backdrop: 'dots' })).statusCode).toBe(200);
    expect(await device.profile()).toMatchObject({ backdrop: 'dots', 'backdrop-image': revision });
    expect((await device.image(revision)).statusCode).toBe(200);

    expect((await device.save({ backdrop: 'dots', 'backdrop-image': null })).statusCode).toBe(200);
    expect(await device.profile()).toMatchObject({ backdrop: 'dots', 'backdrop-image': null });
    expect((await device.image(revision)).statusCode).toBe(404);
    expect(pictures.pictures.size).toBe(0);
  });

  it('keeps a custom colour and later swaps it for a picture on any device', async () => {
    const { boot } = start();
    const phone = boot();
    expect((await phone.save({ backdrop: 'color', 'backdrop-color': '#2a2423' })).statusCode).toBe(200);
    expect(await boot().profile()).toMatchObject({ backdrop: 'color', 'backdrop-color': '#2a2423', 'backdrop-image': null });
    expect((await phone.save({ backdrop: 'dots' })).statusCode).toBe(200);
    expect(await boot().profile()).toMatchObject({ backdrop: 'dots', 'backdrop-color': '#2a2423' });
  });

  it('keeps the stored picture through every mode change and through an older client saving unrelated settings', async () => {
    const { boot, pictures } = start();
    const phone = boot();
    const { revision } = (await phone.upload(await picture(800, 600))).json() as { revision: string };
    await phone.save({ backdrop: 'image', 'backdrop-image': revision });

    // An older client never sends a backdrop key, so what it saves cannot reach the picture.
    for (const appearance of [{ backdrop: 'dots' }, { accent: '#14CBA5' }, { backdrop: 'color', 'backdrop-color': '#2a2423' }, { 'accent-secondary': '#F0B24F' }, { backdrop: 'image' }]) {
      expect((await phone.save(appearance)).statusCode, JSON.stringify(appearance)).toBe(200);
      expect(await phone.profile()).toMatchObject({ 'backdrop-image': revision });
      expect(pictures.pictures.has(revision)).toBe(true);
    }
    const restarted = boot();
    expect(await restarted.profile()).toMatchObject({ backdrop: 'image', 'backdrop-color': '#2a2423', 'backdrop-image': revision });
    expect((await restarted.image(revision)).statusCode).toBe(200);
  });

  it('keeps the picture through blank or edited Home and Live instruction saves, alone or with a mode change', async () => {
    const { boot, pictures, values } = start();
    const device = boot();
    const { revision } = (await device.upload(await picture(800, 600))).json() as { revision: string };
    await device.save({ backdrop: 'image', 'backdrop-image': revision });
    const patch = (settings: Record<string, unknown>) => device.app.inject({ method: 'PATCH', url: '/settings', headers, payload: { settings } });

    for (const settings of [
      { homeBriefing: { instruction: '' } },
      { voice: { sharedViewInstruction: '' } },
      { homeBriefing: { instruction: 'Keep it calm.' }, voice: { sharedViewInstruction: 'Only react to what I ask.' }, appearance: { backdrop: 'dots' } },
      { appearance: { backdrop: 'image' }, homeBriefing: { instruction: '' }, voice: { sharedViewInstruction: '' } },
    ]) {
      expect((await patch(settings)).statusCode, JSON.stringify(settings)).toBe(200);
      expect(await device.profile()).toMatchObject({ 'backdrop-image': revision });
      expect(pictures.pictures.has(revision)).toBe(true);
    }
    expect(await device.profile()).toMatchObject({ backdrop: 'image', 'backdrop-image': revision });
    // Blank instructions are kept as saved (stored as JSON), and a Backdrop save leaves them alone.
    const blank = { 'homeBriefing.instruction': '""', 'voice.shared_view_instruction': '""' };
    expect(values).toMatchObject(blank);
    expect((await device.save({ backdrop: 'dots' })).statusCode).toBe(200);
    expect(values).toMatchObject(blank);
  });

  it('settles two devices editing at once on one choice and never points at a missing picture', async () => {
    const { boot, pictures } = start();
    const phone = boot();
    const windows = boot();
    const first = (await phone.upload(await picture(800, 600))).json() as { revision: string };
    await phone.save({ backdrop: 'image', 'backdrop-image': first.revision });

    // Windows replaces the picture while the phone still shows the first one.
    const second = (await windows.upload(await picture(600, 800))).json() as { revision: string };
    expect((await windows.save({ backdrop: 'image', 'backdrop-image': second.revision })).statusCode).toBe(200);
    expect(pictures.pictures.has(first.revision)).toBe(false);

    // The phone's stale choice is refused and changes nothing; its other saves keep the newer picture.
    const stale = await phone.save({ backdrop: 'image', 'backdrop-image': first.revision });
    expect(stale.statusCode).toBe(400);
    expect(stale.json()).toEqual({ error: 'The picture is no longer available. Choose it again.' });
    expect(await phone.profile()).toMatchObject({ backdrop: 'image', 'backdrop-image': second.revision });
    expect((await phone.save({ backdrop: 'color', 'backdrop-color': '#201c1a' })).statusCode).toBe(200);
    // Windows still shows the picture, and saving only the mode follows the last write without touching it.
    expect((await windows.save({ backdrop: 'image' })).statusCode).toBe(200);
    expect(await phone.profile()).toMatchObject({ backdrop: 'image', 'backdrop-color': '#201c1a', 'backdrop-image': second.revision });

    // Both devices choosing in the same moment: the last write wins and the chosen picture exists.
    const third = (await phone.upload(await picture(500, 700))).json() as { revision: string };
    const fourth = (await windows.upload(await picture(700, 500))).json() as { revision: string };
    const results = await Promise.all([
      phone.save({ backdrop: 'image', 'backdrop-image': third.revision }),
      windows.save({ backdrop: 'image', 'backdrop-image': fourth.revision }),
      phone.save({ backdrop: 'dots' }),
    ]);
    expect(results.map((result) => result.statusCode)).toEqual([200, 200, 200]);
    const saved = (await windows.profile())['backdrop-image'] as string;
    expect([third.revision, fourth.revision]).toContain(saved);
    expect(pictures.pictures.has(saved)).toBe(true);
    expect((await phone.image(saved)).statusCode).toBe(200);
  });

  it('does not fail a removal when the stored copy cannot be deleted and sweeps it with the next Backdrop save', async () => {
    const { boot, pictures } = start();
    const device = boot();
    const { revision } = (await device.upload(await picture(800, 600))).json() as { revision: string };
    await device.save({ backdrop: 'image', 'backdrop-image': revision });
    const deletePicture = pictures.delete;
    pictures.delete = async () => { throw new Error('storage offline'); };

    expect((await device.save({ backdrop: 'dots', 'backdrop-image': null })).statusCode).toBe(200);
    expect(await device.profile()).toMatchObject({ backdrop: 'dots', 'backdrop-image': null });
    expect(pictures.pictures.has(revision)).toBe(true);

    pictures.delete = deletePicture;
    pictures.pictures.get(revision)!.modifiedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    expect((await device.save({ backdrop: 'color', 'backdrop-color': '#201c1a' })).statusCode).toBe(200);
    expect(pictures.pictures.size).toBe(0);
  });

  it('leaves the saved choice untouched when an upload or a save fails', async () => {
    const { boot, pictures } = start();
    const device = boot();
    const { revision } = (await device.upload(await picture(800, 600))).json() as { revision: string };
    await device.save({ backdrop: 'image', 'backdrop-image': revision });
    const before = await device.profile();
    const stored = pictures.pictures.size;

    const failures = [
      [400, await device.upload(Buffer.alloc(0))],
      [415, await device.upload(Buffer.from('<svg onload="x()"></svg>'), 'backdrop.png')],
      [415, await device.upload(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]))],
      [413, await device.upload(Buffer.concat([await picture(64, 64, 'jpeg'), Buffer.alloc(10 * 1024 * 1024)]))],
    ] as const;
    for (const [status, response] of failures) expect(response.statusCode).toBe(status);

    expect((await device.save({ backdrop: 'image', 'backdrop-image': 'a'.repeat(32) })).statusCode).toBe(400);
    expect((await device.save({ backdrop: 'image', 'backdrop-image': 'not-a-revision' })).statusCode).toBe(400);
    expect(await device.profile()).toEqual(before);
    expect(pictures.pictures.size).toBe(stored);
  });

  it('reports a storage failure as unavailable and keeps the saved choice', async () => {
    const { boot, pictures } = start();
    const device = boot();
    await device.save({ backdrop: 'color', 'backdrop-color': '#201c1a' });
    pictures.save = async () => { throw new Error('storage offline'); };
    const failed = await device.upload(await picture(400, 300));
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: 'The picture could not be stored. Try again.' });
    expect(await device.profile()).toMatchObject({ backdrop: 'color', 'backdrop-color': '#201c1a', 'backdrop-image': null });
  });

  it('never saves a colour or a picture without its payload', async () => {
    const { boot } = start();
    const device = boot();
    for (const appearance of [
      { backdrop: 'color' },
      { backdrop: 'image' },
      { backdrop: 'color', 'backdrop-color': null },
      { backdrop: 'color', 'backdrop-color': 'red' },
      { backdrop: 'sepia' },
      { 'backdrop-image': 'a'.repeat(32) },
    ]) {
      expect((await device.save(appearance)).statusCode, JSON.stringify(appearance)).toBe(400);
    }
    expect(await device.profile()).toMatchObject({ backdrop: 'dots', 'backdrop-color': null, 'backdrop-image': null });

    const { revision } = (await device.upload(await picture(400, 300))).json() as { revision: string };
    await device.save({ backdrop: 'image', 'backdrop-image': revision });
    expect((await device.save({ 'backdrop-image': null })).statusCode).toBe(400);
    expect((await device.save({ backdrop: 'color' })).statusCode).toBe(400);
    expect(await device.profile()).toMatchObject({ backdrop: 'image', 'backdrop-image': revision });
  });

  it('replaces the previous picture when a new one is saved and prunes only old unsaved uploads', async () => {
    const hour = 60 * 60 * 1000;
    const { boot, pictures } = start();
    const device = boot();
    const first = (await device.upload(await picture(400, 300))).json() as { revision: string };
    await device.save({ backdrop: 'image', 'backdrop-image': first.revision });
    const second = (await device.upload(await picture(300, 400))).json() as { revision: string };
    const abandoned = (await device.upload(await picture(500, 500))).json() as { revision: string };
    pictures.pictures.get(abandoned.revision)!.modifiedAt = new Date(Date.now() - 2 * hour);
    expect(pictures.pictures.size).toBe(3);

    await device.save({ backdrop: 'image', 'backdrop-image': second.revision });
    expect([...pictures.pictures.keys()]).toEqual([second.revision]);

    // An unsaved upload from another device survives for an hour; an older one goes with the next upload.
    const pending = (await device.upload(await picture(200, 200, 'jpeg'))).json() as { revision: string };
    const stale = (await device.upload(await picture(250, 250, 'jpeg'))).json() as { revision: string };
    pictures.pictures.get(stale.revision)!.modifiedAt = new Date(Date.now() - 2 * hour);
    await device.upload(await picture(260, 260, 'jpeg'));
    expect(pictures.pictures.has(stale.revision)).toBe(false);
    expect(pictures.pictures.has(pending.revision)).toBe(true);
    expect(pictures.pictures.has(second.revision)).toBe(true);
  });

  it('serves and accepts pictures only for the owner and only when storage exists', async () => {
    const stranger = start({ principal: { ...owner, objectId: '00000000-0000-4000-8000-000000000000' } }).boot();
    expect((await stranger.upload(await picture(100, 100))).statusCode).toBe(403);
    expect((await stranger.image('a'.repeat(32))).statusCode).toBe(403);

    const without = start({ store: false }).boot();
    expect((await without.upload(await picture(100, 100))).statusCode).toBe(503);
    expect((await without.image('a'.repeat(32))).statusCode).toBe(503);
    expect((await without.save({ backdrop: 'image', 'backdrop-image': 'a'.repeat(32) })).statusCode).toBe(503);

    const device = start().boot();
    expect((await device.image('a'.repeat(32))).statusCode).toBe(404);
    expect((await device.image('..%2F..%2Fsecret')).statusCode).toBe(400);
    expect((await device.app.inject({ method: 'GET', url: '/settings/appearance/backdrop/' + 'a'.repeat(32) })).statusCode).toBe(401);
  });
});

describe('Backdrop through PI', () => {
  const running: ReturnType<typeof world>[] = [];
  afterEach(async () => { await Promise.all(running.splice(0).flatMap(({ apps }) => apps.map((app) => app.close()))); });
  const pi = { kind: 'jarvis-agent' as const, objectId: 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef', tenantId: config.auth.tenantId };
  /** The PI agent's own dispatch identity, the only one that may declare a chat turn or a background wake. */
  const dispatch = { kind: 'jarvis-agent' as const, objectId: piDispatchObjectId, tenantId: config.auth.tenantId };

  it('sets dots, a colour and the picture the owner already uploaded, like any other Appearance setting', async () => {
    const shared = world();
    running.push(shared);
    const phone = shared.boot();
    const jarvis = shared.boot(pi);
    const { revision } = (await phone.upload(await picture(800, 600))).json() as { revision: string };
    await phone.save({ backdrop: 'image', 'backdrop-image': revision });

    expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'color', 'backdrop-color': '#2a2423' } })).outcome).toBe('ok');
    expect(await phone.profile()).toMatchObject({ backdrop: 'color', 'backdrop-color': '#2a2423', 'backdrop-image': revision });
    expect((await jarvis.tool('update_settings', { settings: { appearance: { backdrop: 'dots' } } })).outcome).toBe('ok');
    expect(await phone.profile()).toMatchObject({ backdrop: 'dots', 'backdrop-image': revision });
    expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'image' } })).outcome).toBe('ok');
    expect(await phone.profile()).toMatchObject({ backdrop: 'image', 'backdrop-image': revision });
    expect((await phone.image(revision)).statusCode).toBe(200);
    expect(shared.requested).toEqual([]);
  });

  it('never deletes the saved picture for a theme reset, a colour or unrelated settings, in a chat turn or a wake', async () => {
    const shared = world({ confirm: true });
    running.push(shared);
    const phone = shared.boot();
    const jarvis = shared.boot(dispatch);
    const { revision } = (await phone.upload(await picture(800, 600))).json() as { revision: string };
    await phone.save({ backdrop: 'image', 'backdrop-image': revision });

    for (const mode of ['turn', 'wake'] as const) {
      expect((await jarvis.tool('set_theme', { tokens: { reset: true } }, mode)).outcome).toBe('ok');
      expect((await jarvis.tool('set_theme', { tokens: { accent: '#14CBA5' } }, mode)).outcome).toBe('ok');
      expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'color', 'backdrop-color': '#2a2423' } }, mode)).outcome).toBe('ok');
      expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'dots' } }, mode)).outcome).toBe('ok');
      // Naming the picture that is already saved is a selection, not a removal.
      expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'image', 'backdrop-image': revision } }, mode)).outcome).toBe('ok');
      expect(await phone.profile()).toMatchObject({ backdrop: 'image', 'backdrop-image': revision });
      expect(shared.pictures.pictures.has(revision)).toBe(true);
    }
    expect(shared.requested).toEqual([]);
  });

  it('refuses to clear or replace the saved picture in a background wake and changes nothing', async () => {
    const shared = world({ confirm: true });
    running.push(shared);
    const phone = shared.boot();
    const jarvis = shared.boot(dispatch);
    const { revision } = (await phone.upload(await picture(800, 600))).json() as { revision: string };
    await phone.save({ backdrop: 'image', 'backdrop-image': revision });
    const replacement = (await phone.upload(await picture(300, 400))).json() as { revision: string };
    const before = await phone.profile();

    for (const appearance of [{ backdrop: 'dots', 'backdrop-image': null }, { backdrop: 'image', 'backdrop-image': replacement.revision }]) {
      const refused = await jarvis.tool('update_settings', { settings: { appearance } }, 'wake');
      expect(refused.outcome, JSON.stringify(appearance)).toBe('refused');
      expect(refused.result.refused).toContain('never deletes');
    }
    expect((await jarvis.tool('set_theme', { tokens: { 'backdrop-image': null } }, 'wake')).outcome).toBe('refused');
    expect(await phone.profile()).toEqual(before);
    expect([...shared.pictures.pictures.keys()].sort()).toEqual([revision, replacement.revision].sort());
    expect(shared.requested).toEqual([]);
  });

  it('removes or replaces the saved picture in a chat turn only as a delete action', async () => {
    const shared = world({ confirm: true });
    running.push(shared);
    const phone = shared.boot();
    const jarvis = shared.boot(dispatch);
    const first = (await phone.upload(await picture(800, 600))).json() as { revision: string };
    await phone.save({ backdrop: 'image', 'backdrop-image': first.revision });
    const second = (await phone.upload(await picture(300, 400))).json() as { revision: string };

    expect((await jarvis.tool('update_settings', { settings: { appearance: { backdrop: 'image', 'backdrop-image': second.revision } } }, 'turn')).outcome).toBe('ok');
    expect(shared.requested).toEqual(['delete: Remove your saved backdrop picture.']);
    expect(await phone.profile()).toMatchObject({ backdrop: 'image', 'backdrop-image': second.revision });
    expect([...shared.pictures.pictures.keys()]).toEqual([second.revision]);

    expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'dots', 'backdrop-image': null } }, 'turn')).outcome).toBe('ok');
    expect(shared.requested).toHaveLength(2);
    expect(await phone.profile()).toMatchObject({ backdrop: 'dots', 'backdrop-image': null });
    expect(shared.pictures.pictures.size).toBe(0);
  });

  it('cannot remove the saved picture when owner actions are unavailable, and the owner can still upload a new one', async () => {
    const shared = world();
    running.push(shared);
    const phone = shared.boot();
    const jarvis = shared.boot(dispatch);
    const { revision } = (await phone.upload(await picture(800, 600))).json() as { revision: string };
    await phone.save({ backdrop: 'image', 'backdrop-image': revision });

    const refused = await jarvis.tool('update_settings', { settings: { appearance: { backdrop: 'dots', 'backdrop-image': null } } }, 'turn');
    expect(refused.outcome).toBe('refused');
    expect(refused.result.refused).toContain('unavailable');
    expect(await phone.profile()).toMatchObject({ backdrop: 'image', 'backdrop-image': revision });
    expect(shared.pictures.pictures.has(revision)).toBe(true);

    // The owner's own replacement is unaffected.
    const next = (await phone.upload(await picture(300, 400))).json() as { revision: string };
    expect((await phone.save({ backdrop: 'image', 'backdrop-image': next.revision })).statusCode).toBe(200);
    expect([...shared.pictures.pictures.keys()]).toEqual([next.revision]);
  });

  it('can name only a picture the owner has stored, and can neither upload one nor read its bytes', async () => {
    const shared = world();
    running.push(shared);
    const phone = shared.boot();
    const jarvis = shared.boot(pi);
    const { revision } = (await phone.upload(await picture(400, 300))).json() as { revision: string };
    await phone.save({ backdrop: 'image', 'backdrop-image': revision });
    const before = await phone.profile();

    for (const appearance of [{ backdrop: 'image', 'backdrop-image': 'a'.repeat(32) }, { 'backdrop-image': '../escape' }, { backdrop: 'image', 'backdrop-image': 'https://example.com/x.jpg' }]) {
      expect((await jarvis.tool('update_settings', { settings: { appearance } })).outcome, JSON.stringify(appearance)).toBe('refused');
    }
    expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'image', 'backdrop-image': 'b'.repeat(32) } })).result.refused).toContain('no longer available');
    expect(await phone.profile()).toEqual(before);

    expect((await jarvis.upload(await picture(100, 100))).statusCode).toBe(403);
    expect((await jarvis.image(revision)).statusCode).toBe(403);
    expect(shared.pictures.pictures.size).toBe(1);
  });

  it('refuses a picture it cannot check when pictures are unavailable', async () => {
    const jarvis = (() => { const next = world({ store: false }); running.push(next); return next.boot(pi); })();
    expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'image', 'backdrop-image': 'a'.repeat(32) } })).result.refused).toContain('unavailable');
    expect((await jarvis.tool('set_theme', { tokens: { backdrop: 'color', 'backdrop-color': '#2a2423' } })).outcome).toBe('ok');
  });
});