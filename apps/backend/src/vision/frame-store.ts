import { randomBytes } from 'node:crypto';
import sharp from 'sharp';

export interface FrameIdentity {
  readonly ownerObjectId: string;
  readonly sessionId: string;
  readonly turnId?: string;
}

interface StoredFrame extends FrameIdentity {
  readonly image: Buffer;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
  messageId?: string;
  resolved?: boolean;
  readonly capturedAt?: number;
  readonly question?: string;
  readonly shareId?: string;
  /** Set when the call it was shared on was lost rather than stopped. */
  lostSource?: 'camera' | 'screen';
}

/** One generation of a Live share: a stop, switch, revoke, reconnect or the end of the call ends it, and a restart is a new one. */
export interface FrameShare {
  readonly shareId: string;
  readonly ownerObjectId: string;
  readonly sessionId: string;
  readonly grantId: string;
  readonly epoch: number;
  readonly source: 'camera' | 'screen';
  /** Aborted the moment this generation ends. */
  readonly signal: AbortSignal;
  /** Aborts the signal and zeroes every frame uploaded for this generation. */
  end(): void;
  /** The call was lost, not stopped by Dan: the generation ends, but what was already uploaded stays until it expires. */
  lose(): void;
}

export class FrameStore {
  private readonly frames = new Map<string, StoredFrame>();
  private readonly shares = new Map<string, FrameShare>();
  private closed = false;
  private pending = 0;

  constructor(
    private readonly ttlMs = 60_000,
    private readonly capacity = 128,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 60_000 ||
        !Number.isInteger(capacity) || capacity < 1 || capacity > 128) {
      throw new TypeError('Invalid private frame limits');
    }
  }

  openShare(input: Omit<FrameShare, 'shareId' | 'signal' | 'end' | 'lose'>): FrameShare {
    const controller = new AbortController();
    const shareId = randomBytes(18).toString('base64url');
    const close = () => {
      this.shares.delete(shareId);
      controller.abort();
    };
    const share: FrameShare = { ...input, shareId, signal: controller.signal, end: () => {
      close();
      for (const [id, frame] of this.frames) if (frame.shareId === shareId) this.remove(id);
    }, lose: () => {
      close();
      for (const frame of this.frames.values()) if (frame.shareId === shareId) frame.lostSource = input.source;
    } };
    if (this.closed) controller.abort();
    else this.shares.set(shareId, share);
    return share;
  }

  /** The running generation named by a client, only for the owner and conversation it was opened for. */
  share(shareId: string, identity: Pick<FrameIdentity, 'ownerObjectId' | 'sessionId'>): FrameShare | undefined {
    const share = this.shares.get(shareId);
    return share && share.ownerObjectId.toLowerCase() === identity.ownerObjectId.toLowerCase() &&
      share.sessionId === identity.sessionId ? share : undefined;
  }

  async put(input: FrameIdentity & { readonly image: Buffer; readonly capturedAt?: number; readonly question?: string;
    readonly share?: FrameShare }): Promise<string> {
    if (this.closed) throw new Error('Private frame store closed');
    if (input.share?.signal.aborted) throw new Error('Private frame share ended');
    if (this.pending >= 8) throw new Error('Private frame preprocessing busy');
    this.pending++;
    let image: Buffer;
    try {
      image = await sharp(input.image, { limitInputPixels: 40_000_000 })
        .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 70 }).toBuffer();
    } finally { this.pending--; }
    if (this.closed) {
      image.fill(0);
      throw new Error('Private frame store closed');
    }
    if (input.share?.signal.aborted) {
      image.fill(0);
      throw new Error('Private frame share ended');
    }
    if (image.length > 1_000_000) {
      image.fill(0);
      throw new Error('Private frame exceeded the size limit');
    }
    const expiresAt = Math.min(this.now(), input.capturedAt ?? this.now()) + this.ttlMs;
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
      image.fill(0);
      throw new Error('Private frame expired');
    }
    for (const [id, frame] of this.frames) {
      if (frame.expiresAt <= this.now() ||
          (frame.ownerObjectId.toLowerCase() === input.ownerObjectId.toLowerCase() &&
            frame.sessionId === input.sessionId && frame.turnId === input.turnId)) this.remove(id);
    }
    while (this.frames.size >= this.capacity) this.remove(this.frames.keys().next().value!);
    const frameId = randomBytes(24).toString('base64url');
    const timer = setTimeout(() => this.remove(frameId), expiresAt - this.now());
    timer.unref();
    this.frames.set(frameId, { ownerObjectId: input.ownerObjectId, sessionId: input.sessionId,
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
      ...(input.capturedAt === undefined ? {} : { capturedAt: input.capturedAt }),
      ...(input.question === undefined ? {} : { question: input.question }),
      ...(input.share === undefined ? {} : { shareId: input.share.shareId }),
      image, expiresAt, timer });
    return frameId;
  }

  bind(frameId: string, identity: FrameIdentity & { readonly messageId: string }): boolean {
    const frame = this.authorized(frameId, identity);
    if (!frame || (frame.messageId !== undefined && frame.messageId !== identity.messageId)) return false;
    frame.messageId = identity.messageId;
    return true;
  }

  consume(frameId: string, identity: FrameIdentity & { readonly messageId: string }): Buffer | undefined {
    const frame = this.authorized(frameId, identity);
    if (!frame || frame.messageId !== identity.messageId) return undefined;
    const image = Buffer.from(frame.image);
    this.remove(frameId);
    return image;
  }

  resolve(frameId: string, identity: FrameIdentity & { readonly messageId: string }): Buffer | undefined {
    const frame = this.authorized(frameId, identity);
    if (!frame || frame.messageId !== identity.messageId || frame.resolved) return undefined;
    frame.resolved = true;
    return Buffer.from(frame.image);
  }

  metadata(frameId: string, identity: FrameIdentity & { readonly messageId: string }):
    { readonly capturedAt?: number; readonly question?: string; readonly shareId?: string } | undefined {
    const frame = this.authorized(frameId, identity);
    if (!frame || frame.messageId !== identity.messageId) return undefined;
    return {
      ...(frame.capturedAt === undefined ? {} : { capturedAt: frame.capturedAt }),
      ...(frame.question === undefined ? {} : { question: frame.question }),
      ...(frame.shareId === undefined ? {} : { shareId: frame.shareId }),
    };
  }

  /** The ended generation of a frame kept from a lost call, only for its own owner, conversation, turn and source. */
  lostShare(frameId: string, identity: FrameIdentity, source: 'camera' | 'screen'): string | undefined {
    const frame = this.authorized(frameId, identity);
    return frame?.lostSource === source ? frame.shareId : undefined;
  }

  /** Dan's Stop or End: nothing kept from an earlier lost call of this conversation survives it. */
  forgetLost(identity: Pick<FrameIdentity, 'ownerObjectId' | 'sessionId'>, source?: 'camera' | 'screen'): void {
    for (const [id, frame] of this.frames) {
      if (frame.lostSource !== undefined && (source === undefined || frame.lostSource === source) &&
          frame.ownerObjectId.toLowerCase() === identity.ownerObjectId.toLowerCase() &&
          frame.sessionId === identity.sessionId) this.remove(id);
    }
  }

  discard(frameId: string, identity: FrameIdentity): boolean {
    if (!this.authorized(frameId, identity)) return false;
    this.remove(frameId);
    return true;
  }

  forgetSession(sessionId: string): void {
    for (const share of this.shares.values()) if (share.sessionId === sessionId) share.end();
    for (const [id, frame] of this.frames) if (frame.sessionId === sessionId) this.remove(id);
  }

  close(): void {
    this.closed = true;
    for (const share of this.shares.values()) share.end();
    for (const id of this.frames.keys()) this.remove(id);
  }

  private authorized(frameId: string, identity: FrameIdentity): StoredFrame | undefined {
    const frame = this.frames.get(frameId);
    if (!frame) return undefined;
    if (frame.expiresAt <= this.now()) {
      this.remove(frameId);
      return undefined;
    }
    return frame.ownerObjectId.toLowerCase() === identity.ownerObjectId.toLowerCase() &&
      frame.sessionId === identity.sessionId && frame.turnId === identity.turnId ? frame : undefined;
  }

  private remove(frameId: string): void {
    const frame = this.frames.get(frameId);
    if (!frame) return;
    clearTimeout(frame.timer);
    frame.image.fill(0);
    this.frames.delete(frameId);
  }
}
