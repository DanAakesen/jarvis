/*
 * What was SAID in one GPT-Live call, by Dan and by the model, taken from the provider's own transcripts of the audio
 * (`session.input_transcript.delta`, `session.output_transcript.delta`) and cut into messages for History. It is transcript only:
 * nothing is completed or guessed, the model's speech is never PI's result, and it says nothing about what Dan heard.
 *
 * Documented (Microsoft Learn, GPT-Live events): a fragment carries `start_ms`/`end_ms` on the session timeline, fragment boundaries
 * follow audio cadence rather than turns, both sides' fragments can interleave, and no transcript-done event exists. So the cut is
 * ours and unverified against a real call. A Jarvis message ends after a quiet spell, at a gap on the timeline, when Dan speaks after
 * it or in a pause of it, at a request Dan made over it, when a PI answer reaches the model, before a typed message, when the session
 * drops or ends, and at a length cap. A message of Dan's ends where a stretch of Jarvis's speech that none of Dan's words are over
 * starts, after a long quiet spell, at every handoff to the backend, before a typed message, when the session ends and at a length
 * cap. Each message is handed over once, when it ends; there are no partial messages.
 * Both cuts are judged by place on the timeline, so it does not matter which side is transcribed first. A message already stored is
 * never taken back: Jarvis speech written before Dan's words over or around it arrive stays where it is.
 * Messages are handed over in the order they started, so speech that began over Dan's follows his. Words of his that arrive after the
 * call ended, before Foundry's `session.closed`, are still taken: a sentence he was saying at the end waits for them.
 *
 * A request Dan delegated is the words G1 attributes to it (`live-spoken-words.ts`). `claim` ends his message at the end of those
 * words and gives back the message that holds them, even when it was saved before the tool call came and holds more than them, so
 * the request is in History once. It goes by place on the timeline, never by text: the same words said twice stay two messages. A
 * message is one request's only. A word he adds after a handoff is its own message, whether or not the request was saved yet, unless
 * his unended sentence carries on into it: then neither that handoff nor speech of Jarvis's cuts it. An earlier handoff that asked
 * something always does. Where the request's words begin cuts his open message only between two sentences (the transcriber ended
 * one and began the next): G1 may start them where Jarvis's speech ended, and speech over him must not split his sentence in History.
 *
 * Live transcript fragments have no response id. Booking handoffs can separate speech segments but cannot identify which
 * request owns the words. A message counts as a PI answer said aloud only when all of it repeats the answer word for
 * word, from three words on, or as the next words of a reading already under way. It may instead be the reply to something Dan has
 * said since: after one word from him (an "mm-hmm") only three words or more still count, and after two or more nothing does. A
 * paraphrase, or speech joined to something else, is handed over as ordinary speech: a second copy is visible, a dropped camera
 * description is not. The one exception is the answer of a spoken action the PC verified: while its request is the latest handoff
 * and the voicing window is open, a sentence in one of a few fixed forms (`CONFIRMATIONS`) that names only the apps the PC proved
 * and exactly the text it typed is that answer said aloud, and only the other sentences are handed over. Words of Dan's that start
 * from that handoff on end it, and one that began before an already skipped confirmation but is transcribed after it brings that
 * confirmation back, behind his message. A repeat that changes the typed text's punctuation is not taken as the answer either.
 */
import {
  BEGINS_SENTENCE, ENDS_SENTENCE, createLiveViewReports, liveNegationOpen, liveSentenceStart, readLiveFragment, type LiveFragment,
} from './live-spoken-words.js';
import { PROPOSED_RETAIN_ON, type LiveClock, type LiveLifecycleEvent } from './live-webrtc.js';
import { liveSpeechSource, type LiveBookingState } from './live-booking-speech.js';
import type { VerifiedPcAction } from './tool-contract.js';
import { isSameApp } from '../core/app-launch.js';

export const LIVE_SPEECH_QUIET_MS = 3_000;
export const LIVE_SPEECH_GAP_MS = 2_000;
/** How soon after a PI answer reached the model, or after the last piece of it was said, a repeat of it must start. */
export const LIVE_SPEECH_VOICING_MS = 15_000;
export const LIVE_SPEECH_MAX_CHARACTERS = 8_000;
/** Dan's message stays open this long unless something else ends it, so a request he is still making is not split. */
export const LIVE_HEARD_QUIET_MS = 15_000;
const ANSWERS_KEPT = 4;
const REPEAT_WORDS = 3;
const DAN_FRAGMENTS_KEPT = 32;
const JARVIS_FRAGMENTS_KEPT = 256;
const HEARD_KEPT = 8;

// Lower case words between single spaces, with a space at each end so a match starts and ends on a whole word.
const wordsOf = (text: string) => ` ${text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

// The only sentences taken as a verified action's answer said again. ⟨t⟩ is exactly what the PC typed, quoted or not; an app is
// ⟨o⟩ proven open, ⟨w⟩ the one typed into, or ⟨ow⟩ both. Every other sentence is kept.
const PAST = '(i have |i\'ve |i )?';
const ANY_APP = '⟨(o|w|ow)⟩';
const TYPED_INTO = '⟨(w|ow)⟩';
const CONFIRMATIONS: readonly RegExp[] = [
  '(all |ok,? |okay,? )?done',
  `${ANY_APP} is (now )?open( now)?`,
  `${PAST}(opened|launched) ⟨(o|ow)⟩`,
  `${PAST}(opened|launched) ⟨ow⟩ and (typed|written|wrote) ⟨t⟩( (in|into) it)?`,
  `${PAST}(typed|written|wrote) ⟨t⟩ (in|into) ${TYPED_INTO}`,
  `${TYPED_INTO} is (now )?open( now)? with ⟨t⟩( written| typed)?( in it)?`,
  `⟨t⟩ (is|was|has been) (now )?(written|typed) (in|into) ${TYPED_INTO}`,
].map(form => new RegExp(`^${form}$`, 'u'));
const SENTENCE_BREAK = /(?<=[.!?…]["'”’)\]]?)\s+/u;

const pattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

// Puts the marks in place of the typed text, exactly as typed, and of the apps the action proved.
const confirms = (sentence: string, { apps, typed }: VerifiedPcAction): boolean => {
  if (/[⟨⟩]/u.test(sentence)) return false;
  let frame = sentence;
  if (typed) {
    const text = pattern(typed.text);
    frame = frame.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:“${text}”|"${text}"|‘${text}’|'${text}'|${text})(?![\\p{L}\\p{N}])`, 'gu'), '⟨t⟩');
  }
  const names = [...apps, ...typed ? [typed.app] : []].sort((left, right) => right.length - left.length);
  for (const name of names) {
    const mark = !typed || !isSameApp(name, typed.app) ? '⟨o⟩' : apps.some(app => isSameApp(app, typed.app)) ? '⟨ow⟩' : '⟨w⟩';
    frame = frame.replace(new RegExp(`(?<![\\p{L}\\p{N}])${pattern(name)}(?![\\p{L}\\p{N}+#])`, 'giu'), mark);
  }
  // A "!" straight after unquoted typed text could be part of it.
  frame = frame.replace(/’/gu, '\'').replace(/\.$|(?<!⟨t⟩)!$/u, '').toLowerCase();
  return CONFIRMATIONS.some(form => form.test(frame));
};

/** A verified action's answer that the model may say again, until Dan says something or the call moves on. */
interface Confirmable {
  readonly action: VerifiedPcAction;
  readonly stored: Promise<boolean>;
  until: number;
  /** Where its request was handed off: words of Dan's from here on are not part of that request, however late they arrive. */
  readonly from: number;
}

type SpeechPart = LiveFragment & { readonly booking?: LiveBookingState };

export interface LiveSpeech {
  readonly text: string;
  readonly source: string;
  /** Present when this repeats a PI answer: resolves true when that answer is itself in History. */
  readonly voices?: Promise<boolean>;
  /** Provider transcript gap for a complete first readback of a delegated spoken answer. */
  readonly transcriptGapMs?: number;
  /** The connection was lost while this was being said, so Dan may not have heard the end of it. */
  readonly interrupted?: true;
}

type BookingHandoff = { delegationId: string } | { eventId: string };

export interface LiveSpokenReplies {
  bookingReadback(handoff: BookingHandoff): void;
  /** Every sideband event of the grant's session, in delivery order. */
  observe(event: Readonly<Record<string, unknown>>): void;
  /**
   * PI's `answer` is about to reach the model: what was said is handed over first, then `store` puts the answer in History. With
   * `toModel` false this session's model is never given it, so nothing it says is taken as that answer said aloud.
   * `action` is what the PC proved for the spoken request of `delegationId`, when it confirmed every step.
   */
  answered(answer: string, store: () => Promise<boolean>, toModel?: boolean, action?: VerifiedPcAction, delegationId?: string, inputEnd?: number): void;
  /** Everything said so far is handed over, so that something else (a typed message) can follow it. */
  flush(): void;
  /** The connection is being lost: what Jarvis is still saying is marked as cut off. Resolves once that message is handed over. */
  cut(): Promise<void>;
  /**
   * A delegated request is Dan's words that start in [from, at): his message ends at `at`, still holding what he said before them
   * since the handoff before. Nothing inside them parts them.
   * Returns the latest unclaimed message of his holding any of them, with `stored` resolving undefined when it could not be stored,
   * or nothing when there is none.
   */
  claim(from: number, at: number): { readonly text: string; readonly stored: Promise<string | undefined> } | undefined;
  /** The id of the message of Dan's holding the words that start at `start`, once it is handed over. */
  storedAt(start: number): Promise<string | undefined> | undefined;
  lifecycle(event: LiveLifecycleEvent): void;
  /** The grant ended: what was said is handed over, and only Dan's own late words are taken after it. */
  end(): void;
}

export function createLiveSpokenReplies(options: {
  readonly clock: LiveClock;
  readonly emit: (speech: LiveSpeech) => void;
  readonly bookingState?: () => LiveBookingState | undefined;
  /** Stores a message of Dan's and resolves with its id. */
  readonly heard: (text: string) => Promise<string | undefined>;
}): LiveSpokenReplies {
  // `cut` is set when a lost connection ended the message, and is told once it is handed over.
  let open: { start: number; end: number; readonly since: number; readonly parts: SpeechPart[]; cut?: () => void } | undefined;
  // Where on the timeline Jarvis has spoken, whichever of its messages that speech is in.
  const jarvisSaid: LiveFragment[] = [];
  let cancelQuiet: (() => void) | undefined;
  // `read` is where the last repeated piece of the answer ended. Dan's words that start after `from` on the timeline are new to it.
  const answers: Array<{
    readonly words: string; readonly stored: Promise<boolean>; until: number; read: number; from: number;
    readonly inputEnd: number | undefined; readonly delegationId: string | undefined;
  }> = [];
  // The latest verified action's answer, until Dan says something, a handoff or typed message follows or another answer arrives.
  let verified: Confirmable | undefined;
  // Confirmations taken as said again. No row was written, so one is still stored if words that Dan began before it arrive later.
  const unsaid: Array<{ readonly from: number; readonly start: number; readonly text: string; readonly source: string }> = [];
  // Dan's latest fragments, held only to tell whether he said something before a piece of speech began.
  const danWords: LiveFragment[] = [];
  let danStart = -1;
  // The message Dan is saying now, and when its latest fragment arrived.
  let dan: LiveFragment[] = [];
  // Jarvis spoke inside his unended sentence: what he says next decides whether the message goes on.
  let interrupted = false;
  let heardAt = 0;
  let cancelHeard: (() => void) | undefined;
  const heard: Array<{ readonly text: string; readonly said: readonly LiveFragment[]; claimed?: boolean; stored?: Promise<string | undefined> }> = [];
  // Where on the timeline Dan's latest handoffs to the backend were made and by which delegation, in order.
  const handoffs: Array<{ readonly at: number; readonly by: string }> = [];
  let booking: { from: number; eventId?: string } | undefined;
  const reports = createLiveViewReports();
  // Messages that have ended, waiting until nothing that started before them is still being said.
  const held: Array<{ readonly start: number; readonly write: () => void }> = [];
  let ended = false;
  const seen = new Set<string>();

  const release = (through = -1): void => {
    held.sort((left, right) => left.start - right.start);
    const speaking = Math.min(open?.start ?? Infinity, dan[0]?.start ?? Infinity);
    while (held.length && held[0]!.start <= Math.max(through, speaking)) held.shift()!.write();
  };

  const cutDan = (before: number): void => {
    const said = dan.filter(fragment => fragment.start < before);
    if (!said.length) return;
    dan = dan.filter(fragment => fragment.start >= before);
    if (!dan.length) {
      cancelHeard?.();
      interrupted = false;
    }
    const text = said.map(fragment => fragment.text).join('').trim();
    if (!text) return;
    const message: (typeof heard)[number] = { text, said };
    heard.push(message);
    if (heard.length > HEARD_KEPT) heard.shift();
    held.push({ start: said[0]!.start, write: () => { message.stored = options.heard(text); } });
  };

  const danBegan = (from: number, to: number): boolean =>
    [dan, danWords].some(words => words.some(word => word.start >= from && word.start < to));

  // Where each stretch of Jarvis's speech that none of Dan's words are over starts. A stretch ends at a speech gap, or at a pause
  // Dan began to speak in.
  const spokeAlone = (): number[] => {
    const stretches: Array<{ readonly start: number; end: number }> = [];
    for (const part of jarvisSaid) {
      const last = stretches.at(-1);
      if (last && part.start - last.end < LIVE_SPEECH_GAP_MS && !danBegan(last.end, part.start)) last.end = Math.max(last.end, part.end);
      else stretches.push({ start: part.start, end: part.end });
    }
    return stretches.filter(({ start, end }) => dan.every(word => word.end <= start || word.start >= end)).map(stretch => stretch.start);
  };

  // His sentence carries across `at`, so nothing there parts it. A handoff that asked something and was followed by another
  // always parts his words; a report of the shared view asks nothing, so an unfinished sentence waits there for its next words.
  // An open negation waits for its verb whatever was said around it.
  const carriesPast = (at: number): boolean => {
    const index = handoffs.findIndex(handoff => handoff.at === at);
    const report = index >= 0 && reports.only(handoffs[index]!.by);
    if (index >= 0 && index < handoffs.length - 1 && !report) return false;
    const before = dan.filter(fragment => fragment.start < at);
    const [next] = dan.filter(fragment => fragment.text.trim() && fragment.start >= at).sort((left, right) => left.start - right.start);
    if (next) return !!liveSentenceStart(before, next) || liveNegationOpen(before);
    return report && !!liveSentenceStart(before);
  };

  const cutUnlessCarried = (at: number): void => {
    if (!carriesPast(at)) cutDan(at);
  };

  // Each handoff ends the words before it, also words transcribed only after it or after a later one, and so does speech of Jarvis's
  // alone. Cutting at the latest one too keeps a request's words apart from the next when they are saved before that next handoff
  // is known.
  const cutEarlier = (parts: (at: number) => boolean): void => {
    for (const at of [...handoffs.map(handoff => handoff.at), ...spokeAlone()].sort((left, right) => left - right)) {
      if (parts(at)) cutUnlessCarried(at);
    }
  };

  const closeDan = (before = Infinity): void => {
    cutEarlier(at => at < before);
    cutUnlessCarried(before);
  };

  const hear = (fragment: LiveFragment): void => {
    const last = dan.at(-1);
    const length = dan.reduce((total, said) => total + said.text.length, 0);
    if (last && (fragment.start - last.end >= LIVE_HEARD_QUIET_MS || length + fragment.text.length > LIVE_SPEECH_MAX_CHARACTERS)) closeDan();
    if (interrupted && fragment.text.trim()) {
      if (!liveSentenceStart(dan, fragment) && !liveNegationOpen(dan)) closeDan();
      interrupted = false;
    }
    if (!dan.length && !fragment.text.trim()) return;
    dan.push(fragment);
    heardAt = options.clock.now();
    cancelHeard?.();
    cancelHeard = options.clock.after(ended ? LIVE_SPEECH_QUIET_MS : LIVE_HEARD_QUIET_MS, () => { closeDan(); release(); });
    release();
  };

  const repeatOf = (text: string, start: number, since: number) => {
    const words = wordsOf(text);
    const short = words.trim().split(' ').length < REPEAT_WORDS;
    for (let index = answers.length - 1; index >= 0; index -= 1) {
      const answer = answers[index]!;
      if (since > answer.until) continue;
      const said = danWords.filter(word => word.start > answer.from && word.start <= start).map(word => word.text).join(' ').trim();
      if (said && (short || /\s/u.test(said))) continue;
      const at = answer.words.startsWith(words, answer.read) ? answer.read : short ? -1 : answer.words.indexOf(words);
      if (at < 0) continue;
      // History also accepts partial repeats. Time only an unambiguous whole answer, without
      // an intervening handoff or more owner words. Neither timestamp is on the server clock.
      const gap = answer.inputEnd !== undefined && start >= answer.inputEnd && answer.read === 0 &&
        index === answers.length - 1 && handoffs.at(-1)?.by === answer.delegationId &&
        !said && !short && words === answer.words && !answers.some(other => other !== answer && since <= other.until && other.words === words)
        ? Math.round(start - answer.inputEnd) : undefined;
      answer.read = at + words.length - 1;
      answer.until = options.clock.now() + LIVE_SPEECH_VOICING_MS;
      answer.from = Math.max(answer.from, start);
      return { stored: answer.stored, gap };
    }
    return undefined;
  };

  // Hands over one of Jarvis's messages, with what Dan said before speech of Jarvis's alone, which is cut off first.
  const finish = (parts: readonly SpeechPart[], since: number, cut?: () => void): void => {
    const text = parts.map(part => part.text).join('').trim();
    if (!text) { cut?.(); return; }
    const start = parts[0]!.start;
    const alone = spokeAlone().filter(at => at <= parts.at(-1)!.start).at(-1);
    if (alone !== undefined) {
      // He may still be in the middle of his sentence: what he says next decides.
      const waiting = liveNegationOpen(dan) || (liveSentenceStart(dan) && options.clock.now() - heardAt < LIVE_SPEECH_QUIET_MS);
      if (waiting && dan.every(fragment => fragment.start < alone)) {
        cutEarlier(at => at < alone);
        interrupted = dan.length > 0;
      } else closeDan(alone);
    }
    // A repeat that changes the punctuation of the typed text claims another result.
    const typed = verified?.action.typed;
    const altered = typed !== undefined && wordsOf(text).includes(wordsOf(typed.text)) &&
      !text.toLowerCase().includes(typed.text.toLowerCase());
    const voices = altered ? undefined : repeatOf(text, start, since);
    if (booking && start >= booking.from) booking = undefined;
    const source = liveSpeechSource(parts);
    let said = text;
    let restated: Promise<boolean> | undefined;
    // A verified action's confirmation in other words is that answer said aloud; every other sentence is kept.
    if (!voices && verified && since <= verified.until) {
      const { action } = verified;
      const sentences = text.split(SENTENCE_BREAK);
      const added = sentences.filter(sentence => !confirms(sentence, action));
      if (added.length < sentences.length) {
        verified.until = options.clock.now() + LIVE_SPEECH_VOICING_MS;
        said = added.join(' ');
        if (!said) restated = verified.stored;
        unsaid.push({ from: verified.from, start, text: sentences.filter(sentence => confirms(sentence, action)).join(' '), source });
        if (unsaid.length > ANSWERS_KEPT) unsaid.shift();
      }
    }
    const matched = voices?.stored ?? restated;
    held.push({ start, write: () => {
      options.emit({ text: said || text, source, ...(matched ? { voices: matched } : {}), ...(cut ? { interrupted: true } : {}),
        ...(!cut && voices?.gap !== undefined ? { transcriptGapMs: voices.gap } : {}) });
      cut?.();
    } });
  };

  // Dan began these words after a request was handed off and before a confirmation of it: that may have answered them instead.
  const restore = (heard: number): void => {
    for (let index = unsaid.length - 1; index >= 0; index -= 1) {
      const { from, start, text, source } = unsaid[index]!;
      if (heard < from || heard > start) continue;
      unsaid.splice(index, 1);
      held.push({ start, write: () => { options.emit({ text, source }); } });
    }
  };

  const close = (): void => {
    cancelQuiet?.();
    cancelQuiet = undefined;
    const segment = open;
    open = undefined;
    if (segment) finish(segment.parts, segment.since, segment.cut);
    release();
  };

  const cut = (): Promise<void> => new Promise<void>(written => {
    if (open) open.cut = written;
    else written();
  });

  // Dan's words that began in a pause of Jarvis's end its message there, also when they are transcribed after what it said next.
  const divide = (at: number, inclusive = false): void => {
    if (!open) return;
    const next = open.parts.findIndex(part => inclusive ? part.start >= at : part.start > at);
    if (next < 1 || open.parts[next - 1]!.end > at) return;
    const before = open.parts.splice(0, next);
    open.start = open.parts[0]!.start;
    finish(before, open.since);
    release();
  };

  const flush = (): void => {
    close();
    booking = undefined;
    verified = undefined;
    closeDan();
    release(Infinity);
  };

  return {
    bookingReadback: handoff => {
      const latest = handoffs.at(-1);
      if ('delegationId' in handoff && latest?.by !== handoff.delegationId) return;
      close();
      const from = 'delegationId' in handoff ? latest!.at : Math.max(danStart + 1, jarvisSaid.at(-1)?.end ?? 0);
      booking = { from,
        ...('eventId' in handoff ? { eventId: handoff.eventId } : {}) };
    },
    observe: event => {
      reports.observe(event);
      if (event.type === 'session.thinking.appended' && booking?.eventId && event.client_event_id === booking.eventId &&
          typeof event.start_ms === 'number' && Number.isFinite(event.start_ms)) {
        booking.from = Math.max(booking.from, event.start_ms);
        // The acknowledgement can arrive after both speech fragments. Split the
        // still-open transcript at the same boundary as an on-time acknowledgement.
        divide(booking.from, true);
      }
      if (event.type === 'session.delegation.created') {
        const at = event.offset_ms;
        if (typeof at === 'number' && !handoffs.some(handoff => handoff.at === at)) {
          if (booking && at >= booking.from) {
            close();
            booking = undefined;
          }
          handoffs.push({ at, by: String((event.delegation as { id?: unknown } | undefined)?.id ?? '') });
          handoffs.sort((left, right) => left.at - right.at);
          if (handoffs.length > HEARD_KEPT) handoffs.shift();
          // Each handoff keeps its own words, so two late tool calls never need the same message.
          closeDan(handoffs.at(-2)?.at ?? -1);
          release();
        }
        // Speech Dan has since talked over goes before his request; speech that began after his words stays open.
        if (open && open.start < danStart) close();
        verified = undefined;
        return;
      }
      // Foundry's last word on the session: none of Dan's words can follow it.
      if (event.type === 'session.closed') {
        if (ended) flush();
        return;
      }
      const jarvis = event.type === 'session.output_transcript.delta';
      if (!jarvis && event.type !== 'session.input_transcript.delta') return;
      if (ended && jarvis) return;
      const fragment = readLiveFragment(event);
      if (!fragment || fragment.text.length > LIVE_SPEECH_MAX_CHARACTERS) return;
      const key = `${event.type}:${fragment.start}:${fragment.end}:${fragment.text}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (!jarvis) {
        let nextSpeech: number | undefined;
        if (fragment.text.trim()) {
          danStart = Math.max(danStart, fragment.start);
          danWords.push(fragment);
          if (danWords.length > DAN_FRAGMENTS_KEPT) danWords.shift();
          // Words that overlap Jarvis's (an "mm-hmm", a barge-in) do not cut its sentence.
          if (open && fragment.start >= open.end) close();
          else if (open && booking && open.start >= booking.from && fragment.start > open.start) {
            // The input transcript may arrive after both outputs. Only split at a fragment boundary.
            const previous = open.start;
            divide(fragment.end, true);
            if (open.start !== previous) nextSpeech = open.start;
          } else divide(fragment.start);
        }
        hear(fragment);
        if (nextSpeech !== undefined) { closeDan(nextSpeech); release(); }
        if (fragment.text.trim()) {
          // After `hear`, so a restored reply waits for the message of his that started before it.
          restore(fragment.start);
          // Speech already over was judged above; what Jarvis says from here answers Dan's newer words.
          if (verified && fragment.start >= verified.from) verified = undefined;
        }
        return;
      }
      // Dan can start the next question while the readback is still playing.
      // Its answer follows his words, even if he started before the last output ended.
      const start = open?.start;
      if (booking && start !== undefined && start >= booking.from &&
          danWords.some(word => word.start > start && word.end <= fragment.start)) {
        close();
        closeDan(fragment.start);
        release();
      }
      if (open && ((booking && open.start < booking.from && fragment.start >= booking.from)
        || fragment.start - open.end >= LIVE_SPEECH_GAP_MS || danBegan(open.end, fragment.start)
        || open.parts.reduce((total, part) => total + part.text.length, fragment.text.length) > LIVE_SPEECH_MAX_CHARACTERS)) close();
      if (!open) {
        if (!fragment.text.trim()) return;
        open = { start: fragment.start, end: fragment.end, since: options.clock.now(), parts: [] };
      }
      // Quiet timers, later splits and delayed SQL writes must preserve the state at arrival.
      const state = options.bookingState?.();
      open.parts.push(state ? { ...fragment, booking: state } : fragment);
      open.end = Math.max(open.end, fragment.end);
      jarvisSaid.push(fragment);
      if (jarvisSaid.length > JARVIS_FRAGMENTS_KEPT) jarvisSaid.shift();
      cancelQuiet?.();
      cancelQuiet = options.clock.after(LIVE_SPEECH_QUIET_MS, close);
    },
    answered: (answer, store, toModel = true, action, delegationId, inputEnd) => {
      close();
      booking = undefined;
      verified = undefined;
      // Words Dan finished a while ago go before the answer; a sentence he is still saying stays whole and follows it.
      if (options.clock.now() - heardAt >= LIVE_SPEECH_GAP_MS) closeDan();
      release(Infinity);
      const stored = store();
      if (!toModel) return;
      const until = options.clock.now() + LIVE_SPEECH_VOICING_MS;
      answers.push({ words: wordsOf(answer), stored, until, read: 0, from: danStart, delegationId,
        inputEnd: inputEnd !== undefined && danStart <= inputEnd ? inputEnd : undefined });
      if (answers.length > ANSWERS_KEPT) answers.shift();
      // Only a spoken request has a place on the timeline that parts its own words from newer ones, and only as the latest handoff.
      const handoff = handoffs.at(-1);
      if (action && handoff && handoff.by === delegationId && !danWords.some(word => word.start >= handoff.at)) {
        verified = { action, stored, until, from: handoff.at };
      }
    },
    flush,
    cut,
    claim: (from, at) => {
      // Speech Dan has spoken after is over, also when its transcript came only after those words.
      const speaking = open;
      if (speaking && dan.some(fragment => fragment.start >= speaking.end)) close();
      // This request's handoff can overtake the one before it, leaving only `from` to part their words.
      const words = dan.filter(fragment => fragment.text.trim()).sort((left, right) => left.start - right.start);
      const next = words.findIndex(fragment => fragment.start >= from);
      if (next > 0 && ENDS_SENTENCE.test(words[next - 1]!.text) && BEGINS_SENTENCE.test(words[next]!.text)) closeDan(from);
      else cutEarlier(point => point <= from);
      // The request's own words stay one message: `at` is its last boundary, and nothing inside them parts them.
      cutDan(at);
      const request = [...heard].reverse().find(message => !message.claimed && message.said.some(word => word.start >= from && word.start < at));
      if (request) request.claimed = true;
      release(request?.said[0]!.start ?? at);
      return request?.stored && { text: request.text, stored: request.stored };
    },
    storedAt: start => [...heard].reverse().find(message => message.said.some(word => word.start === start))?.stored,
    lifecycle: event => {
      if (ended) return;
      // A hangup is followed by `end`, where the sentence he is saying waits for its last words.
      if (event.kind === 'degraded' || (event.kind === 'ended' && event.reason === 'hangup')) {
        close();
        booking = undefined;
      } else if (event.kind === 'ended') {
        if (PROPOSED_RETAIN_ON.has(event.reason)) void cut();
        flush();
        // The next provider session starts its own timeline. `seen` stays: a replaced session can send a fragment again.
        danStart = -1;
        handoffs.length = 0;
        danWords.length = 0;
        jarvisSaid.length = 0;
        answers.length = 0;
        unsaid.length = 0;
        heard.length = 0;
      }
    },
    end: () => {
      if (ended) return;
      close();
      ended = true;
      // The rest of his sentence can arrive before `session.closed`, however long ago its last words did: it stays one message.
      if (dan.length) {
        cancelHeard?.();
        cancelHeard = options.clock.after(LIVE_SPEECH_QUIET_MS, () => { closeDan(); release(); });
      }
      release();
    },
  };
}

/**
 * The History of one call, gathered apart for each provider session, by the broker's epoch of it. Each session counts its timeline
 * from zero and a replaced one can still be sending, so its words are kept but never join another session's message or become part
 * of its request. A PI answer belongs to the session that asked: its timeline alone tells the answer said aloud from other speech.
 */
export function createLiveSpokenHistory(options: Parameters<typeof createLiveSpokenReplies>[0]) {
  const sessions = new Map<number, LiveSpokenReplies>();
  // The session the broker last declared ready; a late event of an earlier one does not change it.
  let current = 0;
  let ended = false;
  const of = (epoch: number): LiveSpokenReplies => {
    let replies = sessions.get(epoch);
    if (!replies) {
      replies = createLiveSpokenReplies(options);
      sessions.set(epoch, replies);
      if (ended) replies.end();
    }
    return replies;
  };
  const each = (act: (replies: LiveSpokenReplies) => void): void => { for (const replies of sessions.values()) act(replies); };
  /** What another session still holds is written before anything newer of this one. */
  const ahead = (epoch: number): LiveSpokenReplies => {
    const replies = of(epoch);
    each(other => { if (other !== replies) other.flush(); });
    return replies;
  };
  return {
    observe: (event: Readonly<Record<string, unknown>>, epoch: number): void => { of(epoch).observe(event); },
    bookingReadback: (epoch: number, handoff: BookingHandoff): void => {
      if (epoch === current && !ended) of(epoch).bookingReadback(handoff);
    },
    /** `asked` is the epoch of the model's ask, or nothing for a typed one, whose answer is the current session's. */
    answered: (asked: number | undefined, answer: string, store: () => Promise<boolean>, action?: VerifiedPcAction,
      delegationId?: string, inputEnd?: number): void => {
      // A replaced session's answer is kept in History but no model is given it.
      ahead(current).answered(answer, store, asked === undefined || asked === current, action, delegationId, inputEnd);
    },
    claim: (epoch: number, from: number, at: number): ReturnType<LiveSpokenReplies['claim']> => ahead(epoch).claim(from, at),
    storedAt: (epoch: number, start: number): Promise<string | undefined> | undefined => of(epoch).storedAt(start),
    flush: (): void => { each(replies => { replies.flush(); }); },
    cut: (): Promise<unknown> => Promise.all([...sessions.values()].map(replies => replies.cut())),
    lifecycle: (event: LiveLifecycleEvent): void => {
      if (event.kind === 'ready') current = event.epoch;
      each(replies => { replies.lifecycle(event); });
    },
    end: (): void => {
      ended = true;
      each(replies => { replies.end(); });
    },
  };
}
