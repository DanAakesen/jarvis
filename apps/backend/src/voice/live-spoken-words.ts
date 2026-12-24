/*
 * Dan's spoken words for one GPT-Live provider call, taken from the provider's own transcript of his audio and from nothing else.
 *
 * In Live the audio goes from the device straight to Foundry and the backend never hears it, so the only record of what Dan said is
 * the `session.input_transcript.delta` fragments on the sideband. This reads them, with the two other events that place them in time
 * (`session.output_transcript.delta`, the model's own speech, and `session.delegation.created`). It never reads a tool call or its
 * `request` argument, which is the model's paraphrase and never Dan's words.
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
 * One of these holds ONE provider session's events: each session counts its timeline from zero, a replaced one can still be sending,
 * and nothing says a delegation id is not reused. The join keeps one per the broker's epoch.
 */

export type LiveSpokenWordsRead =
  | { readonly status: 'words'; readonly text: string }
  /** A transcript exists but none of it is attributable to this delegation. */
  | { readonly status: 'uncorrelated' }
  /** All of it was already passed on with an earlier delegation by `readOn`. */
  | { readonly status: 'taken' }
  /** This session has produced no input transcript at all. */
  | { readonly status: 'no_transcript' };

export interface LiveSpokenWords {
  /** Every sideband event of the grant's session, in delivery order. Never throws on an event it does not understand. */
  observe(event: Readonly<Record<string, unknown>>): void;
  /** A typed message's answer was just written, or queued, to this session's model as append `eventId` (`live-typed-input.ts` T12). */
  typedAnswerHandedOff(eventId: string): void;
  /**
   * Whether a delegation may come from the model reading a typed answer, so nothing it asks for may run: it was first seen after a
   * hand-off, its `offset_ms` is not before that append (as its acknowledgement placed it), and no word in its window arrived after the
   * hand-off. Foundry does not say what caused a delegation, so this also refuses a request Dan had finished saying that Foundry
   * delegates only once the model has the typed answer. It cannot separate older words from newer ones once Dan has spoken again.
   */
  onlyTypedAnswer(delegationId: string): boolean;
  read(delegationId: string): LiveSpokenWordsRead;
  /**
   * `read`'s words together with what Dan has gone on to say until Jarvis next speaks, so a sentence a delegation cut in two can be
   * passed on whole. Nothing when he has said no more, or when a later delegation has it. What is added belongs to this request: no
   * later delegation reads it again.
   */
  readOn(delegationId: string): string | undefined;
  /** The span of the timeline `read` takes a delegation's words from, when its `offset_ms` is known. */
  window(delegationId: string): { readonly from: number; readonly at: number } | undefined;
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
  const output: LiveFragment[] = [];
  // Each typed hand-off with the number of input fragments heard by then and, once acknowledged, where the append starts on the
  // timeline; and how many hand-offs each delegation was first seen after.
  const typed: Array<{ readonly eventId: string; readonly heard: number; at?: number }> = [];
  const typedBefore = new Map<string, number>();
  // A redelivered input fragment (same words at the same place) is not said twice.
  const taken = new Set<string>();
  const passedOn = new Set<LiveFragment>();
  // The first `offset_ms` seen for a delegation stays its offset.
  const offsets = new Map<string, number>();
  const window = (delegationId: string) => {
    const at = offsets.get(delegationId);
    if (at === undefined) return undefined;
    let from = 0;
    for (const speech of output) if (speech.end <= at) from = Math.max(from, speech.end);
    for (const [id, offset] of offsets) if (id !== delegationId && offset < at) from = Math.max(from, offset);
    return { from, at };
  };
  return {
    typedAnswerHandedOff: eventId => { typed.push({ eventId, heard: input.length }); },
    onlyTypedAnswer: delegationId => {
      const span = window(delegationId);
      if (!span) return false;
      const handoff = typed.slice(0, typedBefore.get(delegationId)).reverse().find(sent => sent.at === undefined || span.at >= sent.at);
      return !!handoff && !input.slice(handoff.heard)
        .some(fragment => fragment.text.trim() && fragment.start >= span.from && fragment.start < span.at);
    },
    observe: event => {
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
        if (typeof id === 'string' && offset !== undefined && !offsets.has(id)) {
          offsets.set(id, offset);
          typedBefore.set(id, typed.length);
        }
      } else if (event.type === 'session.thinking.appended') {
        const sent = typed.find(item => item.eventId === event.client_event_id);
        const at = millis(event.start_ms);
        if (sent && at !== undefined) sent.at = at;
      }
    },
    window,
    read: delegationId => {
      if (input.length === 0) return { status: 'no_transcript' };
      const span = window(delegationId);
      if (!span) return { status: 'uncorrelated' };
      const spoken = input.filter(fragment => fragment.start >= span.from && fragment.start < span.at);
      const unused = spoken.filter(fragment => !passedOn.has(fragment));
      const text = unused.map(fragment => fragment.text).join('').trim();
      if (text.length > 0) return { status: 'words', text };
      return { status: unused.length < spoken.length ? 'taken' : 'uncorrelated' };
    },
    readOn: delegationId => {
      const span = window(delegationId);
      if (!span || [...offsets.values()].some(offset => offset > span.at)) return undefined;
      let until = Infinity;
      for (const speech of output) if (speech.start >= span.at) until = Math.min(until, speech.start);
      const said = input.filter(fragment => fragment.start >= span.from && fragment.start < until && !passedOn.has(fragment));
      const more = said.filter(fragment => fragment.start >= span.at);
      if (!more.some(fragment => fragment.text.trim())) return undefined;
      for (const fragment of more) passedOn.add(fragment);
      return said.map(fragment => fragment.text).join('').trim();
    },
  };
}
