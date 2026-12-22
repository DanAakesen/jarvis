import type { StopMotion } from '../core/work-context.js';
import { readLiveFragment, type LiveSpokenWords } from './live-spoken-words.js';

export interface LiveMotionCues {
  observe(event: Readonly<Record<string, unknown>>): void;
  /** The scroll when the delegation's words began, or `undefined` when it could not be read. */
  at(delegationId: string): StopMotion | null | undefined;
}

/**
 * Live has no speech-start event at the backend, so the cue is the scroll running as each fragment of Dan's speech first arrived.
 * A stop he said then never ends a scroll that started later.
 */
export function createLiveMotionCues(
  transcript: Pick<LiveSpokenWords, 'window'>,
  scrollNow: () => StopMotion | null | undefined,
): LiveMotionCues {
  const atFragment = new Map<number, StopMotion | null | undefined>();
  return {
    observe: event => {
      if (event.type !== 'session.input_transcript.delta') return;
      const fragment = readLiveFragment(event);
      if (fragment && !atFragment.has(fragment.start)) atFragment.set(fragment.start, scrollNow());
    },
    at: delegationId => {
      const span = transcript.window(delegationId);
      if (!span) return undefined;
      const starts = [...atFragment.keys()].filter(start => start >= span.from && start < span.at);
      return starts.length === 0 ? undefined : atFragment.get(Math.min(...starts));
    },
  };
}
