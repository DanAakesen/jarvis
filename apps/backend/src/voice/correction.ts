import type { MailSnapshot } from '../google/mail-selection.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { PiVoiceCorrectionRefusal, PiVoiceCorrectionTicket, PiVoiceTurns } from './pi-voice.js';
import { voiceTurnOrigin, type VoiceToolHost } from './tool-execution.js';

/**
 * What the relay asks of a running lookup for one stored correction. It is checked here against the connection as it is now, never
 * against the turn it names: the origin is rebuilt from the same function that started the turn, and the Mail selection is compared
 * with the one the turn captured, so a root's origin is never copied over a conflicting current one to make them match.
 */
export interface VoiceCorrectionRequest {
  /** The stored message of Dan's correction. */
  readonly messageId: string;
  /** The stored message of the running lookup it names. */
  readonly rootMessageId: string;
  readonly sessionId: string;
  readonly text: string;
  /** The Windows origin this connection is bound to now (resolved like a tool dispatch), if any. */
  readonly windowsOrigin: WindowsTurnOrigin | undefined;
  readonly carPlay: boolean;
  /** The Mail selection this connection has now, if any. */
  readonly mail: MailSnapshot | undefined;
}

export type VoiceCorrectionAttempt =
  | { readonly ticket: PiVoiceCorrectionTicket }
  /** Nothing was offered to `PiVoiceTurns`: no lookup of this connection is known under that message, or the Mail selection is not the turn's. */
  | { readonly refused: Extract<PiVoiceCorrectionRefusal, 'no_running_turn' | 'origin_mismatch'> };

export interface VoiceCorrections {
  /** Records the Mail selection a lookup started with. The returned function forgets it when the lookup is over. */
  track(rootMessageId: string, mail: MailSnapshot | undefined): () => void;
  /** Offers the correction to the lookup it names. It returns at once: nothing here waits on the provider or the lookup. */
  correct(request: VoiceCorrectionRequest): VoiceCorrectionAttempt;
}

export function createVoiceCorrections(
  host: Pick<VoiceToolHost, 'app' | 'ownerId' | 'ownerSessionId' | 'voiceScope'> & { readonly piTurns: PiVoiceTurns },
): VoiceCorrections {
  // The lookups this connection is running and the Mail selection each began with. `PiVoiceTurns` decides whether one is still running;
  // this only holds what it does not compare.
  const roots = new Map<string, MailSnapshot | undefined>();
  return {
    track(rootMessageId, mail) {
      roots.set(rootMessageId, mail);
      return () => { roots.delete(rootMessageId); };
    },
    correct(request) {
      if (!roots.has(request.rootMessageId)) return { refused: 'no_running_turn' };
      const rootMail = roots.get(request.rootMessageId);
      // Same selection, still active: the snapshot is replaced whenever the owner selects or clears Mail, so an old one is never the current one.
      if (rootMail !== request.mail || (rootMail !== undefined && !rootMail.active())) return { refused: 'origin_mismatch' };
      return {
        ticket: host.piTurns.correct({
          messageId: request.messageId,
          rootMessageId: request.rootMessageId,
          sessionId: request.sessionId,
          text: request.text,
          ...voiceTurnOrigin(host, { windowsOrigin: request.windowsOrigin, carPlay: request.carPlay }),
        }),
      };
    },
  };
}
