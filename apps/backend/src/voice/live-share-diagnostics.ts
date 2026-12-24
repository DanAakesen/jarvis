import { readLiveDelegationEvent, type LiveSideTool } from './live-delegation.js';
import { LIVE_TOOL_REPORT_OBSERVATION, LIVE_TOOL_WATCH_FOR_CHANGE } from './live-shared-view.js';
import { readLiveFragment } from './live-spoken-words.js';
import type { LiveLifecycleEvent, LiveShareSource } from './live-webrtc.js';
import { VOICE_TOOL_ASK_JARVIS } from './tool-contract.js';

/*
 * What one Live call can show about what Dan shares, in order, without recording any of it. One log name, `voice.live_entry.shared_view`,
 * with a `stage` that separates the four things a test of "Jarvis reacts to what I share while I stay silent" has to tell apart:
 *
 *  - `share`       Dan's share of one source began, ended or was withdrawn (the transport's own lifecycle, the same authority the tools use).
 *  - `delegation`  The model started a delegation (`session.delegation.created`), with what Dan had said just before it: `inputFragments`
 *                  (transcript fragments seen since the previous delegation) and `sinceInputMs` (how long on the provider's timeline after
 *                  the last fragment of his). 0 fragments while `sharing` is not `none` is a delegation Dan did not speak for.
 *  - `call`        The backend model called a function tool (`ask_jarvis`, `watch_for_change`, `report_observation`, or `other`).
 *  - `result`      A side tool answered: its fixed `status` and `reason`, never its text. `not_recorded` with `not_sharing` or `stale_scene`
 *                  is a stale observation that was refused.
 *  - `spoke`       The model's first speech fragment after that answer. It is "model speech seen", never what was said or that Dan heard it.
 *  - `overlap`     Dan began talking while the model was talking, shared or not. `ranOnMs` is how long the model's speech went on from
 *                  there until its first break of `OVERLAP_BREAK_MS`, and `spokeMs` how much of Dan's speech fell before that break (a
 *                  short acknowledgement reads small). Speech Dan had already begun when the model started is not counted, through his
 *                  own first such break. Both are places on the provider's transcript timeline, not what Dan's speaker played.
 *                  Written when the session ends, because either side's fragments can arrive late. A missing row is inconclusive and a row
 *                  may be echo; `docs/reference/logs.md` lists the limits.
 *
 * A `call` with no `result` never reached the tool's judgment (Dan's words were unavailable or unattributable, the arguments were
 * invalid, or the call was stopped). A `result` with no `spoke` means no model speech reached the sideband after it. Nothing logged here
 * is a word of Dan's, an observation, a model's text, an id or a watch: only enumerated words, booleans and counts.
 *
 * Transcript fragments can arrive after the delegation they belong to, so `inputFragments` on `call` (counted at that later moment) is
 * the better reading when the two differ. None of this changes what the call does: every step here is observation, and a failure to log
 * is swallowed.
 */

export const LIVE_SHARE_LOG = 'voice.live_entry.shared_view';

// Shorter than `LIVE_SPEECH_GAP_MS`, which would read the model's answer to an interruption as the speech it was interrupted in.
const OVERLAP_BREAK_MS = 500;
const OVERLAP_MAX_FRAGMENTS = 10_000;
const OVERLAP_MAX_ROWS = 50;

type Sharing = 'none' | LiveShareSource | 'both';
interface Span { readonly start: number; end: number }

// Spans that overlap, or sit less than `gap` apart, become one, so a repeated or overlapping fragment counts once. A joined span keeps
// the other fields of the earliest one.
function joined<T extends Span>(spans: readonly T[], gap: number): T[] {
  const result: T[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const last = result.at(-1);
    if (last && span.start < last.end + gap) last.end = Math.max(last.end, span.end);
    else result.push({ ...span });
  }
  return result;
}

const SOURCES: readonly LiveShareSource[] = ['screen', 'camera'];
const KNOWN_TOOLS: ReadonlySet<string> = new Set([VOICE_TOOL_ASK_JARVIS, LIVE_TOOL_WATCH_FOR_CHANGE, LIVE_TOOL_REPORT_OBSERVATION]);
const WORD = /^[a-z][a-z0-9_]{0,39}$/u;

export interface LiveShareDiagnosticsOptions {
  readonly log: { info(fields: Record<string, unknown>, message: string): void };
  /** The host's own clock, in milliseconds. */
  readonly now: () => number;
  /** Whether Dan is sharing this source now. */
  readonly sharing: (source: LiveShareSource) => boolean;
}

export interface LiveShareDiagnostics {
  /** The transport's lifecycle event. Never throws. */
  lifecycle(event: LiveLifecycleEvent): void;
  /**
   * Any event the provider sent on a sideband, with the epoch of the session that sent it. A replaced session's link stays up until
   * its `session.closed` and counts its own timeline, so anything from an epoch that is not the current one is ignored. Never throws.
   */
  provider(event: Readonly<Record<string, unknown>>, epoch: number): void;
  /** The same tool, logging the status of each answer it gives. */
  tool(tool: LiveSideTool, epoch: number): LiveSideTool;
}

const millis = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
const word = (value: unknown): string | undefined => (typeof value === 'string' && WORD.test(value) ? value : undefined);
const source = (value: unknown): LiveShareSource | undefined => (value === 'screen' || value === 'camera' ? value : undefined);
const toolName = (name: string): string => (KNOWN_TOOLS.has(name) ? name : 'other');

export function createLiveShareDiagnostics(options: LiveShareDiagnosticsOptions): LiveShareDiagnostics {
  let epoch: number | undefined;
  let inputFragments = 0;
  let lastInputEnd: number | undefined;
  let answeredAt: { readonly tool: string; readonly at: number } | undefined;
  let modelSpans: Span[] = [];
  let danSpans: (Span & { readonly sharing: Sharing })[] = [];

  const emit = (fields: Record<string, unknown>) => {
    try {
      options.log.info({ ...fields, ...(epoch !== undefined && fields.epoch === undefined ? { epoch } : {}) }, LIVE_SHARE_LOG);
    } catch { /* A diagnostic never changes what the call does. */ }
  };
  const sharingNow = (): Sharing => {
    const now = SOURCES.filter(item => { try { return options.sharing(item); } catch { return false; } });
    return now.length === 2 ? 'both' : now[0] ?? 'none';
  };
  // One pass over both timelines: a long call holds thousands of fragments.
  const reportOverlaps = () => {
    const spoken = joined(danSpans, 0);
    const utterances = joined(spoken, OVERLAP_BREAK_MS);
    let utterance = 0;
    let fragment = 0;
    let rows = 0;
    for (const stretch of joined(modelSpans, OVERLAP_BREAK_MS)) {
      // What Dan was already saying when the model began is not him interrupting it.
      while (utterance < utterances.length && utterances[utterance]!.start <= stretch.start) utterance += 1;
      const onset = utterances[utterance];
      if (!onset || onset.start >= stretch.end) continue;
      while (fragment < spoken.length && spoken[fragment]!.end <= onset.start) fragment += 1;
      let spokeMs = 0;
      for (let next = fragment; next < spoken.length && spoken[next]!.start < stretch.end; next += 1) {
        spokeMs += Math.min(spoken[next]!.end, stretch.end) - spoken[next]!.start;
      }
      emit({ stage: 'overlap', sharing: onset.sharing, ranOnMs: Math.round(stretch.end - onset.start), spokeMs: Math.round(spokeMs) });
      if (++rows === OVERLAP_MAX_ROWS) break;
    }
    modelSpans = [];
    danSpans = [];
  };

  return {
    lifecycle: event => {
      if (event.kind === 'ready') {
        // A new provider session has its own timeline and its own transcript.
        epoch = event.epoch;
        inputFragments = 0;
        lastInputEnd = undefined;
        answeredAt = undefined;
        modelSpans = [];
        danSpans = [];
      } else if (event.kind === 'share') {
        emit({ stage: 'share', epoch: event.epoch, source: event.source, state: event.state });
      } else if (event.kind === 'ended' && event.epoch === epoch) {
        answeredAt = undefined;
        reportOverlaps();
        epoch = undefined;
      }
    },
    provider: (event, from) => {
      try {
        if (from !== epoch) return;
        if (event.type === 'session.input_transcript.delta') {
          inputFragments += 1;
          const end = millis(event.end_ms);
          if (end !== undefined) lastInputEnd = end;
          const fragment = readLiveFragment(event);
          if (fragment && danSpans.length < OVERLAP_MAX_FRAGMENTS) danSpans.push({ start: fragment.start, end: fragment.end, sharing: sharingNow() });
          return;
        }
        if (event.type === 'session.output_transcript.delta') {
          const fragment = readLiveFragment(event);
          if (fragment && modelSpans.length < OVERLAP_MAX_FRAGMENTS) modelSpans.push({ start: fragment.start, end: fragment.end });
          if (answeredAt) {
            emit({ stage: 'spoke', after: answeredAt.tool, ms: Math.max(0, Math.round(options.now() - answeredAt.at)) });
            answeredAt = undefined;
          }
          return;
        }
        const signal = readLiveDelegationEvent(event);
        if (signal.kind === 'delegation') {
          const offset = millis(event.offset_ms);
          emit({
            stage: 'delegation', target: signal.target, sharing: sharingNow(), inputFragments,
            ...(offset !== undefined && lastInputEnd !== undefined ? { sinceInputMs: Math.max(0, Math.round(offset - lastInputEnd)) } : {}),
          });
          inputFragments = 0;
        } else if (signal.kind === 'tool_call') {
          emit({ stage: 'call', tool: toolName(signal.call.name), sharing: sharingNow(), inputFragments });
        }
      } catch { /* A diagnostic never changes what the call does. */ }
    },
    tool: (tool, toolEpoch) => ({
      ...tool,
      run: async input => {
        const output = await tool.run(input);
        const status = word(output.status);
        const reason = word(output.reason);
        const where = source(input.arguments.source);
        const then = input.arguments.then === 'stop_scroll' || input.arguments.then === 'respond' ? input.arguments.then : undefined;
        const watch = typeof input.arguments.watch_id === 'string' && input.arguments.watch_id.trim().length > 0;
        emit({
          stage: 'result', epoch: toolEpoch, tool: toolName(tool.name), ...(where ? { source: where } : {}), ...(then ? { then } : {}), ...(watch ? { watch } : {}),
          ...(status ? { status } : {}), ...(reason ? { reason } : {}),
        });
        answeredAt = { tool: toolName(tool.name), at: options.now() };
        return output;
      },
    }),
  };
}
