import { describe, expect, it } from 'vitest';
import type { StopMotion } from '../core/work-context.js';
import { createLiveSpeechCues } from './live-motion-cues.js';
import { createLiveSpokenWords } from './live-spoken-words.js';

const motion = (motionId: string): StopMotion => ({ workspaceSessionId: 'ws-1', tabId: 'tab-1', motionId });

function rig() {
  const transcript = createLiveSpokenWords();
  let scroll: StopMotion | null | undefined = motion('m1');
  const cues = createLiveSpeechCues(transcript, () => scroll);
  const provider = (event: Record<string, unknown>) => { transcript.observe(event); cues.observe(event); };
  return {
    cues,
    becomes: (next: StopMotion | null | undefined) => { scroll = next; },
    says: (delta: string, start: number) => provider({ type: 'session.input_transcript.delta', delta, start_ms: start, end_ms: start + 100 }),
    delegates: (id: string, offset: number) => provider({ type: 'session.delegation.created', delegation: { id }, offset_ms: offset }),
  };
}

describe('Live motion cues: a stop Dan said never ends a newer scroll', () => {
  it('names the scroll running when his words began, not the one running when the model asks', () => {
    const live = rig();
    live.says('Stop ', 100);
    live.becomes(motion('m2'));
    live.says('scrolling.', 300);
    live.delegates('d1', 900);

    expect(live.cues.at('d1')).toEqual(motion('m1'));
  });

  it('reads each delegation from its own words, so the next stop names the newer scroll', () => {
    const live = rig();
    live.says('Stop.', 100);
    live.delegates('d1', 500);
    live.becomes(motion('m2'));
    live.says('Stop again.', 600);
    live.delegates('d2', 900);

    expect(live.cues.at('d2')).toEqual(motion('m2'));
  });

  it('keeps known-idle distinct from unknown, and offers nothing for a delegation without words', () => {
    const live = rig();
    live.becomes(null);
    live.says('Stop.', 100);
    live.delegates('d1', 500);

    expect(live.cues.at('d1')).toBeNull();
    expect(live.cues.at('never-delegated')).toBeUndefined();
  });
});
