import type { VoiceInputVisual } from '@jarvis/contracts';
import type { VisualContext } from '../core/visual-context.js';
import { mapVisionErrorReason, UNAVAILABLE_DESCRIPTION, type VoiceFrameCaptioner, type VoiceVisualReason } from './iphone-vision.js';
import type { LiveLifecycleEvent, LiveShareSource, LiveTransport } from './live-webrtc.js';

/*
 * The picture a typed Send was made with, on a Live call. Only Live sees the video track, so the client uploads the view it shows
 * at Send to `POST /screen/frames` and names that handle in `input_text.visual`. It is captioned once, bound to the saved message,
 * and handed to the Jarvis turn as text, the Chat and Voice path. The backend takes nothing from the media track, keeps no image,
 * and never uses a frame for another message, share or call. Anything else is said as unavailable, never guessed.
 */

const CAPTION_TIMEOUT_MS = 14_000;
// The share event and the upload arrive on different connections; a frame received just before the event is still this share's.
const SHARE_START_SLACK_MS = 1_000;
const MAX_QUESTION_CHARACTERS = 500;

export interface LiveTypedVisualTurn {
  readonly visual: VoiceInputVisual;
  readonly messageId: string;
  readonly text: string;
  readonly epoch: number;
  readonly grantId: string;
}

export interface LiveTypedVisuals {
  lifecycle(event: LiveLifecycleEvent): void;
  /** Captions the frame once for the saved message. Never rejects: an unusable frame or share is an explicit unavailable context. */
  resolve(turn: LiveTypedVisualTurn): Promise<VisualContext>;
}

export function createLiveTypedVisuals(options: {
  readonly captioner: VoiceFrameCaptioner;
  readonly ownerObjectId: string;
  readonly sessionId: string;
  readonly snapshot: () => Pick<ReturnType<LiveTransport['snapshot']>, 'epoch' | 'grantId' | 'phase' | 'sharing' | 'revoked'> | undefined;
  /** The grant's lifetime: End, revoke, a replacing connect or a lost socket. */
  readonly signal: AbortSignal;
  /** Keeps the description, or why there is none, with Dan's message. Never the image or its handle. */
  readonly record: (messageId: string, context: VisualContext) => Promise<unknown> | undefined;
  readonly log?: (outcome: VoiceVisualReason, captionMs?: number) => void;
  readonly onError?: (error: unknown) => void;
  readonly now?: () => number;
}): LiveTypedVisuals {
  const now = options.now ?? Date.now;
  // One record per running share; a stop, switch or revoke drops it, so a later share never inherits an earlier one.
  const shares = new Map<LiveShareSource, { readonly epoch: number; readonly notBefore: number }>();
  const ended = new Map<LiveShareSource, number>();

  return {
    lifecycle(event) {
      if (event.kind !== 'share') return;
      if (event.state === 'started') {
        const notBefore = Math.max(now() - SHARE_START_SLACK_MS, ended.get(event.source) ?? 0);
        shares.set(event.source, { epoch: event.epoch, notBefore });
      } else if (shares.delete(event.source)) {
        ended.set(event.source, now());
      }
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
        return !options.signal.aborted && share !== undefined && share.epoch === epoch && shares.get(visual.source) === share &&
          view !== undefined && !view.revoked && view.epoch === epoch && view.grantId === grantId &&
          (view.phase === 'live' || view.phase === 'degraded') && view.sharing.includes(visual.source);
      };
      const finish = async (context: VisualContext, reason: VoiceVisualReason, captionMs?: number) => {
        options.log?.(reason, captionMs);
        try {
          await options.record(messageId, { ...context, visualPath: 'caption', visualReason: reason });
        } catch (error) {
          options.onError?.(error);
        }
        return context;
      };
      const unavailable = (reason: VoiceVisualReason) => {
        options.captioner.discardFrame?.(identity);
        return finish({
          source: visual.source,
          capturedAt: new Date(now()).toISOString(),
          turnId: visual.turnId,
          description: UNAVAILABLE_DESCRIPTION,
        }, reason);
      };
      if (!running()) return unavailable('frame_unavailable');
      const question = Array.from(text).slice(0, MAX_QUESTION_CHARACTERS).join('').trim();
      const timeout = AbortSignal.timeout(CAPTION_TIMEOUT_MS);
      let caption: { readonly description: string; readonly capturedAt: string; readonly captionMs: number };
      try {
        caption = await options.captioner.captionFrame({
          ...identity,
          messageId,
          ...(question ? { question } : {}),
          capturedAt: new Date(visual.capturedAt),
          notBefore: share!.notBefore,
          signal: AbortSignal.any([options.signal, timeout]),
        });
      } catch (error) {
        return unavailable(timeout.aborted ? 'timeout' : mapVisionErrorReason(error));
      }
      // Stop, switch or revoke while the frame was being read withdraws it.
      if (!running()) return unavailable('frame_unavailable');
      return finish({
        source: visual.source,
        capturedAt: caption.capturedAt,
        turnId: visual.turnId,
        description: caption.description,
      }, 'image_accepted', caption.captionMs);
    },
  };
}
