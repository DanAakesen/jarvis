import { describe, expect, it } from 'vitest';
import { createLiveSpokenWords, LIVE_STOP_CLOSED_MS, LIVE_STOP_OPEN_MS } from './live-spoken-words.js';
import { mayEchoStop, spokenStops } from './spoken-stop.js';

describe('a standalone spoken Stop (#2762)', () => {
  it.each([
    'Stop.', 'stop', 'Stop!', 'Okay, stop.', 'Jarvis, stop now.', 'Stop, stop!', 'No, stop.', 'Stop all.', 'Stop everything, please.',
    'Stop all the tasks.', 'Stop nu.', 'Vent, stop lige.', 'Hov, stop.', 'Stop alt.', 'Stop det hele.', 'Nej, stop, tak.', 'Thanks. Stop.',
    'Stop. Check my calendar.', 'Okay, now stop',
  ])('takes %j as Stop', text => {
    expect(spokenStops(text).length).toBeGreaterThan(0);
  });

  it.each([
    // Targeted stops and mentions.
    'Stop the timer.', 'Stop it.', 'Stop that.', 'Stop det.', 'Stop med det.', 'Stop musikken.', 'Stop... the timer.', 'Stop all the timers.',
    'Find the bus stop.', 'Where is the next stop?', 'Stop?', 'Can you stop', 'Non-stop.', 'Stopped.', 'Cancel.',
    // Negations.
    'Don’t stop.', 'Do not stop.', 'Don’t. Stop.', 'Never stop.', 'I don’t want you to stop.', 'Stop ikke.', 'Ikke stop.', 'Stop. Ikke!',
    'Du skal ikke stoppe.', 'Lad være med at stoppe.', 'Lad være med at. Stop.',
    // Quotes.
    'He said "stop".', 'He wrote "wait. Stop. Go."', 'Hun skrev “vent. Stop.”',
  ])('does not take %j as Stop', text => {
    expect(spokenStops(text)).toEqual([]);
  });

  it('reads a negation left unfinished in the turn just before', () => {
    expect(spokenStops('Stop.', 'Don’t.')).toEqual([]);
    expect(spokenStops('Stop.', 'I don’t know.')).toHaveLength(1);
  });

  it.each(['Just say stop.', 'Say “stop” to end.', 'You can say stop all', 'Say stop, and I will.', 'Sig stop det hele.'])(
    'lets %j explain an echo', words => {
      expect(mayEchoStop(words)).toBe(true);
    });

  it.each(['The bus stop is closed.', 'I will stop the timer.', 'The next stop on your route is Valby.', 'Stopped.'])(
    'does not let %j explain an echo', words => {
      expect(mayEchoStop(words)).toBe(false);
    });

  const listen = () => {
    const timers: { fire: () => void; delay: number; live: boolean }[] = [];
    const stops: string[] = [];
    let unclear = 0;
    let now = 0;
    let elsewhere = false;
    const words = createLiveSpokenWords({
      stop: {
        clock: { now: () => now, after: (delay, fire) => { const timer = { fire, delay, live: true }; timers.push(timer); return () => { timer.live = false; }; } },
        onStop: () => stops.push('stop'),
        saidElsewhere: () => elsewhere,
        onUnclear: () => { unclear += 1; },
      },
    });
    const say = (delta: string, start_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 300 });
    const jarvis = (delta: string, start_ms: number) => words.observe({ type: 'session.output_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
    const delegate = (id: string, offset_ms: number) => words.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
    const settle = () => { for (const timer of timers.splice(0)) if (timer.live) timer.fire(); };
    return {
      words, stops, say, jarvis, delegate, settle, waiting: () => timers.filter(timer => timer.live).map(timer => timer.delay),
      unclear: () => unclear,
      advance: (ms: number) => { now += ms; }, hearElsewhere: (saying: boolean) => { elsewhere = saying; },
    };
  };

  it('waits out a sentence that may still go on, a little longer when it is not closed', () => {
    const closed = listen();
    closed.say(' Stop.', 1_000);
    expect(closed.waiting()).toEqual([LIVE_STOP_CLOSED_MS]);
    expect(closed.stops).toEqual([]);
    closed.settle();
    expect(closed.stops).toEqual(['stop']);

    const open = listen();
    open.say(' Stop', 1_000);
    expect(open.waiting()).toEqual([LIVE_STOP_OPEN_MS]);
    open.say(' the timer.', 1_400);
    open.settle();
    expect(open.stops).toEqual([]);
  });

  it.each([
    ['a negation split across fragments', [['Don’t', 1_000], [' stop.', 1_400]]],
    ['a Danish negation split across fragments', [['Du skal ikke', 1_000], [' stop', 2_500]]],
    ['a word the transcriber split', [[' Stop', 1_000], ['ped by.', 1_300]]],
  ] as const)('does not stop on %s', (_name, fragments) => {
    const call = listen();
    for (const [delta, start] of fragments) call.say(delta, start);
    call.settle();
    expect(call.stops).toEqual([]);
  });

  it('stops once for one Stop, whatever is redelivered, and acts at once when a new sentence follows', () => {
    const call = listen();
    call.say(' Stop.', 1_000);
    call.say(' Stop.', 1_000);
    call.say(' Check my calendar.', 1_600);
    expect(call.stops).toEqual(['stop']);
    call.settle();
    call.say(' Stop.', 1_000);
    call.settle();
    expect(call.stops).toEqual(['stop']);
  });

  it('ignores Jarvis saying “stop” heard back, and a Stop older than words already heard', () => {
    const echo = listen();
    echo.jarvis('Just say stop.', 900);
    echo.say(' Stop.', 1_200);
    echo.settle();
    expect(echo.stops).toEqual([]);
    // Inconclusive, so it is answered rather than dropped.
    expect(echo.unclear()).toBe(1);
    echo.say(' Stop.', 10_000);
    echo.settle();
    expect(echo.stops).toEqual(['stop']);
    expect(echo.unclear()).toBe(1);

    const late = listen();
    late.say(' Add milk.', 5_000);
    late.say(' Stop.', 1_000);
    late.settle();
    expect(late.stops).toEqual([]);
    expect(late.unclear()).toBe(0);
  });

  it('never gives a later delegation what was said before the Stop, only what follows it', () => {
    const call = listen();
    call.say(' Delete the old file.', 1_000);
    call.say(' Stop.', 2_000);
    call.settle();
    call.delegate('before', 1_800);
    call.delegate('the-stop', 2_600);
    expect(call.words.read('before')).toEqual({ status: 'stopped' });
    expect(call.words.read('the-stop')).toEqual({ status: 'stopped' });
    call.say(' Check my calendar.', 3_000);
    call.delegate('after', 4_000);
    expect(call.words.read('after')).toEqual({ status: 'words', text: 'Check my calendar.' });
    expect(call.words.readOn('before')).toBeUndefined();
  });

  it('keeps the words that follow Stop in the same fragment', () => {
    const call = listen();
    call.say(' Delete it. Stop. Check my mail.', 1_000);
    expect(call.stops).toEqual(['stop']);
    call.delegate('d', 2_000);
    expect(call.words.read('d')).toEqual({ status: 'words', text: 'Check my mail.' });
  });

  it('ignores Jarvis saying “stop” in another call, and says for a moment when it says it here', () => {
    const call = listen();
    call.hearElsewhere(true);
    call.say(' Stop.', 1_000);
    call.hearElsewhere(false);
    call.settle();
    expect(call.stops).toEqual([]);
    expect(call.words.saysStop()).toBe(false);
    call.jarvis('Just say stop.', 3_000);
    expect(call.words.saysStop()).toBe(true);
    call.advance(10_000);
    expect(call.words.saysStop()).toBe(false);
  });

  it('takes Dan\'s Stop while Jarvis says "bus stop" mid-sentence, also when the rest of the sentence comes separately', () => {
    const call = listen();
    call.jarvis(' The bus stop', 1_000);
    call.jarvis(' is closed.', 1_600);
    call.say(' Stop.', 1_100);
    call.settle();
    expect(call.stops).toEqual(['stop']);
    expect(call.unclear()).toBe(0);
    expect(call.words.saysStop()).toBe(false);
  });

  it('after a Stop all from elsewhere, gives a later delegation nothing Dan had finished saying, and keeps what he is saying', () => {
    const call = listen();
    call.say(' Send the mail.', 1_000);
    call.say(' And check', 2_000);
    call.words.cutHeard();
    call.say(' my calendar.', 2_400);
    call.delegate('d', 3_500);
    expect(call.words.read('d')).toEqual({ status: 'words', text: 'And check my calendar.' });
    expect(call.stops).toEqual([]);
  });

  it('decides a waiting Stop before something newer, and nothing once the call ends', () => {
    const flushed = listen();
    flushed.say(' Stop.', 1_000);
    flushed.words.flushStop();
    expect(flushed.stops).toEqual(['stop']);

    const ended = listen();
    ended.say(' Stop.', 1_000);
    ended.words.end();
    ended.settle();
    ended.say(' Stop.', 5_000);
    ended.settle();
    expect(ended.stops).toEqual([]);
  });
});
