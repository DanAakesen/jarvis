/*
 * Dan's spoken words for one GPT-Live provider call, taken from the provider's own transcript of his audio and from nothing else.
 *
 * In Live the audio goes from the device straight to Foundry and the backend never hears it, so the only record of what Dan said is
 * the `session.input_transcript.delta` fragments on the sideband. This reads them, with the two other events that place them in time
 * (`session.output_transcript.delta`, the model's own speech, and `session.delegation.created`). Of a tool call it reads only the
 * name (below), never its `request` argument, which is the model's paraphrase and never Dan's words.
 *
 * What is documented (OpenAI `openai-python` types generated from the Live spec, and Microsoft Learn "Use GPT-Live" and "Delegate work
 * in GPT-Live"): fragments are appended in delivery order, they do not define complete turns, no transcript-done event exists, and
 * a fragment's `start_ms`/`end_ms` and a delegation's `offset_ms` are all milliseconds on the Live session timeline. Microsoft Learn
 * says a client application must use transcript events and its own state to learn what the user wants; it names no rule.
 *
 * The rule here, which is ours and unverified against a real call (G1): Dan's request for a delegation is the input fragments that
 * START at or after the latest earlier turn boundary and BEFORE the delegation's `offset_ms`. A turn boundary is the end of the
 * model's own speech that finished before the delegation, an earlier delegation's `offset_ms`, or where a typed message's answer
 * was appended (for a delegation first seen after that hand-off). Where a typed message was sent is one too once Dan says
 * something after it, or once its turn ends with no answer handed over. A fragment that straddles a
 * boundary, one that starts after the delegation, and one that arrives with an unreadable timeline is not used. Nothing is guessed:
 * with no `offset_ms` for the delegation, or no fragment in that window, the words are `uncorrelated`; with no input fragment at all
 * on this session, the service gave no transcript. Fragments are kept for the life of the grant, which is the call, at most two hours.
 *
 * The model's speech does not show that Dan's sentence ended: it says "mm-hm" inside it and talks over its start. So a sentence the
 * transcriber began with a capital or a number and did not end is taken whole when it carries on within a short pause
 * (`liveSentenceStart`): "Do not", "Mm-hm.", "delete it." is one request. It carries on in lower case, with a comma, a number or
 * "I", or with anything after a comma. For `ask_jarvis` and `control_windows` the same goes for words that start after
 * `offset_ms` and have arrived by the read ("Slet den", handoff, ", ikke"). It never reaches back past a delegation or over words
 * already passed on, so nothing PI was asked is asked again. A lone "not." or "ikke." that arrives just after a request was passed
 * on is left out of the next delegation's when a new sentence follows it (History keeps it); alone it is that delegation's words.
 * Nothing longer is ever left out.
 *
 * A spoken answer going to the model is a boundary too, for a delegation first seen after it and only when Dan said more since
 * (`workEnded`). Words before a delegation's own that no request took are handed to PI as context, never as its request
 * (`earlier`), when the transcriber did not end them (the first half of a dictation Jarvis cut, or what Dan added to a handed-off
 * sentence) or when Dan said them while an earlier request was being worked on (a correction or a cancel nothing has acted on).
 * Any other finished sentence is not: Jarvis heard it whole and may have answered it. Words given as context are consumed, so no
 * later delegation runs them. Jarvis's speech is never given this way: it is not evidence of anything done.
 *
 * Unfinished words that stop on a negation (`leavesNegationOpen`) go with the request that follows them, however long the pause,
 * however it is capitalised and whatever was said between, unless a typed message or a Stop came between. Words a request took
 * as its own never go again, except a bare waiting negation. A typed message keeps the older rules below.
 *
 * With the camera or screen shared the model delegates `report_observation` on its own (`createLiveViewReports`). Such a delegation
 * asks nothing, so an unfinished sentence carries across its `offset_ms`. This is the one place a tool call's name is read here.
 * A later delegation with no words of its own is NOT given what was said before the report: no event ties an ask to an utterance,
 * and a new request whose transcript is late looks the same.
 *
 * Known limits (#2755), where the words stay cut: a delegation between the two halves that is not, or not yet known to be, only a
 * report; a half that the transcriber ended with a full stop, or carried on with a capital (a name) and no comma before it; a longer
 * pause; a sentence Jarvis talked over to its end, or a report followed by no words before the ask, both left `uncorrelated`; a word
 * delivered after the request was read, which no second dispatch adds; and, for shared-view tools, a word after
 * `offset_ms`. A control handed to PI can still take more words (`readOn`). That real Live transcripts are punctuated and capitalised like this is
 * unverified: without a capital or a number at its start nothing is carried, an answered sentence written without its full stop
 * would be taken again with a follow-on in lower case, a number or "I", and any other words that arrive too late for their request
 * stay in front of the next one. With no earlier delegation, a reply whose transcript arrives after a later read is still no
 * boundary for it.
 *
 * What had been heard of when a typed message was sent lags what had been said. Where the sideband reflects Dan's input audio, how
 * much had arrived as the message came in is a second, later boundary under the same two conditions. It is an estimate: that the
 * audio's length is a place on the session timeline is unverified (G1), and words said just before Send can still be on their way.
 * Without reflected audio, words said before Send and transcribed after it can lie past the boundary.
 *
 * A standalone spoken "Stop" (`spoken-stop.ts`, #2762) is Stop all: it is told to the host once nothing more of its sentence can
 * arrive, and nothing said up to it is given to any delegation afterwards (one from before it is `stopped`). A bare "cancel" that
 * arrives after a typed message and stands by itself reaches a tool whatever those boundaries say, and nothing said before it goes
 * along: a cancel repeats no action. It stands by itself after a finished sentence, a pause or a capital. The Send does not make two
 * halves two sentences: where only the Send lies between a cancel word and unfinished words, nothing tells "delete the file | stop"
 * from "add a bus | stop", so the words are `uncorrelated` and Dan is asked to say it again.
 *
 * A finished sentence before Send never goes along for its negation. An unfinished one does only when it is clearly a negation
 * ("don't", "ikke", "lad være med at") still waiting for its verb: nothing but grammar words around it, ending on it or on
 * "to"/"at". It then goes with a cancel or other words that run straight on from it, never with a cancel after a pause. Any other
 * negated half that the next words run on from, and a waiting negation followed by other words after a pause, leave the words
 * `uncorrelated`.
 *
 * One of these holds ONE provider session's events: each session counts its timeline from zero, a replaced one can still be sending,
 * and nothing says a delegation id is not reused. The join keeps one per the broker's epoch.
 */
import { readLiveDelegationEvent } from './live-delegation.js';
import { LIVE_TOOL_REPORT_OBSERVATION } from './live-shared-view.js';
import type { LiveClock } from './live-webrtc.js';
import { LONE_NEGATION, leavesNegationOpen, mayEchoStop, readNegation, spokenStops } from './spoken-stop.js';

export type LiveSpokenWordsRead =
  | { readonly status: 'words'; readonly text: string }
  /** Dan said "Stop" after this request, or nothing he said since the Stop asks for anything: nothing of it may run. */
  | { readonly status: 'stopped' }
  /** A transcript exists but none of it is attributable to this delegation. */
  | { readonly status: 'uncorrelated' }
  /** All of it was already passed on with another delegation; `by` names those that got it. */
  | { readonly status: 'taken'; readonly by: readonly string[] }
  /** This session has produced no input transcript at all. */
  | { readonly status: 'no_transcript' };

export interface LiveTypedSend {
  /** The owner spoke after this press and before its answer was handed to the speaker. */
  hasLaterSpeech?(): boolean;
  /** How far the reflected audio had run past the latest transcript at Send; absent when the sideband reflected no audio. */
  readonly audioLagMs?: number;
  /** The press was one already saved, sent again: it starts no newer turn. */
  replayed(): void;
  /** The typed message's turn ended without its answer being handed to this session's model. */
  unanswered(): void;
}

export interface LiveSpokenWords {
  /** Every sideband event of the grant's session, in delivery order. Never throws on an event it does not understand. */
  observe(event: Readonly<Record<string, unknown>>): void;
  /**
   * Dan sent a typed message, which starts a newer turn at the latest point heard of: nothing said before it goes along with what he
   * says after. Once its turn ends unanswered, a later delegation gets nothing said before it either.
   */
  typedMessageSent(): LiveTypedSend;
  /** A typed message's answer was just written, or queued, to this session's model as append `eventId` (`live-typed-input.ts` T12). */
  typedAnswerHandedOff(eventId: string): void;
  /**
   * PI is done with this delegation's request; what Dan says from here is no longer said while it works. `answered` when its
   * answer goes to this session's model: a delegation first seen after that takes only what Dan said since, when he said more
   * and no negation is left waiting before it.
   */
  workEnded(delegationId: string, answered: boolean): void;
  /** PI has this delegation's request: what Dan says from its `offset_ms` until `workEnded` is said while it works. */
  workStarted(delegationId: string): void;
  /**
   * Dan's sentences before this delegation's own words that no request took, back to the latest earlier request, typed message or
   * Stop: those left unfinished, and those said while an earlier request was being worked on. Each is consumed by this call, so no
   * later delegation takes it as its request; only an open negation among them can still go with an instruction that follows it.
   */
  earlier(delegationId: string): readonly LiveEarlierWords[];
  /**
   * Whether a delegation may come from the model reading a typed answer, so nothing it asks for may run: it was first seen after a
   * hand-off, its `offset_ms` is not before that append (as its acknowledgement placed it), and Dan has said nothing in its window,
   * which starts no earlier than the append. Foundry does not say what caused a delegation, so this also refuses a request Dan had
   * finished saying before the answer landed that Foundry delegates only once the model has it.
   */
  onlyTypedAnswer(delegationId: string): boolean;
  /**
   * With `finish`, words that start after `offset_ms` and finish the sentence are taken too, for a request that is given to its
   * receiver once.
   */
  read(delegationId: string, finish?: boolean): LiveSpokenWordsRead;
  /**
   * `read`'s words together with what Dan has gone on to say until Jarvis next speaks, so a sentence a delegation cut in two can be
   * passed on whole. Nothing when he has said no more, or when a later delegation has it. What is added belongs to this request: no
   * later delegation reads it again.
   */
  readOn(delegationId: string): string | undefined;
  /** End of the last nonblank input fragment actually used by this delegation, on the provider timeline. */
  inputEnd(delegationId: string): number | undefined;
  /**
   * The span of the timeline a delegation's words are taken from, when its `offset_ms` is known: `until` is past `at` only once words
   * that start after it were taken with it.
   */
  window(delegationId: string): { readonly from: number; readonly at: number; readonly until: number } | undefined;
  /** Resolves once a possible standalone "Stop" still being waited out is decided; nothing when none is. */
  pendingStop(): Promise<void> | undefined;
  /** Decides a waiting "Stop" now, before something newer than it starts. */
  flushStop(): void;
  /** Stop all from outside these words: what Dan finished saying before it asks for nothing more. */
  cutHeard(): void;
  /** Whether Jarvis has just said "stop" here, so another microphone hearing that is not Dan. */
  saysStop(): boolean;
  /** The call ended: nothing more is detected. */
  end(): void;
}

export interface LiveStopOptions {
  readonly clock: Pick<LiveClock, 'after' | 'now'>;
  /** Dan said "Stop": everything Stop all ends must end. */
  readonly onStop: () => void;
  /** Whether Jarvis is saying "stop" in another of Dan's calls now. */
  readonly saidElsewhere?: () => boolean;
  /** A Stop that Jarvis's own "stop", here or in another call, may explain: it ends nothing. */
  readonly onUnclear?: () => void;
}

export interface LiveFragment {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const millis = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

/** One transcript fragment with a readable place on the session timeline; either side's event has this shape. */
export function readLiveFragment(event: Readonly<Record<string, unknown>>): LiveFragment | undefined {
  const start = millis(event.start_ms);
  const end = millis(event.end_ms);
  if (typeof event.delta !== 'string' || start === undefined || end === undefined || end < start) return undefined;
  return { text: event.delta, start, end };
}

/** Which delegations have, by the calls seen so far, only reported the shared view. */
export function createLiveViewReports() {
  const reportOnly = new Map<string, boolean>();
  return {
    observe: (event: Readonly<Record<string, unknown>>): void => {
      if (event.type !== 'response.event') return;
      const signal = readLiveDelegationEvent(event);
      if (signal.kind !== 'tool_call') return;
      const only = reportOnly.get(signal.delegationId) !== false && signal.call.name === LIVE_TOOL_REPORT_OBSERVATION;
      reportOnly.set(signal.delegationId, only);
    },
    only: (delegationId: string): boolean => reportOnly.get(delegationId) === true,
  };
}

/** Dan's words heard on the call that a request is given as context, never as its own words: one sentence each. */
export interface LiveEarlierWords {
  /** Where the sentence starts on the session timeline. */
  readonly start: number;
  readonly text: string;
  /** Said while an earlier request was still being worked on, so nothing has acted on it. */
  readonly working: boolean;
}

/** A longer pause on the timeline ends a sentence even without punctuation. */
export const LIVE_SENTENCE_PAUSE_MS = 2_000;
/**
 * A spoken "Stop" is acted on once nothing more of its sentence can arrive: soon when the transcriber closed it, otherwise after
 * the pause that ends a sentence. Both are ours and unverified against a real call (G1).
 */
export const LIVE_STOP_CLOSED_MS = 600;
export const LIVE_STOP_OPEN_MS = LIVE_SENTENCE_PAUSE_MS;
// A capital after this much silence begins a new sentence even without a full stop before it.
const STOP_BREAK_MS = 700;
// Jarvis saying "stop" this close before Dan's "Stop" may be its own voice heard back.
const ECHO_MS = 1_500;
// How long, on the host's clock, another call's microphone may still hear Jarvis say "stop".
const ECHO_ELSEWHERE_MS = 5_000;
export const ENDS_SENTENCE = /[.!?…]["'”’»)\]]*\s*$/u;
export const BEGINS_SENTENCE = /^[\s"'“‘«(-]*[\p{Lu}\p{N}]/u;
// A comma, a number and the pronoun "I" are no sign of a new sentence.
const CARRIES_ON = /^[\s"'’“‘«(-]*(?:\p{Ll}|\p{N}|[,;:–—]|I(?![\p{L}\p{N}]))/u;
const LEFT_OPEN = /[,;:–—]\s*$/u;
/** Nothing but a cancel, in English or Danish. */
const BARE_CANCEL = /^[\s"'“‘«(-]*(?:(?:no|okay|ok|wait|please|nej|vent)[\s,.!-]+)*(?:stop|cancel|annuller|annullér|afbryd)(?:[\s,.!]+(?:stop|it|that|this|now|please|det|den|nu))*[\s.!…"'”’»)\]-]*$/iu;
const BARE_CANCEL_MAX_CHARS = 60;
const BEGINS_CAPITAL = /^[\s"'“‘«(-]*\p{Lu}/u;
const SAYS_STOP = /(?<!\p{L})stop(?!\p{L})/iu;
// PCM16 mono 24 kHz, as the sideband reflects Dan's input audio.
const PCM_BYTES_PER_MS = 48;

const runsInto = (earlier: LiveFragment, later: LiveFragment) =>
  !ENDS_SENTENCE.test(earlier.text) && later.start - earlier.end <= LIVE_SENTENCE_PAUSE_MS;
const carriesOn = (earlier: LiveFragment, later: LiveFragment) =>
  runsInto(earlier, later) && (CARRIES_ON.test(later.text) || LEFT_OPEN.test(earlier.text));
/**
 * The negated sentence left unfinished before `said[index]`, if any. `leading`: only grammar words precede its negation, so no
 * command does. `waiting`: it is clearly a negation still waiting for its verb. `runsOn`: `said[index]` runs straight on from it.
 */
const negationBefore = (said: readonly LiveFragment[], index: number) => {
  let start = index - 1;
  const last = said[start];
  if (!last || ENDS_SENTENCE.test(last.text)) return undefined;
  while (start > 0 && runsInto(said[start - 1]!, said[start]!)) start -= 1;
  const negation = readNegation(said.slice(start, index).map(fragment => fragment.text).join(''));
  if (!negation) return undefined;
  return { first: said[start]!, ...negation, runsOn: runsInto(last, said[index]!) };
};

/**
 * The first fragment of the sentence that `said` leaves open, and that `next` carries on when given; nothing when it ended or `next`
 * starts something new. Only how the transcriber wrote Dan's own words and their place on the timeline decide.
 */
export function liveSentenceStart(said: readonly LiveFragment[], next?: LiveFragment): LiveFragment | undefined {
  const words = said.filter(fragment => fragment.text.trim()).sort((left, right) => left.start - right.start);
  let index = words.length - 1;
  const last = words[index];
  if (!last || ENDS_SENTENCE.test(last.text) || (next && !carriesOn(last, next))) return undefined;
  while (index > 0 && runsInto(words[index - 1]!, words[index]!)) index -= 1;
  return BEGINS_SENTENCE.test(words[index]!.text) ? words[index] : undefined;
}

/** Whether Dan's latest unfinished sentence in `said` stops on a negation, so it goes with whatever he says next. */
export function liveNegationOpen(said: readonly LiveFragment[]): boolean {
  const words = said.filter(fragment => fragment.text.trim()).sort((left, right) => left.start - right.start);
  let from = words.length;
  while (from > 0 && !ENDS_SENTENCE.test(words[from - 1]!.text)) from -= 1;
  return leavesNegationOpen(words.slice(from).map(fragment => fragment.text).join(''));
}

export function createLiveSpokenWords(options: { readonly stop?: LiveStopOptions } = {}): LiveSpokenWords {
  const input: LiveFragment[] = [];
  const output: LiveFragment[] = [];
  // The latest spoken "Stop": where it starts, its last fragment and what that fragment says after it.
  let stopped: { readonly start: number; readonly last: LiveFragment; readonly rest: string } | undefined;
  // A possible "Stop" still being waited out, and the ones judged not a command (by their first fragment).
  let pending: { readonly last: LiveFragment; readonly settled: Promise<void>; fire(): void; cancel(): void } | undefined;
  const ignoredStops = new Set<LiveFragment>();
  let jarvisStopAt: number | undefined;
  let jarvisStopFrom = 0;
  let ended = false;
  // Each typed turn's boundary (a hand-off, or an unanswered message) with the latest place on the timeline heard of by then and,
  // once known, where it starts on it; and how many of them each delegation was first seen after.
  const typed: Array<{ readonly eventId: string | undefined; readonly seen: number; at?: number; readonly audio?: number | undefined }> = [];
  const typedBefore = new Map<string, number>();
  // The latest place heard of when each spoken answer went to the model, and how many each delegation was first seen after.
  const answers: number[] = [];
  const answeredBefore = new Map<string, number>();
  // Each typed message still counted as a new turn: the latest place on the timeline heard of when it was sent, where the reflected
  // audio had got to when that is later, and how many input fragments had arrived.
  const sends = new Set<{ readonly seen: number; readonly audio: number | undefined; readonly fragments: number }>();
  let audioBytes = 0;
  let latest = 0;
  // A redelivered input fragment (same words at the same place) is not said twice.
  const taken = new Set<string>();
  // Words passed on, and the delegation that got them.
  const passedOn = new Map<LiveFragment, string>();
  // Of those, the ones it got only as context.
  const quoted = new Set<LiveFragment>();
  // Where each dispatched request's work ended on the timeline; it is open while PI runs.
  const worked = new Map<string, number>();
  // The first `offset_ms` seen for a delegation stays its offset.
  const offsets = new Map<string, number>();
  const reports = createLiveViewReports();
  const passedElsewhere = (fragment: LiveFragment, delegationId: string) => (passedOn.get(fragment) ?? delegationId) !== delegationId;
  const byStart = (fragments: readonly LiveFragment[]) => [...fragments].sort((left, right) => left.start - right.start);
  const askedAfter = (at: number) => [...offsets].some(([id, offset]) => offset > at && !reports.only(id));
  const partedBySend = (before: LiveFragment, first: LiveFragment) => [...sends].some(({ seen, audio, fragments }) =>
    (input.indexOf(before) < fragments && input.indexOf(first) >= fragments)
      || [seen, audio].some(edge => edge !== undefined && before.start < edge && first.start >= edge));
  /**
   * Where the words start when what Dan has said since `floor` ends in a cancel that arrived after the last typed message: the
   * cancel, or `from` reaching back over the unfinished negation it belongs to. 'unclear' when only the Send could part it from
   * other unfinished words.
   */
  const cancelAfterSend = (delegationId: string, floor: number, at: number, from: number): number | 'unclear' | undefined => {
    const send = [...sends].at(-1);
    if (!send) return undefined;
    // Once something he said after Send has been delegated, that delegation is the boundary.
    if ([...offsets].some(([id, offset]) => id !== delegationId && !reports.only(id) && offset > send.seen && offset < at)) return undefined;
    const said = byStart(input.filter(fragment => fragment.text.trim() && fragment.start >= floor && fragment.start < at
      && !passedElsewhere(fragment, delegationId)));
    // Everything he said is known to be newer than Send: it stays whole.
    if (said.length > 1 && send.audio !== undefined && said[0]!.start >= send.audio) return undefined;
    const arrivedAfter = (fragment: LiveFragment) => input.indexOf(fragment) >= send.fragments;
    let longest: number | undefined;
    let alone: LiveFragment | undefined;
    let text = '';
    for (let index = said.length - 1; index >= 0 && text.length <= BARE_CANCEL_MAX_CHARS; index -= 1) {
      const first = said[index]!;
      const before = said[index - 1];
      text = first.text + text;
      if (!arrivedAfter(first) || !BARE_CANCEL.test(text)) continue;
      // After a pause it is a cancel of its own, whatever was left unsaid before it.
      if (before && first.start - before.end > LIVE_SENTENCE_PAUSE_MS) return first.start;
      const negated = negationBefore(said, index);
      if (negated?.waiting) return Math.min(from, negated.first.start);
      if (negated?.runsOn) return partedBySend(before!, first) ? 'unclear' : undefined;
      longest = index;
      if (!before || ENDS_SENTENCE.test(before.text) || BEGINS_CAPITAL.test(first.text)) alone = first;
    }
    if (alone || longest === undefined) return alone?.start;
    return partedBySend(said[longest - 1]!, said[longest]!) ? 'unclear' : undefined;
  };
  const window = (delegationId: string) => {
    const at = offsets.get(delegationId);
    if (at === undefined) return undefined;
    let from = 0;
    let boundary = 0;
    for (const [id, offset] of offsets) {
      if (id === delegationId || offset >= at) continue;
      from = Math.max(from, offset);
      if (!reports.only(id)) boundary = Math.max(boundary, offset);
    }
    for (const speech of output) if (speech.end <= at) from = Math.max(from, speech.end);
    // What Dan says after sending a typed message is a new request, with nothing said before it.
    for (const { seen, audio } of sends) {
      for (const sentAt of [seen, audio]) {
        if (sentAt !== undefined && input.some(fragment => fragment.text.trim() && fragment.start >= sentAt && fragment.start < at)) {
          from = Math.max(from, sentAt);
        }
      }
    }
    // A typed message is a newer turn: what was said before its answer was handed over is not asked again, however late the
    // transcript comes. Unacknowledged, the hand-off is placed at the latest point heard of when it was made.
    for (const sent of typed.slice(0, typedBefore.get(delegationId))) {
      const placed = sent.at ?? sent.seen;
      if (placed <= at) from = Math.max(from, placed);
      if (sent.audio !== undefined && sent.audio <= at) from = Math.max(from, sent.audio);
    }
    // The sentence the model's speech or a report falls inside of is taken from where it began.
    let floor = boundary;
    for (const fragment of input) if (passedElsewhere(fragment, delegationId)) floor = Math.max(floor, fragment.start + 1);
    const since = byStart(input.filter(fragment => fragment.text.trim() && fragment.start >= floor && fragment.start < at));
    // Words from before an earlier answer don't lead what Dan said after it; a waiting "don't" stays with its verb.
    for (const heard of answers.slice(0, answeredBefore.get(delegationId))) {
      const index = since.findIndex(fragment => fragment.start >= heard);
      if (index >= 0 && !negationBefore(since, index)) from = Math.max(from, heard);
    }
    const next = since.find(fragment => fragment.start >= from);
    if (next) from = liveSentenceStart(since.filter(fragment => fragment.start < from), next)?.start ?? from;
    // A negation still waiting for its verb at Send goes with what follows it. Where the older words may be a command of their
    // own, or a pause separates the two, nothing is passed on.
    let unclear = false;
    const cut = next ? since.indexOf(next) : 0;
    if (next && cut > 0 && partedBySend(since[cut - 1]!, next)) {
      const negated = negationBefore(since, cut);
      if (negated && from <= since[cut - 1]!.start) unclear = !negated.leading;
      else if (negated?.waiting && negated.runsOn) from = negated.first.start;
      else unclear = negated !== undefined && (negated.waiting || negated.runsOn);
    }
    // A lone "ikke." said just after a request was passed on belongs to it, and would turn the next command round. Only that is left
    // out: anything more he said stays.
    const given = byStart([...passedOn.keys()].filter(fragment => passedElsewhere(fragment, delegationId) && fragment.start < at)).at(-1);
    const added = since.filter(fragment => fragment.start >= from);
    const fresh = added.findIndex((fragment, index) => index > 0 && BEGINS_SENTENCE.test(fragment.text));
    let leftOut: { readonly from: number; readonly to: number } | undefined;
    if (given && fresh > 0 && added[0]!.start - given.end <= LIVE_SENTENCE_PAUSE_MS
      && LONE_NEGATION.test(added.slice(0, fresh).map(fragment => fragment.text).join(''))) {
      leftOut = { from, to: added[fresh]!.start };
      from = added[fresh]!.start;
    }
    const cancel = cancelAfterSend(delegationId, floor, at, from);
    unclear = cancel === 'unclear' || (cancel === undefined && unclear);
    from = unclear ? at : typeof cancel === 'number' ? cancel : from;

    let until = at;
    for (const [fragment, id] of passedOn) if (id === delegationId) until = Math.max(until, fragment.start + 1);
    const negation = unclear ? [] : openNegation(delegationId, from, at);
    return { from, at, until, unclear, leftOut, negation, stopped: stopped !== undefined && at <= stopped.start };
  };
  // Nothing is carried past a typed message or a Stop.
  const carrySince = (delegationId: string, at: number) => {
    let since = stopped ? stopped.last.start + 1 : 0;
    for (const sent of [...sends, ...typed.slice(0, typedBefore.get(delegationId)).map(sent => ({ seen: sent.at ?? sent.seen, audio: sent.audio }))]) {
      for (const edge of [sent.seen, sent.audio]) if (edge !== undefined && edge <= at) since = Math.max(since, edge);
    }
    return since;
  };
  /**
   * The unfinished words just before a request that stop on a negation. They go with it however long the pause and whatever was
   * said between. Words a request took as its own never go again, except a bare waiting negation: it asked for nothing.
   */
  const openNegation = (delegationId: string, from: number, at: number): readonly LiveFragment[] => {
    const since = carrySince(delegationId, at);
    const said = byStart(input.filter(fragment => fragment.text.trim() && fragment.start < at));
    const first = said.findIndex(fragment => fragment.start >= from && !passedElsewhere(fragment, delegationId));
    let head = first;
    while (head > 0 && !ENDS_SENTENCE.test(said[head - 1]!.text) && said[head - 1]!.start >= since) head -= 1;
    let run = first < 0 ? [] : said.slice(head, first);
    if (!readNegation(run.map(fragment => fragment.text).join(''))?.waiting) {
      const taken = (fragment: LiveFragment) => passedElsewhere(fragment, delegationId) && !quoted.has(fragment);
      run = run.slice(run.reduce((after, fragment, index) => (taken(fragment) ? index + 1 : after), 0));
    }
    return run.length && liveNegationOpen(run) ? run : [];
  };
  /** Dan's words for a delegation, an open negation before them first. */
  const wordsOf = (negation: readonly LiveFragment[], own: string) =>
    [negation.map(fragment => fragment.text).join('').trim(), own.trim()].filter(Boolean).join(' ');
  // Everything up to a spoken Stop is cancelled: only what he said after it can ask for something.
  const cutAt = (span: { readonly from: number }) => (stopped && span.from <= stopped.last.start ? stopped : undefined);
  /** Where the delegation's words end once those that start after `offset_ms` and finish its sentence are taken. */
  const finishedAt = (delegationId: string, span: { readonly from: number; readonly at: number; readonly until: number }) => {
    let until = span.until;
    if (askedAfter(span.at)) return until;
    const said = input.filter(fragment => fragment.start >= span.from && fragment.start < until && !passedElsewhere(fragment, delegationId));
    for (const fragment of byStart(input)) {
      if (fragment.start < until || !fragment.text.trim()) continue;
      if (passedElsewhere(fragment, delegationId) || !liveSentenceStart(said, fragment)) break;
      said.push(fragment);
      until = fragment.start + 1;
    }
    return until;
  };

  const waitOut = (first: LiveFragment, last: LiveFragment, rest: string, delay: number) => {
    let resolve!: () => void;
    const settled = new Promise<void>(done => { resolve = done; });
    // Read as the words arrive: what Jarvis was saying in another call then.
    const elsewhere = options.stop!.saidElsewhere?.() === true;
    const fire = () => {
      cancel();
      // Jarvis's own words heard back, or words older than something Dan has said since, are not a command.
      const near = (said: LiveFragment) => said.start < last.end && said.end > first.start - ECHO_MS;
      const from = output.findIndex(near);
      // Read on past what was near, to see how its sentence went on.
      const words = (to?: number) => output.slice(from, to).map(said => said.text).join('');
      const echo = from >= 0 && mayEchoStop(words(), words(output.map(near).lastIndexOf(true) + 1).length);
      const older = input.slice(0, input.indexOf(first)).some(fragment => fragment.start > last.end && fragment.text.trim());
      if (echo || older || elsewhere) {
        ignoredStops.add(first);
        if (!older) options.stop!.onUnclear?.();
      } else {
        stopped = { start: first.start, last, rest };
        options.stop!.onStop();
      }
      resolve();
    };
    const timer = delay > 0 ? options.stop!.clock.after(delay, fire) : undefined;
    const cancel = () => {
      timer?.();
      pending = undefined;
    };
    pending = { last, settled, fire, cancel: () => { cancel(); resolve(); } };
    if (delay === 0) fire();
  };

  // A standalone "Stop" at the end of what Dan has said since his last pause. More of the same sentence takes it back.
  const listenForStop = (heard: LiveFragment) => {
    if (!options.stop || ended) return;
    if (pending && heard.start - pending.last.end > LIVE_SENTENCE_PAUSE_MS) pending.fire();
    else pending?.cancel();
    const said = byStart(input.filter(fragment => fragment.text.trim() && (!stopped || fragment.start > stopped.last.start)));
    let from = said.length - 1;
    while (from > 0 && said[from]!.start - said[from - 1]!.end <= LIVE_SENTENCE_PAUSE_MS) from -= 1;
    const run = said.slice(Math.max(from, 0));
    let text = '';
    const at: number[] = [];
    for (const [index, fragment] of run.entries()) {
      const previous = run[index - 1];
      if (previous && !ENDS_SENTENCE.test(previous.text) && fragment.start - previous.end >= STOP_BREAK_MS
        && BEGINS_CAPITAL.test(fragment.text)) text += '\n';
      at.push(text.length);
      text += fragment.text;
    }
    const stop = spokenStops(text).filter(sentence => sentence.index >= sentence.count - 2).at(-1);
    if (!stop) return;
    const fragmentAt = (position: number) => Math.max(0, at.filter(start => start <= position).length - 1);
    const sentence = text.slice(stop.from, stop.to);
    const first = run[fragmentAt(stop.from + sentence.length - sentence.trimStart().length)]!;
    const lastIndex = fragmentAt(stop.to - 1);
    const last = run[lastIndex]!;
    if (ignoredStops.has(first)) return;
    const rest = text.slice(stop.to, at[lastIndex]! + last.text.length);
    // Words of a further sentence show that this one is complete.
    waitOut(first, last, rest, stop.index < stop.count - 1 ? 0 : stop.closed ? LIVE_STOP_CLOSED_MS : LIVE_STOP_OPEN_MS);
  };

  return {
    typedMessageSent: () => {
      const audioMs = audioBytes > 0 ? Math.round(audioBytes / PCM_BYTES_PER_MS) : undefined;
      const send = { seen: latest, audio: audioMs !== undefined && audioMs > latest ? audioMs : undefined, fragments: input.length };
      sends.add(send);
      return {
        hasLaterSpeech: () => input.slice(send.fragments).some(part => part.start >= send.seen && !!part.text.trim()),
        ...(audioMs === undefined ? {} : { audioLagMs: audioMs - send.seen }),
        replayed: () => { sends.delete(send); },
        unanswered: () => { typed.push({ eventId: undefined, seen: send.seen, at: send.seen, audio: send.audio }); },
      };
    },
    typedAnswerHandedOff: eventId => { typed.push({ eventId, seen: latest }); },
    workStarted: delegationId => { if (!worked.has(delegationId)) worked.set(delegationId, Infinity); },
    workEnded: (delegationId, answered) => {
      const heard = Math.max(latest, Math.round(audioBytes / PCM_BYTES_PER_MS));
      if (worked.get(delegationId) === Infinity) worked.set(delegationId, heard);
      if (answered) answers.push(latest);
    },
    earlier: delegationId => {
      const span = window(delegationId);
      if (!span || span.stopped || span.unclear) return [];
      // Never back into an earlier request, past a typed message or past a Stop. A report of the shared view is not a request.
      let since = carrySince(delegationId, span.at);
      for (const [id, offset] of offsets) if (id !== delegationId && offset < span.at && !reports.only(id)) since = Math.max(since, offset);
      const working = (fragment: LiveFragment) => [...worked].some(([id, end]) =>
        id !== delegationId && fragment.start >= offsets.get(id)! && fragment.start < end);
      const heard = byStart(input.filter(fragment => fragment.text.trim()));
      const sentences: LiveFragment[][] = [[]];
      for (const fragment of heard) {
        if (fragment.start < since || fragment.start >= span.from || passedOn.has(fragment)
          || (!working(fragment) && span.leftOut && fragment.start >= span.leftOut.from && fragment.start < span.leftOut.to)) {
          sentences.push([]);
          continue;
        }
        sentences.at(-1)!.push(fragment);
        if (ENDS_SENTENCE.test(fragment.text)) sentences.push([]);
      }
      // A finished sentence heard while nothing ran was Jarvis's to answer. One said while PI worked was acted on by nothing, and
      // an unfinished one, or the rest of one a request already took, may still be part of what Dan wants.
      const unused = sentences.filter(sentence => {
        if (!sentence.length) return false;
        if (working(sentence[0]!) || !ENDS_SENTENCE.test(sentence.at(-1)!.text)) return true;
        const before = heard[heard.indexOf(sentence[0]!) - 1];
        return !!before && passedOn.has(before) && !ENDS_SENTENCE.test(before.text);
      });
      for (const fragment of unused.flat()) {
        passedOn.set(fragment, delegationId);
        quoted.add(fragment);
      }
      return unused.map(sentence => ({
        start: sentence[0]!.start,
        text: sentence.map(fragment => fragment.text).join('').trim(),
        working: working(sentence[0]!),
      }));
    },
    onlyTypedAnswer: delegationId => {
      const span = window(delegationId);
      if (!span || span.unclear) return false;
      return typed.slice(0, typedBefore.get(delegationId)).some(sent => sent.at === undefined || span.at >= sent.at) &&
        !input.some(fragment => fragment.text.trim() && fragment.start >= span.from && fragment.start < span.at);
    },
    observe: event => {
      reports.observe(event);
      if (event.type === 'session.input_audio.append') {
        // Only the length is kept, never the audio.
        if (typeof event.audio === 'string') audioBytes += Buffer.byteLength(event.audio, 'base64');
      } else if (event.type === 'session.input_transcript.delta') {
        const fragment = readLiveFragment(event);
        const key = fragment && `${fragment.start}:${fragment.end}:${fragment.text}`;
        if (!fragment || !key || taken.has(key)) return;
        taken.add(key);
        input.push(fragment);
        latest = Math.max(latest, fragment.end);
        if (fragment.text.trim()) listenForStop(fragment);
      } else if (event.type === 'session.output_transcript.delta') {
        const fragment = readLiveFragment(event);
        if (!fragment) return;
        output.push(fragment);
        latest = Math.max(latest, fragment.end);
        if (options.stop && SAYS_STOP.test(output.slice(-3).map(said => said.text).join(''))) {
          jarvisStopAt = options.stop.clock.now();
          jarvisStopFrom = Math.max(0, output.length - 3);
        }
      } else if (event.type === 'session.delegation.created') {
        const id = record(event.delegation)?.id;
        const offset = millis(event.offset_ms);
        latest = Math.max(latest, offset ?? 0);
        if (typeof id === 'string' && offset !== undefined && !offsets.has(id)) {
          offsets.set(id, offset);
          typedBefore.set(id, typed.length);
          answeredBefore.set(id, answers.length);
        }
      } else if (event.type === 'session.thinking.appended') {
        const sent = typed.find(item => item.eventId !== undefined && item.eventId === event.client_event_id);
        const at = millis(event.start_ms);
        if (sent && at !== undefined) sent.at = at;
        latest = Math.max(latest, at ?? 0);
      }
    },
    window,
    inputEnd: delegationId => {
      let end: number | undefined;
      for (const [part, id] of passedOn) {
        if (id === delegationId && part.text.trim()) end = Math.max(end ?? 0, part.end);
      }
      return end;
    },
    pendingStop: () => (pending ? (async () => { while (pending) await pending.settled; })() : undefined),
    flushStop: () => { pending?.fire(); },
    cutHeard: () => {
      const last = byStart(input).filter(fragment => ENDS_SENTENCE.test(fragment.text)).at(-1);
      if (last && (!stopped || last.start > stopped.start)) stopped = { start: last.start, last, rest: '' };
    },
    saysStop: () => !!options.stop && jarvisStopAt !== undefined && options.stop.clock.now() - jarvisStopAt < ECHO_ELSEWHERE_MS &&
      mayEchoStop(output.slice(jarvisStopFrom).map(said => said.text).join('')),
    end: () => {
      ended = true;
      pending?.cancel();
    },
    read: (delegationId, finish = false) => {
      if (input.length === 0) return { status: 'no_transcript' };
      const span = window(delegationId);
      if (!span) return { status: 'uncorrelated' };
      if (span.stopped) return { status: 'stopped' };
      const until = finish ? finishedAt(delegationId, span) : span.until;
      const cut = cutAt(span);
      const spoken = [...span.negation, ...input.filter(fragment => fragment.start >= span.from && fragment.start < until
        && (!cut || fragment.start > cut.last.start))];
      const unused = spoken.filter(fragment => span.negation.includes(fragment) || !passedElsewhere(fragment, delegationId));
      const head = cut && !passedElsewhere(cut.last, delegationId) ? cut.rest : '';
      const own = unused.filter(fragment => !span.negation.includes(fragment));
      const rest = (head + own.map(fragment => fragment.text).join('')).trim();
      if (rest.length === 0) {
        if (cut && spoken.length === 0) return { status: 'stopped' };
        if (unused.length === spoken.length) return { status: 'uncorrelated' };
        return { status: 'taken', by: [...new Set(spoken.filter(fragment => passedElsewhere(fragment, delegationId)).map(fragment => passedOn.get(fragment)!))] };
      }
      for (const fragment of unused) passedOn.set(fragment, delegationId);
      if (cut && head.trim()) passedOn.set(cut.last, delegationId);
      return { status: 'words', text: wordsOf(span.negation, rest) };
    },
    readOn: delegationId => {
      const span = window(delegationId);
      if (!span || span.stopped || span.unclear || askedAfter(span.at)) return undefined;
      let until = Infinity;
      for (const speech of output) if (speech.start >= span.at) until = Math.min(until, speech.start);
      until = Math.max(until, span.until);
      const cut = cutAt(span);
      const said = input.filter(fragment => fragment.start >= span.from && fragment.start < until && !passedElsewhere(fragment, delegationId)
        && (!cut || fragment.start > cut.last.start));
      const more = said.filter(fragment => fragment.start >= span.at && !passedOn.has(fragment));
      if (!more.some(fragment => fragment.text.trim())) return undefined;
      for (const fragment of more) passedOn.set(fragment, delegationId);
      return wordsOf(span.negation, (cut?.rest ?? '') + said.map(fragment => fragment.text).join(''));
    },
  };
}
