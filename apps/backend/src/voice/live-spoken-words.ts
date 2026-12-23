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
 * START at or after the latest earlier turn boundary and BEFORE the delegation's `offset_ms`, in the delegation's own provider
 * session (each one counts its timeline from zero). A turn boundary is the end of the
 * model's own speech that finished before the delegation, or an earlier delegation's `offset_ms`. A fragment that straddles a
 * boundary, one that starts after the delegation, and one that arrives with an unreadable timeline is not used. Nothing is guessed:
 * with no `offset_ms` for the delegation, or no fragment in that window, the words are `uncorrelated`; with no input fragment at all
 * on this session, the service gave no transcript. Fragments are kept for the life of the grant, which is the call, at most two hours.
 */

export type LiveSpokenWordsRead =
  | { readonly status: 'words'; readonly text: string }
  /** A transcript exists but none of it is attributable to this delegation. */
  | { readonly status: 'uncorrelated' }
  /** This session has produced no input transcript at all. */
  | { readonly status: 'no_transcript' };

export interface LiveSpokenWords {
  /** Every sideband event of the grant, in delivery order, with the provider session it came from. Never throws on an event it does not understand. */
  observe(event: Readonly<Record<string, unknown>>, session?: string): void;
  read(delegationId: string): LiveSpokenWordsRead;
  /** The span of the timeline `read` takes a delegation's words from, and its provider session, when its `offset_ms` is known. */
  window(delegationId: string): { readonly from: number; readonly at: number; readonly session: string } | undefined;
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
  type Heard = LiveFragment & { readonly session: string };
  const input: Heard[] = [];
  const output: Heard[] = [];
  // A redelivered input fragment (same words at the same place) is not said twice.
  const taken = new Set<string>();
  // The first `offset_ms` seen for a delegation stays its offset.
  const offsets = new Map<string, { readonly at: number; readonly session: string }>();
  const window = (delegationId: string) => {
    const handoff = offsets.get(delegationId);
    if (!handoff) return undefined;
    const { at, session } = handoff;
    let from = 0;
    for (const speech of output) if (speech.session === session && speech.end <= at) from = Math.max(from, speech.end);
    for (const [id, other] of offsets) if (id !== delegationId && other.session === session && other.at < at) from = Math.max(from, other.at);
    return { from, at, session };
  };
  return {
    observe: (event, session = '') => {
      if (event.type === 'session.input_transcript.delta') {
        const fragment = readLiveFragment(event);
        const key = fragment && `${session}:${fragment.start}:${fragment.end}:${fragment.text}`;
        if (!fragment || !key || taken.has(key)) return;
        taken.add(key);
        input.push({ ...fragment, session });
      } else if (event.type === 'session.output_transcript.delta') {
        const fragment = readLiveFragment(event);
        if (fragment) output.push({ ...fragment, session });
      } else if (event.type === 'session.delegation.created') {
        const id = record(event.delegation)?.id;
        const at = millis(event.offset_ms);
        if (typeof id === 'string' && at !== undefined && !offsets.has(id)) offsets.set(id, { at, session });
      }
    },
    window,
    read: delegationId => {
      const session = offsets.get(delegationId)?.session;
      const heard = session === undefined ? input : input.filter(fragment => fragment.session === session);
      if (heard.length === 0) return { status: 'no_transcript' };
      const span = window(delegationId);
      if (!span) return { status: 'uncorrelated' };
      const text = heard.filter(fragment => fragment.start >= span.from && fragment.start < span.at).map(fragment => fragment.text).join('').trim();
      return text.length > 0 ? { status: 'words', text } : { status: 'uncorrelated' };
    },
  };
}
