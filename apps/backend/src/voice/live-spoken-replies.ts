/*
 * What GPT-Live SAID in one call, taken from the provider's own transcript of its audio (`session.output_transcript.delta`) and cut
 * into messages for History. It is the model's speech, never PI's result, and it says nothing about what Dan heard.
 *
 * Documented (Microsoft Learn, GPT-Live events): a fragment carries `start_ms`/`end_ms` on the session timeline, fragment boundaries
 * follow audio cadence rather than turns, both sides' fragments can interleave, and no transcript-done event exists. So the cut is
 * ours and unverified against a real call: a message ends after a quiet spell, at a gap on the timeline, when Dan speaks after it,
 * at a request Dan made over it, when a PI answer reaches the model, when the session drops or ends, and at a length cap. Each
 * message is handed over once, when it ends; there are no partial messages.
 *
 * Nothing links speech to a PI answer, so a message counts as that answer said aloud only when all of it repeats the answer word for
 * word, from three words on, or as the next words of a reading already under way. It may instead be the reply to something Dan has
 * said since: after one word from him (an "mm-hmm") only three words or more still count, and after two or more nothing does. A
 * paraphrase, or speech joined to something else, is handed over as ordinary speech: a second copy is visible, a dropped camera
 * description is not.
 */
import { readLiveFragment } from './live-spoken-words.js';
import type { LiveClock, LiveLifecycleEvent } from './live-webrtc.js';

export const LIVE_SPEECH_QUIET_MS = 3_000;
export const LIVE_SPEECH_GAP_MS = 2_000;
/** How soon after a PI answer reached the model, or after the last piece of it was said, a repeat of it must start. */
export const LIVE_SPEECH_VOICING_MS = 15_000;
export const LIVE_SPEECH_MAX_CHARACTERS = 8_000;
const ANSWERS_KEPT = 4;
const REPEAT_WORDS = 3;
const DAN_FRAGMENTS_KEPT = 32;

// Lower case words between single spaces, with a space at each end so a match starts and ends on a whole word.
const wordsOf = (text: string) => ` ${text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

export interface LiveSpeech {
  readonly text: string;
  /** Present when this repeats a PI answer: resolves true when that answer is itself in History. */
  readonly voices?: Promise<boolean>;
}

export interface LiveSpokenReplies {
  /** Every sideband event of the grant's session, in delivery order. */
  observe(event: Readonly<Record<string, unknown>>): void;
  /** PI's `answer` is about to reach the model: what it was saying is handed over first, then `store` puts the answer in History. */
  answered(answer: string, store: () => Promise<boolean>): void;
  lifecycle(event: LiveLifecycleEvent): void;
  /** The grant ended: the open speech is handed over and nothing more is taken. */
  end(): void;
}

export function createLiveSpokenReplies(options: { readonly clock: LiveClock; readonly emit: (speech: LiveSpeech) => void }): LiveSpokenReplies {
  let open: { text: string; readonly start: number; end: number; readonly since: number } | undefined;
  let cancelQuiet: (() => void) | undefined;
  // `read` is where the last repeated piece of the answer ended. Dan's words that start after `from` on the timeline are new to it.
  const answers: Array<{ readonly words: string; readonly stored: Promise<boolean>; until: number; read: number; from: number }> = [];
  // Dan's latest fragments, held only to tell whether he said something before a piece of speech began.
  const danWords: Array<{ readonly start: number; readonly text: string }> = [];
  let danStart = -1;
  let ended = false;
  const seen = new Set<string>();

  const repeatOf = (text: string, start: number, since: number): Promise<boolean> | undefined => {
    const words = wordsOf(text);
    const short = words.trim().split(' ').length < REPEAT_WORDS;
    for (let index = answers.length - 1; index >= 0; index -= 1) {
      const answer = answers[index]!;
      if (since > answer.until) continue;
      const said = danWords.filter(word => word.start > answer.from && word.start <= start).map(word => word.text).join(' ').trim();
      if (said && (short || /\s/u.test(said))) continue;
      const at = answer.words.startsWith(words, answer.read) ? answer.read : short ? -1 : answer.words.indexOf(words);
      if (at < 0) continue;
      answer.read = at + words.length - 1;
      answer.until = options.clock.now() + LIVE_SPEECH_VOICING_MS;
      answer.from = Math.max(answer.from, start);
      return answer.stored;
    }
    return undefined;
  };

  const close = (): void => {
    cancelQuiet?.();
    cancelQuiet = undefined;
    const segment = open;
    open = undefined;
    const text = segment?.text.trim();
    if (!segment || !text) return;
    const voices = repeatOf(text, segment.start, segment.since);
    options.emit({ text, ...(voices ? { voices } : {}) });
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
      if (!jarvis) {
        if (!fragment.text.trim()) return;
        danStart = Math.max(danStart, fragment.start);
        danWords.push({ start: fragment.start, text: fragment.text });
        if (danWords.length > DAN_FRAGMENTS_KEPT) danWords.shift();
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
        open = { text: '', start: fragment.start, end: fragment.end, since: options.clock.now() };
      }
      open.text += fragment.text;
      open.end = Math.max(open.end, fragment.end);
      cancelQuiet?.();
      cancelQuiet = options.clock.after(LIVE_SPEECH_QUIET_MS, close);
    },
    answered: (answer, store) => {
      close();
      answers.push({ words: wordsOf(answer), stored: store(), until: options.clock.now() + LIVE_SPEECH_VOICING_MS, read: 0, from: danStart });
      if (answers.length > ANSWERS_KEPT) answers.shift();
    },
    lifecycle: event => {
      if (event.kind === 'degraded') close();
      else if (event.kind === 'ended') {
        close();
        // The next provider session starts its own timeline.
        seen.clear();
        danStart = -1;
        danWords.length = 0;
        answers.length = 0;
      }
    },
    end: () => {
      close();
      ended = true;
    },
  };
}
