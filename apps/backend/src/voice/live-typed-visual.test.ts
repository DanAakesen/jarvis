import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import type { VisualContext } from '../core/visual-context.js';
import { FrameStore } from '../vision/frame-store.js';
import { ScreenVisionError, type ScreenVisionService } from '../vision/screen.js';
import { createVoiceFrameCaptioner, UNAVAILABLE_DESCRIPTION } from './iphone-vision.js';
import { createLiveTypedVisuals, type LiveTypedVisualTurn } from './live-typed-visual.js';

// Offline: the real frame store and captioner, a scripted vision model and a scripted call. Nothing is sent anywhere.
const OWNER = '00000000-0000-4000-8000-0000000000a1';
const SESSION = '42';
const NOW = Date.parse('2026-05-01T10:00:00.000Z');
const TURN = '5b0e7a11-3c2d-4f10-9a01-6d2c8b1e0001';

const stores: FrameStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function world(config: { readonly model?: () => Promise<string> } = {}) {
  const captions: Array<{ question?: string; turnId?: string }> = [];
  const records: Array<{ messageId: string; context: VisualContext }> = [];
  const clock = { now: NOW };
  const frameStore = new FrameStore(60_000, 16, () => clock.now);
  stores.push(frameStore);
  const controller = new AbortController();
  const view = { epoch: 1, grantId: 'grant-1', phase: 'live' as 'live' | 'degraded' | 'connecting', revoked: false, sharing: ['camera'] as Array<'camera' | 'screen'> };
  const captioner = createVoiceFrameCaptioner({
    frameStore,
    screenVision: {
      caption: async input => {
        captions.push({ ...(input.question ? { question: input.question } : {}), ...(input.turnId ? { turnId: input.turnId } : {}) });
        const description = await (config.model?.() ?? Promise.resolve('A red mug.'));
        return { description, capturedAt: input.capturedAt!.toISOString(), captionMs: 7 };
      },
    } as Pick<ScreenVisionService, 'caption'>,
    readVisionSettings: async () => ({ model: 'gpt-6-luna', limitUsd: 2 }),
  });
  const visuals = createLiveTypedVisuals({
    captioner,
    ownerObjectId: OWNER,
    sessionId: SESSION,
    snapshot: () => view,
    signal: controller.signal,
    record: async (messageId, context) => { records.push({ messageId, context }); },
    now: () => clock.now,
  });
  const share = (state: 'started' | 'stopped' | 'revoked', epoch = view.epoch, source: 'camera' | 'screen' = 'camera') =>
    visuals.lifecycle({ kind: 'share', epoch, source, state });
  const upload = async (turnId = TURN, capturedAt = clock.now) => {
    const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).jpeg().toBuffer();
    return frameStore.put({ ownerObjectId: OWNER, sessionId: SESSION, turnId, image, capturedAt });
  };
  const turn = (frameId: string, extra: Partial<LiveTypedVisualTurn> = {}): LiveTypedVisualTurn => ({
    visual: { source: 'camera', turnId: TURN, frameId, capturedAt: new Date(clock.now).toISOString() },
    messageId: 'm-1', text: 'What is this?', epoch: view.epoch, grantId: view.grantId, ...extra,
  });
  return { visuals, view, share, upload, turn, captions, records, controller, frameStore, clock };
}

const unused = (frameStore: FrameStore, frameId: string) =>
  frameStore.bind(frameId, { ownerObjectId: OWNER, sessionId: SESSION, turnId: TURN, messageId: 'm-probe' });

describe('the picture of a typed Send', () => {
  it('is described once, for its message, and kept as text with no image or handle', async () => {
    const w = world();
    w.share('started');
    const frameId = await w.upload();
    await expect(w.visuals.resolve(w.turn(frameId))).resolves.toEqual({
      source: 'camera', turnId: TURN, capturedAt: new Date(NOW).toISOString(), description: 'A red mug.',
    });
    expect(w.captions).toEqual([{ question: 'What is this?', turnId: TURN }]);
    expect(w.records).toEqual([{ messageId: 'm-1', context: expect.objectContaining({ description: 'A red mug.', visualReason: 'image_accepted', visualPath: 'caption' }) }]);
    expect(JSON.stringify(w.records)).not.toContain(frameId);

    // The handle is spent: a later message cannot reuse it.
    await expect(w.visuals.resolve(w.turn(frameId, { messageId: 'm-2' }))).resolves.toMatchObject({ description: UNAVAILABLE_DESCRIPTION });
    expect(w.captions).toHaveLength(1);
  });

  it.each([
    ['the share was stopped', (w: ReturnType<typeof world>) => { w.share('stopped'); w.view.sharing = []; }],
    ['the share was revoked', (w: ReturnType<typeof world>) => { w.share('revoked'); }],
    ['the share was restarted', (w: ReturnType<typeof world>) => { w.clock.now += 100; w.share('stopped'); w.clock.now += 100; w.share('started'); }],
    ['the call moved to a new epoch', (w: ReturnType<typeof world>) => { w.view.epoch = 2; }],
    ['another grant holds the call', (w: ReturnType<typeof world>) => { w.view.grantId = 'grant-2'; }],
    ['the grant was revoked', (w: ReturnType<typeof world>) => { w.view.revoked = true; }],
    ['the call is not live', (w: ReturnType<typeof world>) => { w.view.phase = 'connecting'; }],
    ['the call ended', (w: ReturnType<typeof world>) => { w.controller.abort(); }],
  ])('is unavailable, unread and discarded when %s', async (label, change) => {
    const w = world();
    w.share('started');
    const frameId = await w.upload();
    const turn = w.turn(frameId);
    change(w);
    await expect(w.visuals.resolve(turn)).resolves.toMatchObject({ source: 'camera', turnId: TURN, description: UNAVAILABLE_DESCRIPTION });
    expect(w.captions).toEqual([]);
    expect(w.records[0]!.context).toMatchObject({ visualReason: 'frame_unavailable' });
    // A restarted share's frame is refused by its age; every other case discards it outright.
    if (label !== 'the share was restarted') expect(unused(w.frameStore, frameId)).toBe(false);
  });

  it('refuses a frame received before the running share began, and one uploaded for another message', async () => {
    const w = world();
    const early = await w.upload();
    w.clock.now += 10_000;
    w.share('started');
    await expect(w.visuals.resolve(w.turn(early))).resolves.toMatchObject({ description: UNAVAILABLE_DESCRIPTION });
    const other = await w.upload('5b0e7a11-3c2d-4f10-9a01-6d2c8b1e0002');
    await expect(w.visuals.resolve(w.turn(other))).resolves.toMatchObject({ description: UNAVAILABLE_DESCRIPTION });
    expect(w.captions).toEqual([]);
  });

  it('withdraws a description when the share stops while it is being read', async () => {
    let release!: (description: string) => void;
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const w = world({ model: () => { started(); return new Promise<string>(resolve => { release = resolve; }); } });
    w.share('started');
    const frameId = await w.upload();
    const pending = w.visuals.resolve(w.turn(frameId));
    await reading;
    w.share('stopped');
    w.view.sharing = [];
    release('A red mug.');
    await expect(pending).resolves.toMatchObject({ description: UNAVAILABLE_DESCRIPTION });
    expect(JSON.stringify(w.records)).not.toContain('red mug');
  });

  it('says the picture is unavailable when it cannot be described, keeping why', async () => {
    const w = world({ model: () => Promise.reject(new ScreenVisionError(429, 'Budget spent.', 'budget_exhausted')) });
    w.share('started');
    const context = await w.visuals.resolve(w.turn(await w.upload()));
    expect(context.description).toBe(UNAVAILABLE_DESCRIPTION);
    expect(w.records[0]!.context).toMatchObject({ visualReason: 'budget_exhausted' });
  });
});
