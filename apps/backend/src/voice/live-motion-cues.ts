import { readLiveFragment, type LiveSpokenWords } from './live-spoken-words.js';

export interface LiveSpeechCues<T> {
  observe(event: Readonly<Record<string, unknown>>): void;
  /** What was so when the delegation's words began, or `undefined` when none of them were heard. */
  at(delegationId: string): T | undefined;
}

/**
 * Live has no speech-start event at the backend, so the cue is what was so as each fragment of Dan's speech first arrived.
 * A stop he said then never ends a scroll that started later, and a command never follows him to a tab he opened after saying it.
 */
export function createLiveSpeechCues<T>(
  transcript: Pick<LiveSpokenWords, 'window'>,
  now: () => T,
): LiveSpeechCues<T> {
  const atFragment = new Map<number, T>();
  return {
    observe: event => {
      if (event.type !== 'session.input_transcript.delta') return;
      const fragment = readLiveFragment(event);
      if (fragment && !atFragment.has(fragment.start)) atFragment.set(fragment.start, now());
    },
    at: delegationId => {
      const span = transcript.window(delegationId);
      if (!span) return undefined;
      const starts = [...atFragment.keys()].filter(start => start >= span.from && start < span.at);
      return starts.length === 0 ? undefined : atFragment.get(Math.min(...starts));
    },
  };
}
