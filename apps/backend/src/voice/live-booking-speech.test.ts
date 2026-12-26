import { expect, it } from 'vitest';
import { liveTranscriptQuote } from '../core/conversation-store.js';
import { createLiveBookingSpeech } from './live-booking-speech.js';
import { manualClock } from './live-foundry-fake.testkit.js';
import { createLiveSpokenReplies, LIVE_SPEECH_QUIET_MS, type LiveSpeech } from './live-spoken-replies.js';

function call() {
  const bookings = createLiveBookingSpeech();
  const clock = manualClock();
  const saved: LiveSpeech[] = [];
  const replies = createLiveSpokenReplies({
    clock, bookingState: bookings.snapshot, emit: speech => saved.push(speech), heard: async () => '1',
  });
  let at = 0;
  const say = (delta: string) => {
    replies.observe({ type: 'session.output_transcript.delta', delta, start_ms: at, end_ms: at + 100 });
    at += 100;
  };
  const flush = () => clock.advance(LIVE_SPEECH_QUIET_MS + 1);
  return { bookings, saved, say, flush };
}

for (const previous of [false, true]) for (const complete of [false, true]) {
  it.each(['before', 'between', 'after'] as const)(
    `preserves speech across settlement (previous=${previous}, complete=${complete}, flush=%s)`, flushAt => {
      const { bookings, saved, say, flush } = call();
      if (previous) bookings.incomplete('91');
      say('Before dispatch.');
      flush();
      expect(saved[0]?.source).toBe(previous ? 'live-speech:unverified:91:' : 'live-speech:');
      const settle = bookings.dispatch('103');
      say('Both');
      if (flushAt === 'before') flush();
      if (!complete) bookings.incomplete('103');
      if (flushAt === 'between') flush();
      settle(complete);
      bookings.incomplete('91'); // An older request reaches its answer after the new outcome.
      if (flushAt === 'after') say(' booked.');
      flush();
      say('The suitcase is blue.');
      flush();
      expect(saved).toHaveLength(3);
      expect(saved[1]?.source).toBe('live-speech:unverified:103:pending:');
      expect(saved[2]?.source).toBe(complete ? 'live-speech:ordinary:' : 'live-speech:unverified:103:');
      const quotes = saved.slice(1).flatMap(({ text, source }, i) => liveTranscriptQuote({
        text, id: String(110 + i), sessionId: '4', at: new Date(0), sourceItemId: source + 'a'.repeat(64),
      }));
      expect(quotes.map(q => [q.bookingRequestId, q.text])).toEqual(complete ? [] : [['103', 'The suitcase is blue.']]);
    },
  );
}

it.each([true, false])('keeps overlapping batches separate when the older one finishes first=%s', olderFirst => {
  const { bookings, saved, say, flush } = call();
  const older = bookings.dispatch('9');
  const newer = bookings.dispatch('10');
  say('While both are pending.');
  flush();
  if (olderFirst) older(false);
  else newer(true);
  say('One is still pending.');
  flush();
  if (olderFirst) newer(true);
  else older(false);
  say('After confirmation.');
  flush();
  expect(saved.map(s => s.source)).toEqual([
    'live-speech:unverified:10:pending:', 'live-speech:unverified:10:pending:', 'live-speech:ordinary:',
  ]);
});
