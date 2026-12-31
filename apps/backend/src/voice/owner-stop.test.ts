import { afterEach, describe, expect, it } from 'vitest';
import type { BuildAppOptions } from '../app.js';
import { manualClock } from './live-foundry-fake.testkit.js';
import { LIVE_STOP_CLOSED_MS } from './live-spoken-words.js';
import { closeParityWorlds, createParityWorld, until, type ParityWorld, type VoiceCall } from './parity-world.testkit.js';

/*
 * Dan's "Stop" (#2762) across surfaces, in one real app: a Chat turn, a Voice call, a Live call, a background job and a Factory
 * task, each running work of its own for him, and a new command right after.
 */

afterEach(closeParityWorlds);

async function everythingRunning(pause: 'Paused' | 'PauseRequested' = 'Paused') {
  const stops: string[] = [];
  const clock = manualClock();
  const world = await createParityWorld({
    live: true, liveClock: clock,
    appOptions: {
      taskStore: { list: async ({ state }: { state?: string }) => (state === 'Running'
        ? [{ id: '7', title: 'Fix login', state, startedAt: '2026-01-01T00:00:00.000Z' }] : []) } as unknown as
        NonNullable<BuildAppOptions['taskStore']>,
      taskController: { control: async (id, command) => {
        stops.push(`task ${id} ${command.action}`);
        return { kind: 'ok', task: { state: pause } as never };
      } },
    },
  });
  // The Chat turn is at the model; PI takes one at a time, so the two call lookups wait behind it, all three running.
  world.foundry.enqueue({ steps: [{ hold: 'chat' }, { say: 'Planned.' }] });
  const chat = await world.chat.start('Plan my week.');
  await world.foundry.reached('chat');
  const voice = await world.openVoice({ scope: 'iphone' });
  voice.say('Find the flights.');
  await until(() => world.taps.length === 2, 'the Voice lookup');
  const live = await world.openLive('windows');
  live.say('Add milk to the list.');
  await until(() => world.taps.length === 3, 'the Live lookup');
  await world.app.backgroundJobs.start('image', 'Poster', 2, () => { stops.push('job'); });
  return { world, clock, chat, voice, live, stops };
}

const stoppedChat = async (chat: Awaited<ReturnType<ParityWorld['chat']['start']>>) =>
  expect((await chat.ended).events.find(event => event.name === 'error')?.data).toMatchObject({ code: 'stopped' });
const modelTurns = (world: ParityWorld) => world.foundry.requests.filter(request => request.kind === 'turn').length;
const ENDED = /Interrupted after|Cancelled by owner/u;
/** Long enough for loopback frames to arrive before a check that nothing happened. */
const arrive = () => new Promise<void>(resolve => setTimeout(resolve, 300));
const heard = (voice: VoiceCall, text: string) => until(() => voice.received.some(event =>
  event.type === 'jarvis.voice.input_transcript.completed' && event.transcript === text), `"${text}" heard`);

describe('Dan\'s "Stop" ends his running work on every surface', () => {
  it('said in a Live call, ends the Chat turn, the Voice lookup, the job and the Factory task, and the next commands run', async () => {
    const { world, clock, chat, voice, live, stops } = await everythingRunning();
    live.hear(' Stop.');
    await until(() => { clock.advance(LIVE_STOP_CLOSED_MS); return stops.length === 2; }, 'the Stop');
    await stoppedChat(chat);
    await until(() => voice.commentary().some(line => ENDED.test(line.content)), 'the Voice lookup to end');
    await until(() => live.outputs().length === 1, 'the Live lookup to end');
    expect(live.outputs()[0]!.output).toMatchObject({ interrupted: true });
    expect(stops.sort()).toEqual(['job', 'task 7 pause']);
    expect(modelTurns(world)).toBe(1);
    expect(live.device.state()).toBe('live');

    world.foundry.enqueue({ steps: [{ say: 'Nothing today.' }] }, { steps: [{ say: 'Two meetings.' }] }, { steps: [{ say: 'No mail.' }] });
      expect((await world.chat.turn('What is next?')).events.some(event => event.name === 'done')).toBe(true);
    voice.say('What is my day?');
    await until(() => voice.commentary().some(line => line.content === 'Two meetings.'), 'the next Voice answer');
    live.say('Any new mail?');
    await until(() => live.outputs().some(line => line.output.answer === 'No mail.'), 'the next Live answer');
  }, 90_000);

  it('said in a Voice call, ends the Chat turn, the Live lookup, the job and the Factory task', async () => {
    const { chat, voice, live, stops } = await everythingRunning();
    voice.say('Stop.', { delegate: false });
    await stoppedChat(chat);
    await until(() => live.outputs().length === 1, 'the Live lookup to end');
    await until(() => stops.length === 2, 'the job and the task');
    expect(stops.sort()).toEqual(['job', 'task 7 pause']);
    expect(live.outputs()[0]!.output).toMatchObject({ interrupted: true });
    expect(live.device.state()).toBe('live');
  }, 90_000);

  it('pressed as Stop all in a Live call, is the same command; a targeted stop or "Stop the timer" leaves everything else running', async () => {
    const { world, clock, chat, voice, live, stops } = await everythingRunning();
    live.hear(' Stop the timer.');
    await arrive();
    clock.advance(LIVE_STOP_CLOSED_MS * 10);
    await until(() => voice.received.some(event => event.type === 'jarvis.voice.work.active' && (event.work as unknown[]).length > 0), 'the Voice lookup announced');
    const { work } = voice.received.findLast(event => event.type === 'jarvis.voice.work.active')! as { work: Array<{ callId: string }> };
    voice.stopWork(work[0]!.callId);
    await until(() => voice.received.some(event => event.type === 'jarvis.voice.work.stop.result' && event.status === 'stopped'), 'the targeted stop');
    expect(stops).toEqual([]);
    expect(live.outputs()).toEqual([]);
    expect(world.foundry.cancels).toEqual([]);

    await live.device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
    await stoppedChat(chat);
    await until(() => stops.length === 2, 'the job and the task');
    expect(stops.sort()).toEqual(['job', 'task 7 pause']);
  }, 90_000);

  it('tells once, in the idle call that heard it, what is not confirmed, and later work and stops leave it alone', async () => {
    const { world, chat, voice, live, stops } = await everythingRunning('PauseRequested');
    const idle = await world.openVoice({ scope: 'windows' });
    const notices = () => world.store.messages.filter(message => message.text.startsWith('Your Stop is not confirmed'));
    idle.say('Stop.', { delegate: false });
    await until(() => notices().length === 1, 'the notice');
    expect(notices()).toMatchObject([{ sessionId: idle.sessionId, role: 'jarvis',
      text: 'Your Stop is not confirmed for the Factory task “Fix login”. It may still be running.' }]);
    await stoppedChat(chat);
    await until(() => live.outputs().length === 1, 'the Live lookup to end');
    await until(() => voice.commentary().some(line => ENDED.test(line.content)), 'the Voice lookup to end');
    expect(stops.sort()).toEqual(['job', 'task 7 pause']);

    // The same Stop from a second device right after adds nothing.
    await live.device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
    await until(() => stops.filter(stop => stop === 'task 7 pause').length === 2, 'the second Stop');
    await arrive();
    expect(notices()).toHaveLength(1);

    world.foundry.enqueue({ steps: [{ say: 'Nothing today.' }] });
    expect((await world.chat.turn('What is next?')).events.some(event => event.name === 'done')).toBe(true);
    expect(notices()).toHaveLength(1);
  }, 90_000);

  it('delivered twice by a device, ends nothing that started in between', async () => {
    const world = await createParityWorld({ live: true });
    let stops = 0;
    world.app.ownerWork.add({ stop: () => { stops += 1; return 0; } });
    world.foundry.enqueue({ steps: [{ hold: 'first' }, { say: 'First.' }] }, { steps: [{ hold: 'second' }, { say: 'Second.' }] });
    const live = await world.openLive();
    live.say('First request.');
    await world.foundry.reached('first');
    const requestId = live.device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
    await until(() => live.outputs().length === 1, 'the first to end');
    live.say('Second request.');
    await world.foundry.reached('second');
    live.device.control('jarvis.live.stop', { target: { kind: 'all_work' } }, { requestId });
    await until(() => (live.device.results.get(requestId)?.result as { duplicate?: true } | undefined)?.duplicate === true,
      'the repeat to be answered');
    world.foundry.release('second');
    await until(() => live.outputs().some(line => line.output.answer === 'Second.'), 'the newer request');
    expect(stops).toBe(1);
  }, 90_000);

  it('heard by one call while Jarvis says "stop" in another stops nothing, and says so in that call', async () => {
    const { world, voice, live, stops } = await everythingRunning();
    live.transcript('Just say stop.');
    await until(() => world.app.ownerWork.saysStop(world.app.ownerObjectId), 'Jarvis saying stop');
    voice.say('Stop.', { delegate: false });
    await heard(voice, 'Stop.');
    await until(() => world.store.messages.some(message => message.text.startsWith('I heard “Stop”') &&
      message.sessionId === voice.sessionId), 'the answer');
    await arrive();
    expect(stops).toEqual([]);
    expect(world.foundry.cancels).toEqual([]);
    expect(live.outputs()).toEqual([]);
  }, 90_000);

  it('heard by a Live call right after its own reply says "stop" is answered there, not silently dropped', async () => {
    const { world, clock, live, stops } = await everythingRunning();
    live.transcript('Just say stop.');
    live.hear(' Stop.');
    await until(() => {
      clock.advance(LIVE_STOP_CLOSED_MS);
      return world.store.messages.some(message => message.text.startsWith('I heard “Stop”'));
    }, 'the answer');
    await arrive();
    expect(stops).toEqual([]);
    expect(live.outputs()).toEqual([]);
  }, 90_000);
});
