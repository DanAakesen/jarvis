import type { VoiceInputVisual } from '@jarvis/contracts';
import type { VisualContext } from '../core/visual-context.js';
import type { FrameShare } from '../vision/frame-store.js';
import { mapVisionErrorReason, UNAVAILABLE_DESCRIPTION, type VoiceFrameCaptioner, type VoiceVisualReason } from './iphone-vision.js';
import type { LiveLifecycleEvent, LiveShareSource, LiveTransport } from './live-webrtc.js';

/*
 * The picture a typed Send was made with, on a Live call. Only Live sees the video track, so the client uploads the view it shows
 * at Send to `POST /screen/frames` and names that handle in `input_text.visual`. It is captioned once, bound to the saved message,
 * and handed to the Jarvis turn as text, the Chat and Voice path. The backend takes nothing from the media track, keeps no image,
 * and never uses a frame for another message, share or call. Anything else is said as unavailable, never guessed.
 *
 * Each share generation has a server-made `shareId`, sent as `jarvis.live.share.bound` and named by the upload. Stop, switch,
 * revoke, reconnect and the end of the call abort it, so an upload, caption or description of an ended share is withdrawn up to the
 * handoff to the Jarvis turn.
 */

const CAPTION_TIMEOUT_MS = 14_000;
const MAX_QUESTION_CHARACTERS = 500;

export interface LiveTypedVisualTurn {
  readonly visual: VoiceInputVisual;
  readonly messageId: string;
  readonly text: string;
  readonly epoch: number;
  readonly grantId: string;
}

export interface LiveTypedShareBound {
  readonly type: 'jarvis.live.share.bound';
  readonly jarvisSessionId: string;
  readonly grantId: string;
  readonly epoch: number;
  readonly source: LiveShareSource;
  readonly shareId: string;
}

export interface LiveTypedVisuals {
  lifecycle(event: LiveLifecycleEvent): void;
  /** Captions the frame once for the saved message. Never rejects: an unusable frame or share is an explicit unavailable context. */
  resolve(turn: LiveTypedVisualTurn): Promise<VisualContext>;
  /** The last look, at the handoff: a description from `resolve` whose share ended since, or that is withheld, becomes unavailable. */
  confirm(context: VisualContext, withheld?: boolean): VisualContext;
}

export function createLiveTypedVisuals(options: {
  readonly captioner: VoiceFrameCaptioner;
  readonly ownerObjectId: string;
  readonly sessionId: string;
  readonly grantId: string;
  readonly snapshot: () => Pick<ReturnType<LiveTransport['snapshot']>, 'epoch' | 'grantId' | 'phase' | 'sharing' | 'revoked'> | undefined;
  /** The grant's lifetime: End, revoke, a replacing connect or a lost socket. */
  readonly signal: AbortSignal;
  /** Tells this call's client the generation its uploads for that source must name. */
  readonly announce: (frame: LiveTypedShareBound) => void;
  /** Keeps the description, or why there is none, with Dan's message. Never the image or its handle. */
  readonly record: (messageId: string, context: VisualContext) => Promise<unknown> | undefined;
  readonly log?: (outcome: VoiceVisualReason, captionMs?: number) => void;
  readonly onError?: (error: unknown) => void;
  readonly now?: () => number;
}): LiveTypedVisuals {
  const now = options.now ?? Date.now;
  const shares = new Map<LiveShareSource, FrameShare>();
  const confirmations = new WeakMap<VisualContext, (withheld?: boolean) => VisualContext>();
  const end = (source: LiveShareSource) => {
    shares.get(source)?.end();
    shares.delete(source);
  };
  options.signal.addEventListener('abort', () => { for (const source of [...shares.keys()]) end(source); }, { once: true });

  return {
    lifecycle(event) {
      // An epoch ends without a share event for what it was sharing.
      if (event.kind === 'ended') {
        for (const [source, share] of [...shares]) if (share.epoch === event.epoch) end(source);
        return;
      }
      if (event.kind !== 'share') return;
      end(event.source);
      if (event.state !== 'started' || options.signal.aborted) return;
      const { ownerObjectId, sessionId, grantId } = options;
      const share = options.captioner.openShare?.(
        { ownerObjectId, sessionId, grantId, epoch: event.epoch, source: event.source });
      if (!share) return;
      shares.set(event.source, share);
      options.announce({ type: 'jarvis.live.share.bound', jarvisSessionId: sessionId, grantId,
        epoch: event.epoch, source: event.source, shareId: share.shareId });
    },

    confirm(context, withheld) {
      return confirmations.get(context)?.(withheld) ?? context;
    },

    async resolve({ visual, messageId, text, epoch, grantId }) {
      const share = shares.get(visual.source);
      const identity = {
        ownerObjectId: options.ownerObjectId,
        sessionId: options.sessionId,
        frameId: visual.frameId,
        turnId: visual.turnId,
      };
      const running = () => {
        const view = options.snapshot();
        return !options.signal.aborted && share !== undefined && !share.signal.aborted &&
          share.grantId === grantId && share.epoch === epoch &&
          view !== undefined && !view.revoked && view.epoch === epoch && view.grantId === grantId &&
          (view.phase === 'live' || view.phase === 'degraded') && view.sharing.includes(visual.source);
      };
      const record = async (context: VisualContext, reason: VoiceVisualReason) => {
        try {
          await options.record(messageId, { ...context, visualPath: 'caption', visualReason: reason });
        } catch (error) {
          options.onError?.(error);
        }
      };
      const unavailableContext = (): VisualContext => ({
        source: visual.source,
        capturedAt: new Date(now()).toISOString(),
        turnId: visual.turnId,
        description: UNAVAILABLE_DESCRIPTION,
      });
      const unavailable = async (reason: VoiceVisualReason) => {
        options.captioner.discardFrame?.(identity);
        const context = unavailableContext();
        options.log?.(reason);
        await record(context, reason);
        return context;
      };
      if (!share || !running()) return unavailable('frame_unavailable');
      const question = Array.from(text).slice(0, MAX_QUESTION_CHARACTERS).join('').trim();
      const timeout = AbortSignal.timeout(CAPTION_TIMEOUT_MS);
      let caption: { readonly description: string; readonly capturedAt: string; readonly captionMs: number };
      try {
        caption = await options.captioner.captionFrame({
          ...identity,
          messageId,
          ...(question ? { question } : {}),
          capturedAt: new Date(visual.capturedAt),
          shareId: share.shareId,
          signal: AbortSignal.any([options.signal, share.signal, timeout]),
        });
      } catch (error) {
        return unavailable(share.signal.aborted ? 'frame_unavailable' : timeout.aborted ? 'timeout' : mapVisionErrorReason(error));
      }
      // Stop, switch or revoke while the frame was being read, or while it was being recorded, withdraws it.
      if (!running()) return unavailable('frame_unavailable');
      const accepted: VisualContext = {
        source: visual.source,
        capturedAt: caption.capturedAt,
        turnId: visual.turnId,
        description: caption.description,
      };
      options.log?.('image_accepted', caption.captionMs);
      await record(accepted, 'image_accepted');
      if (!running()) return unavailable('frame_unavailable');
      confirmations.set(accepted, withheld => {
        if (!withheld && running()) return accepted;
        const context = unavailableContext();
        options.log?.('frame_unavailable');
        void record(context, 'frame_unavailable');
        return context;
      });
      return accepted;
    },
  };
}
