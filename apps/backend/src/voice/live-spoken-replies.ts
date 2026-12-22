/*
 * What GPT-Live SAID in one call, taken from the provider's own transcript of its audio (`session.output_transcript.delta`) and cut
 * into messages for History. It is the model's speech, never PI's result, and it says nothing about what Dan heard.
 *
 * Documented (Microsoft Learn, GPT-Live events): a fragment carries `start_ms`/`end_ms` on the session timeline, fragment boundaries
 * follow audio cadence rather than turns, both sides' fragments can interleave, and no transcript-done event exists. So the cut is
 * ours and unverified against a real call: a message ends after a quiet spell, at a gap on the timeline, when Dan speaks after it,
 * at a request Dan made over it, when a PI answer reaches the model, when the session drops or ends, and at a length cap. Each
 * message is handed over once, when it ends; there are no partial messages.
 */
import { readLiveFragment } from './live-spoken-words.js';
import type { LiveClock, LiveLifecycleEvent } from './live-webrtc.js';

export const LIVE_SPEECH_QUIET_MS = 3_000;
export const LIVE_SPEECH_GAP_MS = 2_000;
/** How soon after a PI answer reached the model its next speech must start to be taken as that answer said aloud. */
export const LIVE_SPEECH_VOICING_MS = 15_000;
export const LIVE_SPEECH_MAX_CHARACTERS = 8_000;

export interface LiveSpeech {
  readonly text: string;
  /** Present when this is the model saying a PI answer: resolves true when that answer is itself in History. */
  readonly voices?: Promise<boolean>;
}

export interface LiveSpokenReplies {
  /** Every sideband event of the grant's session, in delivery order. */
  observe(event: Readonly<Record<string, unknown>>): void;
  /** A PI answer is about to reach the model: what it was saying is handed over first, then `store` puts the answer in History. */
  answered(store: () => Promise<boolean>): void;
  lifecycle(event: LiveLifecycleEvent): void;
  /** The grant ended: the open speech is handed over and nothing more is taken. */
  end(): void;
}

export function createLiveSpokenReplies(options: { readonly clock: LiveClock; readonly emit: (speech: LiveSpeech) => void }): LiveSpokenReplies {
  let open: { text: string; readonly start: number; end: number; readonly voices?: Promise<boolean> } | undefined;
  let cancelQuiet: (() => void) | undefined;
  let voicing: { readonly stored: Promise<boolean>; readonly until: number; readonly after: number } | undefined;
  // The newest point seen on this session's timeline, and where Dan's latest words began.
  let latest = 0;
  let danStart = -1;
  let ended = false;
  const seen = new Set<string>();

  const close = (): void => {
    cancelQuiet?.();
    cancelQuiet = undefined;
    const segment = open;
    open = undefined;
    const text = segment?.text.trim();
    if (segment && text) options.emit({ text, ...(segment.voices ? { voices: segment.voices } : {}) });
  };

  return {
    observe: event => {
      if (ended) return;
      if (event.type === 'session.delegation.created') {
        // Speech Dan has since talked over goes before his request; speech that began after his words stays open.
        if (open && open.start < danStart) close();
        return;
      }
      const jarvis = event.type === 'session.output_transcript.delta';
      if (!jarvis && event.type !== 'session.input_transcript.delta') return;
      const fragment = readLiveFragment(event);
      if (!fragment || fragment.text.length > LIVE_SPEECH_MAX_CHARACTERS) return;
      latest = Math.max(latest, fragment.end);
      if (!jarvis) {
        if (!fragment.text.trim()) return;
        danStart = Math.max(danStart, fragment.start);
        // He asked or said something new: what Jarvis says next is not taken to be the earlier answer.
        if (voicing && fragment.start >= voicing.after) voicing = undefined;
        // Words that overlap Jarvis's (an "mm-hmm", a barge-in) do not cut its sentence.
        if (open && fragment.start >= open.end) close();
        return;
      }
      const key = `${fragment.start}:${fragment.end}:${fragment.text}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (open && (fragment.start - open.end >= LIVE_SPEECH_GAP_MS || open.text.length + fragment.text.length > LIVE_SPEECH_MAX_CHARACTERS)) close();
      if (!open) {
        if (!fragment.text.trim()) return;
        const voices = voicing && options.clock.now() <= voicing.until ? voicing.stored : undefined;
        voicing = undefined;
        open = { text: '', start: fragment.start, end: fragment.end, ...(voices ? { voices } : {}) };
      }
      open.text += fragment.text;
      open.end = Math.max(open.end, fragment.end);
      cancelQuiet?.();
      cancelQuiet = options.clock.after(LIVE_SPEECH_QUIET_MS, close);
    },
    answered: store => {
      close();
      const stored = store();
      voicing = { stored, until: options.clock.now() + LIVE_SPEECH_VOICING_MS, after: latest };
    },
    lifecycle: event => {
      if (event.kind === 'degraded') close();
      else if (event.kind === 'ended') {
        close();
        // The next provider session starts its own timeline.
        seen.clear();
        latest = 0;
        danStart = -1;
        voicing = undefined;
      }
    },
    end: () => {
      close();
      ended = true;
    },
  };
}
