import type { MailSnapshot } from '../google/mail-selection.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { PiVoiceCorrectionRefusal, PiVoiceCorrectionTicket, PiVoiceTurns } from './pi-voice.js';
import { voiceTurnOrigin, type VoiceToolHost } from './tool-execution.js';

/**
 * One running lookup of this connection, as the relay holds it from the moment its owner message is stored until it settles:
 * the root message it was started for, the call and response that made it (what the device is told in `work.active`), and the
 * conversation and Mail selection it began with. Nothing here goes on the wire.
 */
export interface VoiceLookupSlot {
  readonly rootMessageId: string;
  readonly callId: string;
  readonly responseId: string;
  readonly sessionId: string;
  readonly mail: MailSnapshot | undefined;
}

export type VoiceCorrectionBinding =
  | { readonly slot: VoiceLookupSlot }
  /** No advertised lookup of this connection started from that message, or more than one did. */
  | { readonly refused: Extract<PiVoiceCorrectionRefusal, 'no_running_turn' | 'ambiguous_root'> };

/**
 * What the relay asks of a running lookup for one stored correction. It is checked here against the connection as it is now and
 * against the connection as the press was accepted, never against the turn it names: the origin is rebuilt from the same function
 * that started the turn, and `PiVoiceTurns` compares it with the turn's own, so a newer origin is never adopted to make them match.
 */
export interface VoiceCorrectionRequest {
  /** The stored message of Dan's correction. */
  readonly messageId: string;
  /** The lookup bound when the press was accepted. */
  readonly slot: VoiceLookupSlot;
  /** Whether a lookup is still in the set last announced to the device. */
  readonly advertised: (callId: string, responseId: string) => boolean;
  /** The conversation the press was accepted in and the one the connection is in now. */
  readonly sessionId: string;
  readonly currentSessionId: string | undefined;
  readonly text: string;
  /** The Windows origin this connection resolved when the press was accepted and the one it resolves now. */
  readonly windowsOriginAtPress: WindowsTurnOrigin | undefined;
  readonly windowsOrigin: WindowsTurnOrigin | undefined;
  readonly carPlay: boolean;
  /** The Mail selection this connection had when the press was accepted. */
  readonly mail: MailSnapshot | undefined;
}

export type VoiceCorrectionAttempt =
  | { readonly ticket: PiVoiceCorrectionTicket }
  /** Nothing was offered to `PiVoiceTurns`: what the press was bound to is not what the connection is now. */
  | { readonly refused: Extract<PiVoiceCorrectionRefusal, 'no_running_turn' | 'ambiguous_root' | 'session_mismatch' | 'origin_mismatch' | 'conflict'> };

export interface VoiceCorrections {
  /** Records one running lookup. The returned function forgets it when the lookup is over. */
  track(slot: VoiceLookupSlot): () => void;
  /** Names the one advertised lookup a root message started, before anything is stored. */
  bind(rootMessageId: string, advertised: VoiceCorrectionRequest['advertised']): VoiceCorrectionBinding;
  /** Offers the correction to that lookup, once. It returns at once: nothing here waits on the provider or the lookup. */
  correct(request: VoiceCorrectionRequest): VoiceCorrectionAttempt;
}

const sameOrigin = (a: WindowsTurnOrigin | undefined, b: WindowsTurnOrigin | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.ownerId === b.ownerId && a.clientId === b.clientId &&
    a.surface === b.surface && a.tabId === b.tabId && a.grant === b.grant);

export function createVoiceCorrections(
  host: Pick<VoiceToolHost, 'app' | 'ownerId' | 'ownerSessionId' | 'voiceScope'> & { readonly piTurns: PiVoiceTurns },
): VoiceCorrections {
  const slots = new Set<VoiceLookupSlot>();
  // Each stored correction is offered once, whatever the caller does with its first answer.
  const offered = new Set<string>();
  const advertisedFor = (rootMessageId: string, advertised: VoiceCorrectionRequest['advertised']): VoiceLookupSlot[] =>
    [...slots].filter(slot => slot.rootMessageId === rootMessageId && advertised(slot.callId, slot.responseId));
  return {
    track(slot) {
      const entry = { ...slot };
      slots.add(entry);
      return () => { slots.delete(entry); };
    },
    bind(rootMessageId, advertised) {
      const found = advertisedFor(rootMessageId, advertised);
      if (found.length === 0) return { refused: 'no_running_turn' };
      if (found.length > 1) return { refused: 'ambiguous_root' };
      return { slot: found[0]! };
    },
    correct(request) {
      if (offered.has(request.messageId)) return { refused: 'conflict' };
      offered.add(request.messageId);
      const { slot } = request;
      // The lookup the press was bound to must still be the one advertised and running for that root, and the only one.
      const now = advertisedFor(slot.rootMessageId, request.advertised);
      if (!slots.has(slot) || !now.includes(slot)) return { refused: 'no_running_turn' };
      if (now.length > 1) return { refused: 'ambiguous_root' };
      if (request.sessionId !== slot.sessionId || request.currentSessionId !== request.sessionId) return { refused: 'session_mismatch' };
      // Same grant and tab as at acceptance, and the same selection, still active: the snapshot is replaced whenever the owner selects or clears
      // Mail, so an old one is never the current one.
      if (!sameOrigin(request.windowsOriginAtPress, request.windowsOrigin)) return { refused: 'origin_mismatch' };
      if (slot.mail !== request.mail || (slot.mail !== undefined && !slot.mail.active())) return { refused: 'origin_mismatch' };
      return {
        ticket: host.piTurns.correct({
          messageId: request.messageId,
          rootMessageId: slot.rootMessageId,
          sessionId: request.sessionId,
          text: request.text,
          ...voiceTurnOrigin(host, { windowsOrigin: request.windowsOrigin, carPlay: request.carPlay }),
        }),
      };
    },
  };
}
