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
 * "I", or with anything after a comma. For `ask_jarvis`, which gets the words once, the same goes for words that start after
 * `offset_ms` and have arrived by the read ("Slet den", handoff, ", ikke"). It never reaches back past a delegation or over words
 * already passed on, so nothing PI was asked is asked again. A lone "not." or "ikke." that arrives just after a request was passed
 * on is left out of the next delegation's when a new sentence follows it (History keeps it); alone it is that delegation's words.
 * Nothing longer is ever left out.
 *
 * With the camera or screen shared the model delegates `report_observation` on its own (`createLiveViewReports`). Such a delegation
 * asks nothing, so an unfinished sentence carries across its `offset_ms`. This is the one place a tool call's name is read here.
 * A later delegation with no words of its own is NOT given what was said before the report: no event ties an ask to an utterance,
 * and a new request whose transcript is late looks the same.
 *
 * Known limits (#2755), where the words stay cut: a delegation between the two halves that is not, or not yet known to be, only a
 * report; a half that the transcriber ended with a full stop, or carried on with a capital (a name) and no comma before it; a longer
 * pause; a sentence Jarvis talked over to its end, or a report followed by no words before the ask, both left `uncorrelated`; a word
 * delivered after the request was read, which no second dispatch adds; and, for PC control and screen tools, a word after
 * `offset_ms` except where PI is handed the rest (`readOn`). That real Live transcripts are punctuated and capitalised like this is
 * unverified: without a capital or a number at its start nothing is carried, an answered sentence written without its full stop
 * would be taken again with a follow-on in lower case, a number or "I", and any other words that arrive too late for their request
 * stay in front of the next one. With no earlier delegation, a reply whose transcript arrives after a later read is still no
 * boundary for it. Where a typed message was sent is only as late as what had been heard of by then, so words said before it and
 * transcribed after it can lie past that point; only a handed-over answer's acknowledgement places them.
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
  /** All of it was already passed on with another delegation; `by` names those that got it. */
  | { readonly status: 'taken'; readonly by: readonly string[] }
  /** This session has produced no input transcript at all. */
  | { readonly status: 'no_transcript' };

export interface LiveTypedSend {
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
export const ENDS_SENTENCE = /[.!?…]["'”’»)\]]*\s*$/u;
export const BEGINS_SENTENCE = /^[\s"'“‘«(-]*[\p{Lu}\p{N}]/u;
// A comma, a number and the pronoun "I" are no sign of a new sentence.
const CARRIES_ON = /^[\s"'’“‘«(-]*(?:\p{Ll}|\p{N}|[,;:–—]|I(?![\p{L}\p{N}]))/u;
const LEFT_OPEN = /[,;:–—]\s*$/u;
/** Nothing but "not" or "ikke", closed as its own sentence and written as the end of the one before. */
const LONE_NEGATION = /^[\s,;:–—-]*(?:not|ikke)\s*[.!]+\s*$/u;

const runsInto = (earlier: LiveFragment, later: LiveFragment) =>
  !ENDS_SENTENCE.test(earlier.text) && later.start - earlier.end <= LIVE_SENTENCE_PAUSE_MS;
const carriesOn = (earlier: LiveFragment, later: LiveFragment) =>
  runsInto(earlier, later) && (CARRIES_ON.test(later.text) || LEFT_OPEN.test(earlier.text));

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

export function createLiveSpokenWords(): LiveSpokenWords {
  const input: LiveFragment[] = [];
  const output: LiveFragment[] = [];
  // Each typed turn's boundary (a hand-off, or an unanswered message) with the latest place on the timeline heard of by then and,
  // once known, where it starts on it; and how many of them each delegation was first seen after.
  const typed: Array<{ readonly eventId: string | undefined; readonly seen: number; at?: number }> = [];
  const typedBefore = new Map<string, number>();
  // Each typed message still counted as a new turn, with the latest place on the timeline heard of when it was sent.
  const sends = new Set<{ readonly seen: number }>();
  let latest = 0;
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
    for (const { seen } of sends) {
      if (input.some(fragment => fragment.text.trim() && fragment.start >= seen && fragment.start < at)) from = Math.max(from, seen);
    }
    // A typed message is a newer turn: what was said before its answer was handed over is not asked again, however late the
    // transcript comes. Unacknowledged, the hand-off is placed at the latest point heard of when it was made.
    for (const sent of typed.slice(0, typedBefore.get(delegationId))) {
      const placed = sent.at ?? sent.seen;
      if (placed <= at) from = Math.max(from, placed);
    }
    // The sentence the model's speech or a report falls inside of is taken from where it began.
    let floor = boundary;
    for (const fragment of input) if (passedElsewhere(fragment, delegationId)) floor = Math.max(floor, fragment.start + 1);
    const since = byStart(input.filter(fragment => fragment.text.trim() && fragment.start >= floor && fragment.start < at));
    const next = since.find(fragment => fragment.start >= from);
    if (next) from = liveSentenceStart(since.filter(fragment => fragment.start < from), next)?.start ?? from;
    // A lone "ikke." said just after a request was passed on belongs to it, and would turn the next command round. Only that is left
    // out: anything more he said stays.
    const given = byStart([...passedOn.keys()].filter(fragment => passedElsewhere(fragment, delegationId) && fragment.start < at)).at(-1);
    const added = since.filter(fragment => fragment.start >= from);
    const fresh = added.findIndex((fragment, index) => index > 0 && BEGINS_SENTENCE.test(fragment.text));
    if (given && fresh > 0 && added[0]!.start - given.end <= LIVE_SENTENCE_PAUSE_MS
      && LONE_NEGATION.test(added.slice(0, fresh).map(fragment => fragment.text).join(''))) from = added[fresh]!.start;

    let until = at;
    for (const [fragment, id] of passedOn) if (id === delegationId) until = Math.max(until, fragment.start + 1);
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
    typedMessageSent: () => {
      const send = { seen: latest };
      sends.add(send);
      return {
        replayed: () => { sends.delete(send); },
        unanswered: () => { typed.push({ eventId: undefined, seen: send.seen, at: send.seen }); },
      };
    },
    typedAnswerHandedOff: eventId => { typed.push({ eventId, seen: latest }); },
    onlyTypedAnswer: delegationId => {
      const span = window(delegationId);
      if (!span) return false;
      return typed.slice(0, typedBefore.get(delegationId)).some(sent => sent.at === undefined || span.at >= sent.at) &&
        !input.some(fragment => fragment.text.trim() && fragment.start >= span.from && fragment.start < span.at);
    },
    observe: event => {
      reports.observe(event);
      if (event.type === 'session.input_transcript.delta') {
        const fragment = readLiveFragment(event);
        const key = fragment && `${fragment.start}:${fragment.end}:${fragment.text}`;
        if (!fragment || !key || taken.has(key)) return;
        taken.add(key);
        input.push(fragment);
        latest = Math.max(latest, fragment.end);
      } else if (event.type === 'session.output_transcript.delta') {
        const fragment = readLiveFragment(event);
        if (!fragment) return;
        output.push(fragment);
        latest = Math.max(latest, fragment.end);
      } else if (event.type === 'session.delegation.created') {
        const id = record(event.delegation)?.id;
        const offset = millis(event.offset_ms);
        latest = Math.max(latest, offset ?? 0);
        if (typeof id === 'string' && offset !== undefined && !offsets.has(id)) {
          offsets.set(id, offset);
          typedBefore.set(id, typed.length);
        }
      } else if (event.type === 'session.thinking.appended') {
        const sent = typed.find(item => item.eventId !== undefined && item.eventId === event.client_event_id);
        const at = millis(event.start_ms);
        if (sent && at !== undefined) sent.at = at;
        latest = Math.max(latest, at ?? 0);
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
      if (text.length === 0) {
        if (unused.length === spoken.length) return { status: 'uncorrelated' };
        return { status: 'taken', by: [...new Set(spoken.filter(fragment => passedElsewhere(fragment, delegationId)).map(fragment => passedOn.get(fragment)!))] };
      }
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
