import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import type { VisualContext } from '../core/visual-context.js';
import { FrameStore } from '../vision/frame-store.js';
import { ScreenVisionError, ScreenVisionService, type ScreenFrameUsageStore } from '../vision/screen.js';
import { createVoiceFrameCaptioner, UNAVAILABLE_DESCRIPTION } from './iphone-vision.js';
import { createLiveTypedVisuals, type LiveTypedShareBound, type LiveTypedVisualTurn } from './live-typed-visual.js';

// Offline: the real frame store, captioner and vision service, a scripted model, ledger and call. Nothing is sent anywhere.
const OWNER = '00000000-0000-4000-8000-0000000000a1';
const SESSION = '42';
const NOW = Date.parse('2026-05-01T10:00:00.000Z');
const TURN = '5b0e7a11-3c2d-4f10-9a01-6d2c8b1e0001';

const stores: FrameStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

interface Config {
  readonly model?: (signal: AbortSignal) => Promise<string>;
  readonly settings?: () => Promise<void>;
  readonly record?: (context: VisualContext) => Promise<void>;
  /** A second grant on the same conversation: the same store and clock, its own call. */
  readonly after?: { readonly frameStore: FrameStore; readonly clock: { now: number } };
  readonly grantId?: string;
}

function world(config: Config = {}) {
  const captions: Array<{ question?: string }> = [];
  const reservations: string[] = [];
  const records: Array<{ messageId: string; context: VisualContext }> = [];
  const clock = config.after?.clock ?? { now: NOW };
  const frameStore = config.after?.frameStore ?? new FrameStore(60_000, 16, () => clock.now);
  if (!config.after) stores.push(frameStore);
  const controller = new AbortController();
  const view = { epoch: 1, grantId: config.grantId ?? 'grant-1', phase: 'live' as 'live' | 'degraded' | 'connecting', revoked: false, sharing: ['camera'] as Array<'camera' | 'screen'> };
  const screenVision = new ScreenVisionService(
    {
      describe: async input => {
        captions.push({ ...(input.question ? { question: input.question } : {}) });
        const description = await (config.model?.(input.signal) ?? Promise.resolve('A red mug.'));
        return { description, inputTokens: 1, outputTokens: 1 };
      },
    },
    {
      reserveImage: async (input: { eventId: string }) => { reservations.push(input.eventId); return 'reserved'; },
      recordImageTokens: async () => undefined,
    } as unknown as ScreenFrameUsageStore,
    () => clock.now,
  );
  const captioner = createVoiceFrameCaptioner({
    frameStore,
    screenVision,
    readVisionSettings: async () => {
      await config.settings?.();
      return { model: 'gpt-6-luna', limitUsd: 2 };
    },
  });
  const announced: LiveTypedShareBound[] = [];
  const visuals = createLiveTypedVisuals({
    captioner,
    ownerObjectId: OWNER,
    sessionId: SESSION,
    grantId: view.grantId,
    snapshot: () => view,
    signal: controller.signal,
    announce: frame => { announced.push(frame); },
    record: async (messageId, context) => {
      records.push({ messageId, context });
      await config.record?.(context);
    },
    now: () => clock.now,
  });
  const share = (state: 'started' | 'stopped' | 'revoked', epoch = view.epoch, source: 'camera' | 'screen' = 'camera') =>
    visuals.lifecycle({ kind: 'share', epoch, source, state });
  /** What `/screen/frames` does with `liveShareId`: only a running generation takes a frame. */
  const upload = async (turnId = TURN, shareId = announced.at(-1)?.shareId) => {
    const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).jpeg().toBuffer();
    const running = shareId === undefined ? undefined : frameStore.share(shareId, { ownerObjectId: OWNER, sessionId: SESSION });
    if (shareId !== undefined && !running) throw new Error('share_ended');
    return frameStore.put({ ownerObjectId: OWNER, sessionId: SESSION, turnId, image, capturedAt: clock.now,
      ...(running ? { share: running } : {}) });
  };
  const turn = (frameId: string, extra: Partial<LiveTypedVisualTurn> = {}): LiveTypedVisualTurn => ({
    visual: { source: 'camera', turnId: TURN, frameId, capturedAt: new Date(clock.now).toISOString() },
    messageId: 'm-1', text: 'What is this?', epoch: view.epoch, grantId: view.grantId, ...extra,
  });
  return { visuals, view, share, upload, turn, captions, reservations, records, announced, controller, frameStore, clock };
}

const unused = (frameStore: FrameStore, frameId: string) =>
  frameStore.bind(frameId, { ownerObjectId: OWNER, sessionId: SESSION, turnId: TURN, messageId: 'm-probe' });

function gate() {
  let release!: () => void;
  let reached!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  return { arrived, release: () => release(), pass: () => { reached(); return wait; } };
}

const gone = { description: UNAVAILABLE_DESCRIPTION };

describe('the picture of a typed Send', () => {
  it('announces each share generation under its own id, for this grant and epoch only', () => {
    const w = world();
    w.share('started');
    w.share('stopped');
    w.share('started');
    w.share('started', 1, 'screen');
    expect(w.announced).toEqual(['camera', 'camera', 'screen'].map(source => ({
      type: 'jarvis.live.share.bound', jarvisSessionId: SESSION, grantId: 'grant-1', epoch: 1, source,
      shareId: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/u),
    })));
    expect(new Set(w.announced.map(frame => frame.shareId)).size).toBe(3);
  });

  it('is described once, for its message, and kept as text with no image or handle', async () => {
    const w = world();
    w.share('started');
    const frameId = await w.upload();
    const context = await w.visuals.resolve(w.turn(frameId));
    expect(context).toEqual({
      source: 'camera', turnId: TURN, capturedAt: new Date(NOW).toISOString(), description: 'A red mug.',
    });
    expect(w.visuals.confirm(context)).toBe(context);
    expect(w.captions).toEqual([{ question: 'What is this?' }]);
    expect(w.records).toEqual([{ messageId: 'm-1', context: expect.objectContaining({ description: 'A red mug.', visualReason: 'image_accepted', visualPath: 'caption' }) }]);
    expect(JSON.stringify(w.records)).not.toContain(frameId);

    // The handle is spent: a later message cannot reuse it.
    await expect(w.visuals.resolve(w.turn(frameId, { messageId: 'm-2' }))).resolves.toMatchObject({ description: UNAVAILABLE_DESCRIPTION });
    expect(w.captions).toHaveLength(1);
  });

  it.each([
    ['the share was stopped', (w: ReturnType<typeof world>) => { w.share('stopped'); w.view.sharing = []; }],
    ['the share was revoked', (w: ReturnType<typeof world>) => { w.share('revoked'); }],
    ['the share stopped and restarted within one millisecond', (w: ReturnType<typeof world>) => { w.share('stopped'); w.share('started'); }],
    ['the epoch ended with no share event', (w: ReturnType<typeof world>) => { w.visuals.lifecycle({ kind: 'ended', epoch: 1 } as never); }],
    ['the call moved to a new epoch', (w: ReturnType<typeof world>) => { w.view.epoch = 2; }],
    ['another grant holds the call', (w: ReturnType<typeof world>) => { w.view.grantId = 'grant-2'; }],
    ['the grant was revoked', (w: ReturnType<typeof world>) => { w.view.revoked = true; }],
    ['the call is not live', (w: ReturnType<typeof world>) => { w.view.phase = 'connecting'; }],
    ['the call ended', (w: ReturnType<typeof world>) => { w.controller.abort(); }],
  ])('is unavailable, unread and discarded when %s', async (_label, change) => {
    const w = world();
    w.share('started');
    const frameId = await w.upload();
    const turn = w.turn(frameId);
    change(w);
    await expect(w.visuals.resolve(turn)).resolves.toMatchObject({ source: 'camera', turnId: TURN, ...gone });
    expect(w.captions).toEqual([]);
    expect(w.reservations).toEqual([]);
    expect(w.records[0]!.context).toMatchObject({ visualReason: 'frame_unavailable' });
    expect(unused(w.frameStore, frameId)).toBe(false);
  });

  it('refuses another grant\'s frame of the same conversation 500 ms later, and its ended share takes no more uploads', async () => {
    const a = world();
    a.share('started');
    const frameId = await a.upload();
    a.clock.now += 500;
    const b = world({ after: a, grantId: 'grant-2' });
    b.share('started');
    const turn = b.turn(frameId, { visual: { source: 'camera', turnId: TURN, frameId, capturedAt: new Date(NOW).toISOString() } });
    await expect(b.visuals.resolve(turn)).resolves.toMatchObject(gone);
    expect([...a.captions, ...b.captions]).toEqual([]);

    a.controller.abort();
    await expect(b.upload(TURN, a.announced[0]!.shareId)).rejects.toThrow('share_ended');
  });

  it('refuses a frame uploaded without the share, one for another message, and a capture time that is not the stored one', async () => {
    const w = world();
    const loose = await w.upload(TURN, undefined);
    w.share('started');
    await expect(w.visuals.resolve(w.turn(loose))).resolves.toMatchObject(gone);
    const other = await w.upload('5b0e7a11-3c2d-4f10-9a01-6d2c8b1e0002');
    await expect(w.visuals.resolve(w.turn(other))).resolves.toMatchObject(gone);
    const frameId = await w.upload();
    const spoofed = { source: 'camera' as const, turnId: TURN, frameId, capturedAt: '2030-01-01T00:00:00.000Z' };
    const context = await w.visuals.resolve(w.turn(frameId, { visual: spoofed }));
    expect(context).toMatchObject({ capturedAt: new Date(NOW).toISOString(), ...gone });
    expect(w.captions).toEqual([]);
  });

  it('starts no paid caption when the share stops while the vision settings are read', async () => {
    const settings = gate();
    const w = world({ settings: settings.pass });
    w.share('started');
    const pending = w.visuals.resolve(w.turn(await w.upload()));
    await settings.arrived;
    w.share('stopped');
    w.view.sharing = [];
    settings.release();
    await expect(pending).resolves.toMatchObject(gone);
    expect(w.reservations).toEqual([]);
    expect(w.captions).toEqual([]);
  });

  it('aborts the read and keeps no description when the share stops while it is being read', async () => {
    const model = gate();
    let reading: AbortSignal | undefined;
    const w = world({ model: async signal => { reading = signal; await model.pass(); return 'A red mug.'; } });
    w.share('started');
    const pending = w.visuals.resolve(w.turn(await w.upload()));
    await model.arrived;
    w.share('stopped');
    w.view.sharing = [];
    expect(reading!.aborted).toBe(true);
    model.release();
    await expect(pending).resolves.toMatchObject(gone);
    expect(JSON.stringify(w.records)).not.toContain('red mug');
  });

  it('withdraws a description when the share stops while it is being recorded', async () => {
    const record = gate();
    const w = world({ record: context => (context.description === 'A red mug.' ? record.pass() : Promise.resolve()) });
    w.share('started');
    const pending = w.visuals.resolve(w.turn(await w.upload()));
    await record.arrived;
    w.share('stopped');
    record.release();
    await expect(pending).resolves.toMatchObject(gone);
    expect(w.records.at(-1)!.context).toMatchObject({ visualReason: 'frame_unavailable', ...gone });
  });

  it.each([
    ['stopped', (w: ReturnType<typeof world>) => { w.share('stopped'); }],
    ['restarted', (w: ReturnType<typeof world>) => { w.share('stopped'); w.share('started'); }],
    ['ended with the call', (w: ReturnType<typeof world>) => { w.controller.abort(); }],
  ])('withdraws an accepted description at the handoff when the share %s since', async (_label, change) => {
    const w = world();
    w.share('started');
    const context = await w.visuals.resolve(w.turn(await w.upload()));
    change(w);
    expect(w.visuals.confirm(context)).toMatchObject({ source: 'camera', turnId: TURN, ...gone });
    expect(w.records.at(-1)!.context).toMatchObject({ visualReason: 'frame_unavailable', ...gone });
  });

  describe('retried after the call was lost', () => {
    // The first call uploaded the picture and never took the Send; the returning one has the same store and conversation.
    const lost = async (close: (a: ReturnType<typeof world>) => void, config: Config = {}) => {
      const a = world();
      a.share('started');
      const frameId = await a.upload();
      const turn = a.turn(frameId);
      close(a);
      a.clock.now += 5_000;
      const b = world({ ...config, after: a, grantId: 'grant-2' });
      b.view.sharing = [];
      return { a, b, frameId, retry: { ...turn, grantId: 'grant-2' } };
    };
    const lostLine = (a: ReturnType<typeof world>) => { a.visuals.close(true); a.controller.abort(); };

    it('describes the send-time picture once, without a running share', async () => {
      const { a, b, frameId, retry } = await lost(lostLine);
      const context = await b.visuals.resolve(retry);
      expect(context).toEqual({ source: 'camera', turnId: TURN, capturedAt: new Date(NOW).toISOString(), description: 'A red mug.' });
      expect(b.visuals.confirm(context)).toBe(context);
      expect([a.captions.length, b.captions.length]).toEqual([0, 1]);
      expect(unused(b.frameStore, frameId)).toBe(false);
    });

    it.each([
      ['the first call was ended instead', (a: ReturnType<typeof world>) => { a.visuals.close(false); }, () => {}],
      ['Dan stops the source on the returning call', lostLine, (b: ReturnType<typeof world>) => { b.share('stopped'); }],
      ['Dan ends the returning call', lostLine, (b: ReturnType<typeof world>) => { b.visuals.close(false); }],
      ['the frame expired', lostLine, (b: ReturnType<typeof world>) => { b.clock.now += 55_000; }],
    ])('is unavailable and unread when %s', async (_label, close, change) => {
      const { b, frameId, retry } = await lost(close);
      change(b);
      await expect(b.visuals.resolve(retry)).resolves.toMatchObject(gone);
      expect(b.captions).toEqual([]);
      expect(unused(b.frameStore, frameId)).toBe(false);
    });

    it('is withdrawn when Dan stops the source while it is being read', async () => {
      const model = gate();
      const { b, retry } = await lost(lostLine, { model: async () => { await model.pass(); return 'A red mug.'; } });
      const pending = b.visuals.resolve(retry);
      await model.arrived;
      b.share('stopped');
      model.release();
      await expect(pending).resolves.toMatchObject(gone);
      expect(JSON.stringify(b.records)).not.toContain('red mug');
    });

    it.each([
      ['sideband_lost', 'A red mug.'],
      ['hangup', UNAVAILABLE_DESCRIPTION],
    ])('follows why the epoch ended: %s', async (reason, description) => {
      const w = world();
      w.share('started');
      const frameId = await w.upload();
      const turn = w.turn(frameId);
      w.visuals.lifecycle({ kind: 'ended', epoch: 1, reason } as never);
      w.view.epoch = 2;
      w.share('started');
      await expect(w.visuals.resolve({ ...turn, epoch: 2 })).resolves.toMatchObject({ description });
    });
  });

  it('says the picture is unavailable when it cannot be described, keeping why', async () => {
    const w = world({ model: () => Promise.reject(new ScreenVisionError(429, 'Budget spent.', 'budget_exhausted')) });
    w.share('started');
    const context = await w.visuals.resolve(w.turn(await w.upload()));
    expect(context.description).toBe(UNAVAILABLE_DESCRIPTION);
    expect(w.records[0]!.context).toMatchObject({ visualReason: 'budget_exhausted' });
  });
});
