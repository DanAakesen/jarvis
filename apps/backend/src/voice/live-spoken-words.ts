/*
 * Dan's spoken words for one GPT-Live provider call, taken from the provider's own transcript of his audio and from nothing else.
 *
 * In Live the audio goes from the device straight to Foundry and the backend never hears it, so the only record of what Dan said is
 * the `session.input_transcript.delta` fragments on the sideband. This reads them, with the two other events that place them in time
 * (`session.output_transcript.delta`, the model's own speech, and `session.delegation.created`). Of a tool call it reads only the
 * name, to know a delegation that reports the shared view; never the `request` argument, which is the model's paraphrase and never
 * Dan's words.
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
 * While Dan shares his camera or screen the model delegates and talks on its own, and neither is a turn of his. A delegation whose
 * calls only report the view is no boundary. Speech that follows such a report, with nothing said by Dan in between, is about the
 * view and not a reply to him. It is a boundary only once Dan has said more, and then at the report, not at the end of the speech.
 */
import { readLiveDelegationEvent } from './live-delegation.js';
import { LIVE_TOOL_REPORT_OBSERVATION } from './live-shared-view.js';

/** A pause this long on the session timeline ends a stretch of speech. */
export const LIVE_SPEECH_GAP_MS = 2_000;

export type LiveSpokenWordsRead =
  | { readonly status: 'words'; readonly text: string }
  /** A transcript exists but none of it is attributable to this delegation. */
  | { readonly status: 'uncorrelated' }
  /** This session has produced no input transcript at all. */
  | { readonly status: 'no_transcript' };

export interface LiveSpokenWords {
  /** Every sideband event of the grant's session, in delivery order. Never throws on an event it does not understand. */
  observe(event: Readonly<Record<string, unknown>>): void;
  read(delegationId: string): LiveSpokenWordsRead;
  /** The span of the timeline `read` takes a delegation's words from, when its `offset_ms` is known. */
  window(delegationId: string): { readonly from: number; readonly at: number } | undefined;
  /** True when every call seen of this delegation only reports what Dan shares, so he handed nothing over with it. */
  reportOnly(delegationId: string): boolean;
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

export function createLiveSpokenWords(): LiveSpokenWords {
  const input: LiveFragment[] = [];
  // `began` is where the stretch of model speech holding the fragment started: a pause, or words of Dan's after it, ends a stretch.
  const output: Array<LiveFragment & { readonly began: number }> = [];
  let began = 0;
  let spokenTo = -Infinity;
  // A redelivered input fragment (same words at the same place) is not said twice.
  const taken = new Set<string>();
  // The first `offset_ms` seen for a delegation stays its offset.
  const offsets = new Map<string, number>();
  // Whether every call seen of a delegation reports the view.
  const reports = new Map<string, boolean>();
  const reportOnly = (delegationId: string) => reports.get(delegationId) === true;
  // The view report that speech starting at `start` is about: the latest delegation before it, with nothing said by Dan since.
  const reportedBefore = (start: number): number | undefined => {
    let id: string | undefined;
    let at = 0;
    for (const [delegationId, offset] of offsets) if (offset <= start && offset >= at) [id, at] = [delegationId, offset];
    if (id === undefined || !reportOnly(id)) return undefined;
    return input.some(word => word.start >= at && word.start < start) ? undefined : at;
  };
  const window = (delegationId: string) => {
    const at = offsets.get(delegationId);
    if (at === undefined) return undefined;
    let from = 0;
    const about = new Map<number, number | undefined>();
    for (const speech of output) {
      if (speech.end > at) continue;
      if (!about.has(speech.began)) about.set(speech.began, reportedBefore(speech.began));
      const report = about.get(speech.began);
      // Talk about the view closes only what Dan said before the report, and only when he has said more since: with nothing
      // said since, what came before it is still what he is asking for.
      if (report === undefined) from = Math.max(from, speech.end);
      else if (input.some(word => word.start >= report && word.start < at)) from = Math.max(from, report);
    }
    for (const [id, offset] of offsets) if (id !== delegationId && offset < at && !reportOnly(id)) from = Math.max(from, offset);
    return { from, at };
  };
  return {
    observe: event => {
      if (event.type === 'session.input_transcript.delta') {
        const fragment = readLiveFragment(event);
        const key = fragment && `${fragment.start}:${fragment.end}:${fragment.text}`;
        if (!fragment || !key || taken.has(key)) return;
        taken.add(key);
        input.push(fragment);
        if (fragment.start >= spokenTo) spokenTo = -Infinity;
      } else if (event.type === 'session.output_transcript.delta') {
        const fragment = readLiveFragment(event);
        if (!fragment) return;
        if (fragment.start - spokenTo >= LIVE_SPEECH_GAP_MS || fragment.start < began) began = fragment.start;
        spokenTo = Math.max(spokenTo, fragment.end);
        output.push({ ...fragment, began });
      } else if (event.type === 'session.delegation.created') {
        const id = record(event.delegation)?.id;
        const offset = millis(event.offset_ms);
        if (typeof id === 'string' && offset !== undefined && !offsets.has(id)) offsets.set(id, offset);
      } else {
        const signal = readLiveDelegationEvent(event);
        if (signal.kind === 'tool_call') {
          reports.set(signal.delegationId, (reports.get(signal.delegationId) ?? true) && signal.call.name === LIVE_TOOL_REPORT_OBSERVATION);
        }
      }
    },
    window,
    reportOnly,
    read: delegationId => {
      if (input.length === 0) return { status: 'no_transcript' };
      const span = window(delegationId);
      if (!span) return { status: 'uncorrelated' };
      const text = input.filter(fragment => fragment.start >= span.from && fragment.start < span.at).map(fragment => fragment.text).join('').trim();
      return text.length > 0 ? { status: 'words', text } : { status: 'uncorrelated' };
    },
  };
}
