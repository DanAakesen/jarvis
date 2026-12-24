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
 * model's own speech that finished before the delegation, or an earlier delegation's `offset_ms`. A fragment that straddles a
 * boundary, one that starts after the delegation, and one that arrives with an unreadable timeline is not used. Nothing is guessed:
 * with no `offset_ms` for the delegation, or no fragment in that window, the words are `uncorrelated`; with no input fragment at all
 * on this session, the service gave no transcript. Fragments are kept for the life of the grant, which is the call, at most two hours.
 *
 * The model's speech does not show that Dan's sentence ended: it says "mm-hm" inside it and talks over its start. So a sentence the
 * transcriber began with a capital and did not end, carried on in lower case within a short pause, is taken whole
 * (`liveSentenceStart`): "Do not", "Mm-hm.", "delete it." is one request. For `ask_jarvis`, which gets the words once, the same goes
 * for words that start after `offset_ms` and have arrived by the read ("Slet den", handoff, "ikke"). It never reaches back past a
 * delegation or over words already passed on, so nothing PI was asked is asked again.
 *
 * With the camera or screen shared the model delegates `report_observation` on its own (`createLiveViewReports`). Such a delegation
 * asks nothing, so its `offset_ms` is no turn boundary: an unfinished sentence carries across it, and a later delegation with no
 * words of its own takes what Dan had said up to it (`LIVE_LEFT_WORDS_MS`). This is the one place a tool call's name is read here.
 *
 * Known limits (#2755), where the words stay cut: a delegation between the two halves that is not, or not yet known to be, only a
 * report; a half that the transcriber ended with punctuation or carried on with a capital (a name); a longer pause; a sentence Jarvis
 * talked over to its end, which is left `uncorrelated`; a word delivered after the request was read, which no second dispatch adds;
 * and, for PC control and screen tools, a word after `offset_ms` except where PI is handed the rest (`readOn`). That real Live
 * transcripts are punctuated and capitalised like this is unverified: without capitals nothing is carried, and an answered sentence
 * written without its full stop would be taken again with a lower-case follow-on. After a report, words that the model has answered
 * aloud look like words nobody was given. With no earlier delegation, a reply whose transcript arrives after a later read is still no
 * boundary for it.
 *
 * One of these holds ONE provider session's events: each session counts its timeline from zero, a replaced one can still be sending,
 * and nothing says a delegation id is not reused. The join keeps one per the broker's epoch.
 */
import { readLiveDelegationEvent } from './live-delegation.js';
import { LIVE_TOOL_REPORT_OBSERVATION } from './live-shared-view.js';

export type LiveSpokenWordsRead =
  | { readonly status: 'words'; readonly text: string }
  /** A transcript exists but none of it is attributable to this delegation. */
  | { readonly status: 'uncorrelated' }
  /** All of it was already passed on with another delegation. */
  | { readonly status: 'taken' }
  /** This session has produced no input transcript at all. */
  | { readonly status: 'no_transcript' };

export interface LiveSpokenWords {
  /** Every sideband event of the grant's session, in delivery order. Never throws on an event it does not understand. */
  observe(event: Readonly<Record<string, unknown>>): void;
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
  /**
   * The span of the timeline a delegation's words are taken from, when its `offset_ms` is known: `until` is past `at` only once words
   * that start after it were taken with it.
   */
  window(delegationId: string): { readonly from: number; readonly at: number; readonly until: number } | undefined;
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

/** A report's words are left for a later delegation only while the two are this close on the timeline. */
export const LIVE_LEFT_WORDS_MS = 15_000;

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

/** A longer pause on the timeline ends a sentence even without punctuation. */
export const LIVE_SENTENCE_PAUSE_MS = 2_000;
const ENDS_SENTENCE = /[.!?…]["'”’»)\]]*\s*$/u;
const BEGINS_SENTENCE = /^[\s"'“‘«(-]*\p{Lu}/u;
const CARRIES_ON = /^[\s"'’“‘«(-]*\p{Ll}/u;

/**
 * The first fragment of the sentence that `said` leaves open, and that `next` carries on when given; nothing when it ended or `next`
 * starts something new. Only how the transcriber wrote Dan's own words and their place on the timeline decide.
 */
export function liveSentenceStart(said: readonly LiveFragment[], next?: LiveFragment): LiveFragment | undefined {
  const words = said.filter(fragment => fragment.text.trim()).sort((left, right) => left.start - right.start);
  const runsInto = (earlier: LiveFragment, later: LiveFragment) =>
    !ENDS_SENTENCE.test(earlier.text) && later.start - earlier.end <= LIVE_SENTENCE_PAUSE_MS;
  let index = words.length - 1;
  const last = words[index];
  if (!last || ENDS_SENTENCE.test(last.text) || (next && !(CARRIES_ON.test(next.text) && runsInto(last, next)))) return undefined;
  while (index > 0 && runsInto(words[index - 1]!, words[index]!)) index -= 1;
  return BEGINS_SENTENCE.test(words[index]!.text) ? words[index] : undefined;
}

export function createLiveSpokenWords(): LiveSpokenWords {
  const input: LiveFragment[] = [];
  const output: LiveFragment[] = [];
  // A redelivered input fragment (same words at the same place) is not said twice.
  const taken = new Set<string>();
  // Words passed on, and the delegation that got them.
  const passedOn = new Map<LiveFragment, string>();
  // The first `offset_ms` seen for a delegation stays its offset.
  const offsets = new Map<string, number>();
  const reports = createLiveViewReports();
  const passedElsewhere = (fragment: LiveFragment, delegationId: string) => (passedOn.get(fragment) ?? delegationId) !== delegationId;
  const byStart = (fragments: readonly LiveFragment[]) => [...fragments].sort((left, right) => left.start - right.start);
  const askedAfter = (at: number) => [...offsets].some(([id, offset]) => offset > at && !reports.only(id));
  const wordsIn = (from: number, until: number) => byStart(input.filter(fragment => fragment.text.trim() && fragment.start >= from && fragment.start < until));
  // `reader` is who the words are for: a span found through a report must not be cut by what that reader has already been given.
  const window = (delegationId: string, reader = delegationId): ReturnType<LiveSpokenWords['window']> => {
    const at = offsets.get(delegationId);
    if (at === undefined) return undefined;
    let from = 0;
    let boundary = 0;
    let previous: { readonly id: string; readonly offset: number } | undefined;
    for (const [id, offset] of offsets) {
      if (id === delegationId || offset >= at) continue;
      from = Math.max(from, offset);
      if (!reports.only(id)) boundary = Math.max(boundary, offset);
      if (!previous || offset > previous.offset) previous = { id, offset };
    }
    for (const speech of output) if (speech.end <= at) from = Math.max(from, speech.end);
    // The sentence the model's speech falls inside of is taken from where it began.
    let floor = boundary;
    for (const fragment of input) if (passedElsewhere(fragment, reader)) floor = Math.max(floor, fragment.start + 1);
    const since = wordsIn(floor, at);
    const next = since.find(fragment => fragment.start >= from);
    if (next) from = liveSentenceStart(since.filter(fragment => fragment.start < from), next)?.start ?? from;

    let until = at;
    for (const [fragment, id] of passedOn) if (id === delegationId) until = Math.max(until, fragment.start + 1);

    // Nothing of its own and only a report before it: the report's words, with the rest of that sentence, are still to be passed on.
    if (previous && reports.only(previous.id) && !wordsIn(from, at).length) {
      const left = window(previous.id, reader);
      if (left) {
        const said = wordsIn(left.from, left.until);
        const sameSentence = wordsIn(left.until, at).every(fragment => {
          const carries = !!liveSentenceStart(said, fragment);
          said.push(fragment);
          return carries;
        });
        if (sameSentence && said.length && at - Math.max(...said.map(fragment => fragment.end)) < LIVE_LEFT_WORDS_MS) {
          return { from: left.from, at, until };
        }
      }
    }
    return { from, at, until };
  };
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
  return {
    observe: event => {
      reports.observe(event);
      if (event.type === 'session.input_transcript.delta') {
        const fragment = readLiveFragment(event);
        const key = fragment && `${fragment.start}:${fragment.end}:${fragment.text}`;
        if (!fragment || !key || taken.has(key)) return;
        taken.add(key);
        input.push(fragment);
      } else if (event.type === 'session.output_transcript.delta') {
        const fragment = readLiveFragment(event);
        if (fragment) output.push(fragment);
      } else if (event.type === 'session.delegation.created') {
        const id = record(event.delegation)?.id;
        const offset = millis(event.offset_ms);
        if (typeof id === 'string' && offset !== undefined && !offsets.has(id)) offsets.set(id, offset);
      }
    },
    window,
    read: (delegationId, finish = false) => {
      if (input.length === 0) return { status: 'no_transcript' };
      const span = window(delegationId);
      if (!span) return { status: 'uncorrelated' };
      const until = finish ? finishedAt(delegationId, span) : span.until;
      const spoken = input.filter(fragment => fragment.start >= span.from && fragment.start < until);
      const unused = spoken.filter(fragment => !passedElsewhere(fragment, delegationId));
      const text = unused.map(fragment => fragment.text).join('').trim();
      if (text.length === 0) return { status: unused.length < spoken.length ? 'taken' : 'uncorrelated' };
      for (const fragment of unused) passedOn.set(fragment, delegationId);
      return { status: 'words', text };
    },
    readOn: delegationId => {
      const span = window(delegationId);
      if (!span || askedAfter(span.at)) return undefined;
      let until = Infinity;
      for (const speech of output) if (speech.start >= span.at) until = Math.min(until, speech.start);
      until = Math.max(until, span.until);
      const said = input.filter(fragment => fragment.start >= span.from && fragment.start < until && !passedElsewhere(fragment, delegationId));
      const more = said.filter(fragment => fragment.start >= span.at && !passedOn.has(fragment));
      if (!more.some(fragment => fragment.text.trim())) return undefined;
      for (const fragment of more) passedOn.set(fragment, delegationId);
      return said.map(fragment => fragment.text).join('').trim();
    },
  };
}
