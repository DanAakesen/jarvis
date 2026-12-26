import type { VisualContext } from '../core/visual-context.js';
import type { FrameShare, FrameStore } from '../vision/frame-store.js';
import { ScreenVisionError, type ScreenVisionService } from '../vision/screen.js';

const MAX_CAPTURED_AT_SKEW_MS = 60_000;
const PENDING_PHOTO_TTL_MS = 60_000;
const MAX_DESCRIPTION_CHARACTERS = 12_000;
const MAX_QUESTION_CHARACTERS = 500;
const CAPTURE_TIMEOUT_MS = 14_000;
const MAX_BUFFERED_TURN_FRAMES = 4;
const MAX_UNAVAILABLE_TURNS = 8;
const VALID_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
export const UNAVAILABLE_DESCRIPTION = 'Shared frame unavailable for this request.';

export type VoiceVisualReason =
  | 'image_accepted'
  | 'frame_unavailable'
  | 'budget_exhausted'
  | 'daily_limit'
  | 'frame_rate_limited'
  | 'timeout'
  | 'camera_off'
  | 'vision_failed';

export interface VoiceFrameCaptioner {
  captionFrame(input: {
    readonly ownerObjectId: string;
    readonly sessionId: string;
    readonly frameId: string;
    readonly turnId?: string;
    // The message the frame is bound to. Voice uses its own turn; a Chat turn passes the saved owner message.
    readonly messageId?: string;
    readonly question?: string;
    readonly capturedAt?: Date;
    // Live typed: the frame must be of this share generation and `capturedAt` the time stored at upload, which is what is used.
    readonly shareId?: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly description: string; readonly capturedAt: string; readonly captionMs: number }>;
  discardFrame?(input: {
    readonly ownerObjectId: string;
    readonly sessionId: string;
    readonly frameId: string;
    readonly turnId?: string;
  }): void;
  /** Opens a share generation that Live uploads bind to. Without it typed Send takes no picture. */
  openShare?(input: Parameters<FrameStore['openShare']>[0]): FrameShare;
  /** A frame kept from a lost call, and Dan's Stop or End of it: see `FrameStore`. */
  lostShare?: FrameStore['lostShare'];
  forgetLost?: FrameStore['forgetLost'];
}

export function createVoiceFrameCaptioner(dependencies: {
  readonly frameStore: Pick<FrameStore, 'bind' | 'consume' | 'discard'> &
    Partial<Pick<FrameStore, 'metadata' | 'openShare' | 'lostShare' | 'forgetLost'>>;
  readonly screenVision: Pick<ScreenVisionService, 'caption'>;
  readonly readVisionSettings: () => Promise<{
    readonly model: string;
    readonly reasoningEffort?: string;
    readonly limitUsd: number;
  }>;
}): VoiceFrameCaptioner {
  const openShare = dependencies.frameStore.openShare?.bind(dependencies.frameStore);
  const lostShare = dependencies.frameStore.lostShare?.bind(dependencies.frameStore);
  const forgetLost = dependencies.frameStore.forgetLost?.bind(dependencies.frameStore);
  return {
    ...(openShare ? { openShare } : {}),
    ...(lostShare ? { lostShare } : {}),
    ...(forgetLost ? { forgetLost } : {}),
    async captionFrame(input) {
      const identity = {
        ownerObjectId: input.ownerObjectId,
        sessionId: input.sessionId,
        messageId: input.messageId ?? `voice:${input.turnId ?? input.frameId}`,
        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
      };
      if (!dependencies.frameStore.bind(input.frameId, identity)) {
        throw new ScreenVisionError(404, 'Frame unavailable');
      }
      let capturedAt = input.capturedAt;
      if (input.shareId !== undefined) {
        const stored = dependencies.frameStore.metadata?.(input.frameId, identity);
        if (stored?.shareId !== input.shareId || stored.capturedAt === undefined ||
            (capturedAt !== undefined && capturedAt.getTime() !== stored.capturedAt)) {
          throw new ScreenVisionError(404, 'Frame unavailable');
        }
        capturedAt = new Date(stored.capturedAt);
      }
      const image = dependencies.frameStore.consume(input.frameId, identity);
      if (!image) throw new ScreenVisionError(404, 'Frame unavailable');
      try {
        const vision = await dependencies.readVisionSettings();
        const result = await dependencies.screenVision.caption({
          sessionId: input.sessionId,
          image,
          model: vision.model,
          ...(vision.reasoningEffort === undefined ? {} : { reasoningEffort: vision.reasoningEffort }),
          limitUsd: vision.limitUsd,
          signal: input.signal,
          ...(input.question === undefined ? {} : { question: input.question }),
          ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
          ...(capturedAt === undefined ? {} : { capturedAt }),
        });
        return { description: result.description, capturedAt: result.capturedAt, captionMs: result.captionMs };
      } finally {
        image.fill(0);
      }
    },
    discardFrame(input) {
      dependencies.frameStore.discard(input.frameId, {
        ownerObjectId: input.ownerObjectId,
        sessionId: input.sessionId,
        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
      });
    },
  };
}

export interface IphoneVoiceVisionClock {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (timer: ReturnType<typeof setTimeout> | undefined) => void;
}

export interface IphoneVoiceVisionOptions {
  readonly captioner: VoiceFrameCaptioner;
  readonly ownerObjectId: string;
  readonly getSessionId: () => string | undefined;
  readonly sendClient: (event: Record<string, unknown>) => void;
  readonly clock: IphoneVoiceVisionClock;
  readonly wallNow?: () => number;
  readonly log?: (
    level: 'info' | 'warn',
    fields: { readonly path: 'caption'; readonly channel: 'voice'; readonly reason?: VoiceVisualReason; readonly captionMs?: number },
  ) => void;
}

export interface IphoneVisualCapture {
  readonly context: VisualContext;
  readonly commit: () => void;
}

interface ParsedScreenContext {
  readonly source: VisualContext['source'];
  readonly capturedAt: string;
  readonly capturedAtDate: Date;
  readonly itemId?: string;
  readonly frameId?: string;
  readonly question?: string;
  readonly description?: string;
}

interface PendingPhoto {
  readonly source: VisualContext['source'];
  readonly expiresAtClock: number;
  readonly expiresAtWall: number;
  readonly controller?: AbortController;
  readonly promise: Promise<VisualContext | undefined>;
}

type PendingTurnOutcome =
  | { readonly kind: 'frame'; readonly frame: ParsedScreenContext }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'camera_off' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' };

interface PendingTurn {
  readonly itemId: string;
  readonly finish: (outcome: PendingTurnOutcome) => void;
}

interface ScreenTurn {
  readonly sessionId: string;
  result?: VisualContext | 'unavailable';
  wake?: () => void;
}

function validId(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_ID_PATTERN.test(value) ? value : undefined;
}

function truncateQuestion(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, MAX_QUESTION_CHARACTERS).join('').trim() || undefined;
}

export function mapVisionErrorReason(error: unknown): VoiceVisualReason {
  if (error instanceof ScreenVisionError) {
    if (error.code === 'budget_exhausted' || error.code === 'daily_limit' || error.code === 'frame_rate_limited') {
      return error.code;
    }
    if (error.statusCode === 404) return 'frame_unavailable';
  }
  return 'vision_failed';
}

function isTurnScopedItemId(itemId: string | undefined): itemId is string {
  return typeof itemId === 'string' && itemId.startsWith('input_');
}

// Routes iPhone Voice photos, live camera frames and screen captions through the same
// /screen/frames + vision-budget captioning boundary as Windows Voice, never to GPT-Realtime.
export class IphoneVoiceVision {
  private readonly wallNow: () => number;
  private cameraOn = false;
  private closed = false;
  private pendingPhoto: PendingPhoto | undefined;
  private pendingTurn: PendingTurn | undefined;
  private readonly turnFrames = new Map<string, ParsedScreenContext>();
  private readonly unavailableTurns = new Set<string>();
  private screenShareId: string | undefined;
  // Only spoken turns begun under this broadcast can receive its result. A new broadcast
  // cannot answer an older question, even if its transcript arrives after the switch.
  private readonly screenTurns = new Map<string, ScreenTurn>();

  constructor(private readonly options: IphoneVoiceVisionOptions) {
    this.wallNow = options.wallNow ?? Date.now;
  }

  beginScreenTurn(itemId: string): void {
    const sessionId = this.options.getSessionId();
    if (!sessionId || !this.screenShareId || this.closed || this.screenTurns.has(itemId)) return;
    if (this.screenTurns.size >= MAX_BUFFERED_TURN_FRAMES) {
      const oldest = this.screenTurns.keys().next().value;
      if (oldest !== undefined) this.dropScreenTurn(oldest);
    }
    this.screenTurns.set(itemId, { sessionId });
  }

  screenShareForTurn(itemId: string): string | undefined {
    const turn = this.screenTurns.get(itemId);
    return turn && turn.sessionId === this.options.getSessionId() ? this.screenShareId : undefined;
  }

  private dropScreenTurn(itemId: string): void {
    const turn = this.screenTurns.get(itemId);
    this.screenTurns.delete(itemId);
    turn?.wake?.();
  }

  /** Wait alongside preparation. A ready result stays revocable until the synchronous handoff to PI. */
  prepareScreenTurn(itemId: string, signal: AbortSignal) {
    const turn = this.screenTurns.get(itemId);
    if (!turn || turn.wake) return undefined;
    const cancel = () => {
      if (this.screenTurns.get(itemId) === turn) this.dropScreenTurn(itemId);
    };
    if (signal.aborted || !this.screenShareForTurn(itemId)) {
      cancel();
      return undefined;
    }
    const ready = new Promise<void>(resolve => {
      if (turn.result) return resolve();
      const timer = this.options.clock.setTimeout(cancel, CAPTURE_TIMEOUT_MS);
      signal.addEventListener('abort', cancel, { once: true });
      turn.wake = () => {
        delete turn.wake;
        this.options.clock.clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        resolve();
      };
    });
    const take = (): VisualContext | undefined => {
      if (this.screenTurns.get(itemId) !== turn) return undefined;
      cancel();
      if (signal.aborted || turn.sessionId !== this.options.getSessionId()) return undefined;
      if (turn.result === 'unavailable') return this.unavailableContext('screen');
      if (turn.result) this.sendAccepted(itemId);
      return turn.result;
    };
    return { ready, take, cancel };
  }

  receive(event: Record<string, unknown>): boolean {
    if (event.type === 'jarvis.screen.state') {
      const shareId = validId(event.shareId);
      if (shareId !== this.screenShareId) {
        for (const id of this.screenTurns.keys()) this.dropScreenTurn(id);
      }
      this.screenShareId = this.closed ? undefined : shareId;
      return true;
    }
    if ((event.type === 'jarvis.screen.context' && event.source === 'screen') ||
        (event.type === 'jarvis.screen.context.unavailable' && event.shareId !== undefined)) {
      const itemId = validId(event.itemId);
      // Older phones sent a description without an item id. It is never a standalone photo.
      if (!isTurnScopedItemId(itemId) || !event.shareId || event.shareId !== this.screenShareForTurn(itemId)) return true;
      const turn = this.screenTurns.get(itemId);
      if (!turn || turn.result) return true;
      if (event.type === 'jarvis.screen.context.unavailable') {
        turn.result = 'unavailable';
      } else {
        const frame = this.parseScreenContext(event, itemId);
        if (!frame?.description || frame.frameId) {
          this.sendUnavailable(itemId, 'vision_failed');
          turn.result = 'unavailable';
        } else {
          turn.result = { source: 'screen', description: frame.description, capturedAt: frame.capturedAt };
        }
      }
      turn.wake?.();
      return true;
    }
    if (event.type === 'jarvis.camera.state') {
      if (typeof event.on !== 'boolean') return false;
      this.cameraOn = event.on && !this.closed;
      if (!this.cameraOn) {
        this.pendingTurn?.finish({ kind: 'camera_off' });
      }
      return true;
    }

    if (event.type === 'jarvis.screen.context.unavailable') {
      const itemId = validId(event.itemId);
      if (itemId && this.screenTurns.has(itemId) && !this.cameraOn) return true;
      if (itemId && this.pendingTurn?.itemId === itemId) {
        this.pendingTurn.finish({ kind: 'unavailable' });
      } else if (isTurnScopedItemId(itemId)) {
        this.discardTurnFrame(itemId);
        this.recordUnavailableTurn(itemId);
      }
      return true;
    }

    if (event.type !== 'jarvis.screen.context') return false;
    if (this.closed) return true;

    const itemId = validId(event.itemId);
    const parsed = this.parseScreenContext(event, itemId);
    const sessionId = this.options.getSessionId();
    if (!parsed || !sessionId) {
      this.sendUnavailable(itemId, 'vision_failed');
      return true;
    }

    if (isTurnScopedItemId(parsed.itemId)) {
      this.unavailableTurns.delete(parsed.itemId);
      if (this.pendingTurn?.itemId === parsed.itemId) {
        this.pendingTurn.finish({ kind: 'frame', frame: parsed });
      } else {
        this.bufferTurnFrame(parsed.itemId, parsed, sessionId);
      }
      return true;
    }

    this.acceptStandaloneContext(parsed, sessionId);
    return true;
  }

  willCapture(turnId: string): boolean {
    return !this.closed && Boolean(
      this.getActivePendingPhoto() || this.cameraOn || this.turnFrames.has(turnId) || this.unavailableTurns.has(turnId),
    );
  }

  async capture(
    turnId: string,
    turnText: string,
    signal: AbortSignal,
    options: { readonly typed?: boolean } = {},
  ): Promise<IphoneVisualCapture | undefined> {
    if (this.closed || signal.aborted) return undefined;

    const photo = this.getActivePendingPhoto();
    if (photo) {
      this.discardTurnFrame(turnId);
      this.unavailableTurns.delete(turnId);
      return this.capturePendingPhoto(photo, signal);
    }

    if (this.unavailableTurns.delete(turnId)) {
      return { context: this.unavailableContext('camera'), commit: () => {} };
    }

    const buffered = this.turnFrames.get(turnId);
    if (buffered) {
      this.turnFrames.delete(turnId);
      return this.resolveTurnFrame(buffered, turnText, signal);
    }

    if (!this.cameraOn) return undefined;
    // A typed turn has no spoken item id for a live frame to carry, so waiting would only hold the reply back.
    if (options.typed) return undefined;

    const outcome = await this.waitForTurnFrame(turnId, signal);
    if (outcome.kind === 'aborted' || outcome.kind === 'camera_off') return undefined;
    if (outcome.kind === 'unavailable' || outcome.kind === 'timeout') {
      if (outcome.kind === 'timeout') {
        this.options.log?.('warn', { path: 'caption', channel: 'voice', reason: 'timeout' });
      }
      return { context: this.unavailableContext('camera'), commit: () => {} };
    }
    return this.resolveTurnFrame(outcome.frame, turnText, signal);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.screenShareId = undefined;
    for (const id of this.screenTurns.keys()) this.dropScreenTurn(id);
    this.cameraOn = false;
    this.pendingPhoto?.controller?.abort();
    this.pendingPhoto = undefined;
    this.pendingTurn?.finish({ kind: 'aborted' });
    this.pendingTurn = undefined;
    const sessionId = this.options.getSessionId();
    if (sessionId) {
      for (const frame of this.turnFrames.values()) {
        if (frame.frameId) {
          this.options.captioner.discardFrame?.({
            ownerObjectId: this.options.ownerObjectId,
            sessionId,
            frameId: frame.frameId,
            ...(frame.itemId ? { turnId: frame.itemId } : {}),
          });
        }
      }
    }
    this.turnFrames.clear();
    this.unavailableTurns.clear();
  }

  private parseScreenContext(event: Record<string, unknown>, itemId: string | undefined): ParsedScreenContext | undefined {
    const source = event.source === 'camera' || event.source === 'screen' ? event.source : undefined;
    if (!source) return undefined;
    if (event.itemId !== undefined && !itemId) return undefined;
    if (typeof event.capturedAt !== 'string') return undefined;
    const parsedTime = Date.parse(event.capturedAt);
    if (!Number.isFinite(parsedTime) || Math.abs(this.wallNow() - parsedTime) > MAX_CAPTURED_AT_SKEW_MS) {
      return undefined;
    }
    const frameId = validId(event.frameId);
    if (event.frameId !== undefined && !frameId) return undefined;
    const rawDescription = typeof event.description === 'string' && event.description.trim() &&
      event.description.length <= MAX_DESCRIPTION_CHARACTERS
      ? event.description
      : undefined;
    if (!frameId && !rawDescription) return undefined;
    const question = typeof event.question === 'string' ? truncateQuestion(event.question) : undefined;
    return {
      source,
      capturedAt: event.capturedAt,
      capturedAtDate: new Date(parsedTime),
      ...(itemId ? { itemId } : {}),
      ...(frameId ? { frameId } : {}),
      ...(question ? { question } : {}),
      ...(rawDescription ? { description: rawDescription } : {}),
    };
  }

  private isPendingPhotoExpired(photo: PendingPhoto): boolean {
    return this.options.clock.now() >= photo.expiresAtClock || this.wallNow() >= photo.expiresAtWall;
  }

  private getActivePendingPhoto(): PendingPhoto | undefined {
    const photo = this.pendingPhoto;
    if (!photo) return undefined;
    if (this.isPendingPhotoExpired(photo)) {
      photo.controller?.abort();
      this.pendingPhoto = undefined;
      return undefined;
    }
    return photo;
  }

  private acceptStandaloneContext(frame: ParsedScreenContext, sessionId: string): void {
    this.pendingPhoto?.controller?.abort();
    const expiresAtClock = this.options.clock.now() + PENDING_PHOTO_TTL_MS;
    const expiresAtWall = this.wallNow() + PENDING_PHOTO_TTL_MS;
    if (!frame.frameId) {
      const ready: VisualContext = {
        source: frame.source,
        description: frame.description!,
        capturedAt: frame.capturedAt,
      };
      this.pendingPhoto = {
        source: frame.source,
        expiresAtClock,
        expiresAtWall,
        promise: Promise.resolve(ready),
      };
      this.sendAccepted(frame.itemId);
      this.options.log?.('info', { path: 'caption', channel: 'voice', reason: 'image_accepted' });
      return;
    }

    const controller = new AbortController();
    const pending: PendingPhoto = {
      source: frame.source,
      expiresAtClock,
      expiresAtWall,
      controller,
      promise: this.captionParsedFrame(frame, sessionId, frame.question, controller.signal).then(context => {
        if ((!context || this.isPendingPhotoExpired(pending)) && this.pendingPhoto === pending) {
          this.pendingPhoto = undefined;
        }
        return context;
      }),
    };
    this.pendingPhoto = pending;
  }

  private async capturePendingPhoto(photo: PendingPhoto, signal: AbortSignal): Promise<IphoneVisualCapture | undefined> {
    const settled = await this.raceWithTimeoutAndAbort(photo.promise, signal);
    if (settled.kind === 'aborted') return undefined;
    if (this.pendingPhoto !== photo || this.isPendingPhotoExpired(photo)) {
      if (this.pendingPhoto === photo) {
        photo.controller?.abort();
        this.pendingPhoto = undefined;
      }
      return undefined;
    }
    const commit = () => {
      if (this.pendingPhoto === photo) this.pendingPhoto = undefined;
    };
    if (settled.kind === 'timeout') {
      this.options.log?.('warn', { path: 'caption', channel: 'voice', reason: 'timeout' });
      return {
        context: this.unavailableContext(photo.source),
        commit: () => {
          photo.controller?.abort();
          commit();
        },
      };
    }
    if (!settled.value) {
      return { context: this.unavailableContext(photo.source), commit };
    }
    return { context: settled.value, commit };
  }

  private async resolveTurnFrame(
    frame: ParsedScreenContext,
    turnText: string,
    signal: AbortSignal,
  ): Promise<IphoneVisualCapture | undefined> {
    if (signal.aborted || this.closed) return undefined;
    if (!frame.frameId) {
      this.sendAccepted(frame.itemId);
      this.options.log?.('info', { path: 'caption', channel: 'voice', reason: 'image_accepted' });
      return {
        context: { source: frame.source, description: frame.description!, capturedAt: frame.capturedAt },
        commit: () => {},
      };
    }
    const sessionId = this.options.getSessionId();
    if (!sessionId) {
      this.sendUnavailable(frame.itemId, 'vision_failed');
      return { context: this.unavailableContext(frame.source), commit: () => {} };
    }

    const timeoutController = new AbortController();
    const timer = this.options.clock.setTimeout(() => timeoutController.abort(), CAPTURE_TIMEOUT_MS);
    try {
      const context = await this.captionParsedFrame(
        frame,
        sessionId,
        frame.question ?? truncateQuestion(turnText),
        AbortSignal.any([signal, timeoutController.signal]),
      );
      if (signal.aborted || this.closed) return undefined;
      if (timeoutController.signal.aborted) {
        this.options.log?.('warn', { path: 'caption', channel: 'voice', reason: 'timeout' });
        return { context: this.unavailableContext(frame.source), commit: () => {} };
      }
      return { context: context ?? this.unavailableContext(frame.source), commit: () => {} };
    } finally {
      this.options.clock.clearTimeout(timer);
    }
  }

  private async captionParsedFrame(
    frame: ParsedScreenContext,
    sessionId: string,
    question: string | undefined,
    signal: AbortSignal,
  ): Promise<VisualContext | undefined> {
    try {
      const result = await this.options.captioner.captionFrame({
        ownerObjectId: this.options.ownerObjectId,
        sessionId,
        frameId: frame.frameId!,
        ...(frame.itemId ? { turnId: frame.itemId } : {}),
        ...(question ? { question } : {}),
        capturedAt: frame.capturedAtDate,
        signal,
      });
      if (signal.aborted || this.closed) return undefined;
      this.sendAccepted(frame.itemId);
      this.options.log?.('info', {
        path: 'caption',
        channel: 'voice',
        reason: 'image_accepted',
        captionMs: Math.round(result.captionMs),
      });
      return {
        source: frame.source,
        description: result.description,
        capturedAt: result.capturedAt,
      };
    } catch (error) {
      if (signal.aborted || this.closed) return undefined;
      const reason = mapVisionErrorReason(error);
      this.sendUnavailable(frame.itemId, reason);
      this.options.log?.('warn', { path: 'caption', channel: 'voice', reason });
      return undefined;
    }
  }

  private waitForTurnFrame(itemId: string, signal: AbortSignal): Promise<PendingTurnOutcome> {
    this.pendingTurn?.finish({ kind: 'aborted' });
    return new Promise<PendingTurnOutcome>(resolve => {
      if (signal.aborted || this.closed) {
        resolve({ kind: 'aborted' });
        return;
      }
      const finish = (outcome: PendingTurnOutcome) => {
        this.options.clock.clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (this.pendingTurn?.itemId === itemId && this.pendingTurn.finish === finish) {
          this.pendingTurn = undefined;
        }
        resolve(outcome);
      };
      const onAbort = () => finish({ kind: 'aborted' });
      const timer = this.options.clock.setTimeout(() => finish({ kind: 'timeout' }), CAPTURE_TIMEOUT_MS);
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingTurn = { itemId, finish };
    });
  }

  private raceWithTimeoutAndAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
  ): Promise<{ readonly kind: 'value'; readonly value: T } | { readonly kind: 'aborted' } | { readonly kind: 'timeout' }> {
    return new Promise(resolve => {
      if (signal.aborted || this.closed) {
        resolve({ kind: 'aborted' });
        return;
      }
      let done = false;
      const finish = (
        result: { readonly kind: 'value'; readonly value: T } | { readonly kind: 'aborted' } | { readonly kind: 'timeout' },
      ) => {
        if (done) return;
        done = true;
        this.options.clock.clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onAbort = () => finish({ kind: 'aborted' });
      const timer = this.options.clock.setTimeout(() => finish({ kind: 'timeout' }), CAPTURE_TIMEOUT_MS);
      signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(
        value => finish({ kind: 'value', value }),
        () => finish({ kind: 'value', value: undefined as T }),
      );
    });
  }

  private bufferTurnFrame(itemId: string, frame: ParsedScreenContext, sessionId: string): void {
    this.discardTurnFrame(itemId);
    while (this.turnFrames.size >= MAX_BUFFERED_TURN_FRAMES) {
      const oldestKey = this.turnFrames.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.turnFrames.get(oldestKey);
      this.turnFrames.delete(oldestKey);
      if (oldest?.frameId) {
        this.options.captioner.discardFrame?.({
          ownerObjectId: this.options.ownerObjectId,
          sessionId,
          frameId: oldest.frameId,
          ...(oldest.itemId ? { turnId: oldest.itemId } : {}),
        });
      }
    }
    this.turnFrames.set(itemId, frame);
  }

  private discardTurnFrame(itemId: string): void {
    const existing = this.turnFrames.get(itemId);
    if (!existing) return;
    this.turnFrames.delete(itemId);
    const sessionId = this.options.getSessionId();
    if (sessionId && existing.frameId) {
      this.options.captioner.discardFrame?.({
        ownerObjectId: this.options.ownerObjectId,
        sessionId,
        frameId: existing.frameId,
        ...(existing.itemId ? { turnId: existing.itemId } : {}),
      });
    }
  }

  private recordUnavailableTurn(itemId: string): void {
    this.unavailableTurns.delete(itemId);
    while (this.unavailableTurns.size >= MAX_UNAVAILABLE_TURNS) {
      const oldest = this.unavailableTurns.values().next().value;
      if (oldest === undefined) break;
      this.unavailableTurns.delete(oldest);
    }
    this.unavailableTurns.add(itemId);
  }

  private sendAccepted(itemId: string | undefined): void {
    this.options.sendClient({
      type: 'jarvis.visual_context',
      visualPath: 'caption',
      ...(itemId ? { itemId } : {}),
    });
  }

  private sendUnavailable(itemId: string | undefined, reason: VoiceVisualReason): void {
    this.options.sendClient({
      type: 'jarvis.screen.context.unavailable',
      reason,
      ...(itemId ? { itemId } : {}),
    });
  }

  private unavailableContext(source: VisualContext['source']): VisualContext {
    return {
      source,
      capturedAt: new Date(this.wallNow()).toISOString(),
      description: UNAVAILABLE_DESCRIPTION,
    };
  }
}
