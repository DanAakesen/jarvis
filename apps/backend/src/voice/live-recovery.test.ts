import { afterEach, describe, expect, it } from 'vitest';
import { ownerSessionTokenPrefix } from '../auth/session/token.js';
import { createMemoryCallDatabase } from '../core/call-presence.testkit.js';
import type { CallPresence } from '../core/call-presence.js';
import { connectLiveDevice } from './live-entry-client.testkit.js';
import { LIVE_INTERRUPTED_STARTED } from './live-interrupted.js';
import { closeParityWorlds, createParityWorld, parityOwner, savePressReplies, until, type ParityWorld, type WorldOptions } from './parity-world.testkit.js';
import { VOICE_SUBPROTOCOL } from './relay.js';

/*
 * Dan's recovery after a dropped call (#2910): a tap that goes on in the same conversation, only while no call of his runs, on this
 * process or another. A "crash" drops the process's presence as the database does, without any of its shutdown paths.
 */

afterEach(closeParityWorlds);

const sdp = `${['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel'].join('\r\n')}\r\n`;
const arrive = () => new Promise<void>(resolve => setTimeout(resolve, 300));
const turns = (world: ParityWorld) => world.foundry.requests.filter(request => request.kind === 'turn').length;

/** One backend process over the shared database; `restartOf` shares History with the process before it. */
async function processOn(database: ReturnType<typeof createMemoryCallDatabase>, options: WorldOptions = {}) {
  const own = database.process();
  const world = await createParityWorld({ live: true, continuity: true, ...options,
    appOptions: { callPresence: own.presence, settingsStore: own.settings } });
  return { world, crash: () => own.kill() };
}

/** Dan's offer on a new socket, under that device's first login unless told. */
async function sendOffer(world: ParityWorld, jarvisSessionId: string, scope: 'iphone' | 'windows' = 'iphone', recover = true,
  login: string = scope) {
  const port = (world.app.server.address() as { port: number }).port;
  const device = connectLiveDevice({ port, path: `/voice/live?scope=${scope}`, owner: parityOwner, newId: () => crypto.randomUUID(),
    protocols: [VOICE_SUBPROTOCOL, `jarvis.auth.${ownerSessionTokenPrefix}${login}.session`] });
  await until(() => device.state() === 'entry', 'the entry');
  device.offer(sdp, { resume: jarvisSessionId, ...(recover ? { onlyIfIdle: true as const } : {}) });
  return device;
}

/** The same, resolving with `ready` or the refusal's reason. */
async function offer(...args: Parameters<typeof sendOffer>) {
  const device = await sendOffer(...args);
  await until(() => device.of('jarvis.live.refused').length > 0 || device.of('jarvis.live.ready').length > 0, 'the answer');
  const refused = device.of('jarvis.live.refused')[0];
  return { device, answer: refused ? String(refused.reason) : 'ready',
    ready: device.of('jarvis.live.ready')[0] as { jarvisSessionId: string } | undefined };
}

/** A process whose next idle entry, or a later `alone` proof (`skip` of them pass first), waits until opened. */
function gatedPresence(database: ReturnType<typeof createMemoryCallDatabase>, at: 'entry' | 'alone') {
  const own = database.process();
  const reached = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  let armed = false;
  let skipped = 0;
  const wait = async () => {
    if (!armed) return;
    if (skipped > 0) {
      skipped -= 1;
      return;
    }
    armed = false;
    reached.resolve();
    await open.promise;
  };
  const presence: CallPresence = {
    async enter(owner, onlyIfIdle) {
      if (onlyIfIdle && at === 'entry') await wait();
      const held = await own.presence.enter(owner, onlyIfIdle);
      if (held === 'busy' || at !== 'alone') return held;
      return { release: () => held.release(), alone: async () => { await wait(); return held.alone(); } };
    },
  };
  return { own, presence, reached: reached.promise, open: () => open.resolve(),
    arm: (skip = 0) => { armed = true; skipped = skip; } };
}

/** An iPhone call whose socket dropped, so its conversation is left open for Dan. */
async function dropped(world: ParityWorld) {
  const phone = await world.openLive();
  phone.device.close();
  await arrive();
  return phone.sessionId;
}

describe('a recovery goes on in the same conversation', () => {
  it('after a crash: the same conversation, its completed action told once, nothing run or said again', async () => {
    const database = createMemoryCallDatabase();
    let runs = 0;
    const modules: WorldOptions['modules'] = () => [{ id: 'slow', registerRoutes: async () => {}, tools: [{
      name: 'slow_action', description: 'Cancel the gym booking.',
      inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
      execution: { defaultEffect: 'action' as const },
      execute: async () => { runs += 1; return { status: 'done' }; },
    }] }];
    const host = await processOn(database, { modules });
    host.world.foundry.enqueue({ steps: [{ say: 'Noon.' }] });
    host.world.foundry.enqueue({ steps: [{ mcp: { tool: 'find_tools', args: { query: 'gym' } } },
      { mcp: { tool: 'call_tool', args: { name: 'slow_action', arguments: {} } } }, { hold: 'reply' }, { say: 'Cancelled.' }] });
    const phone = await host.world.openLive();
    phone.say('What time is it?');
    await until(() => phone.outputs().length === 1, 'the earlier answer');
    phone.say('Cancel the gym booking.');
    await host.world.foundry.reached('reply');
    await until(() => host.world.store.toolCalls.length === 1, 'the receipt');
    host.crash();

    const next = await processOn(database, { modules, restartOf: host.world });
    const sessions = next.world.store.sessions.length;
    expect((await offer(next.world, phone.sessionId, 'iphone', false)).answer).toBe('conversation_unavailable');
    const back = await next.world.openLive(phone.sessionId, true);
    expect(back.sessionId).toBe(phone.sessionId);
    expect(back.device.of('jarvis.live.entry')[0]).toMatchObject({ onlyIfIdle: true });
    await arrive();
    expect([next.world.store.sessions.length, runs, turns(next.world)]).toEqual([sessions, 1, 0]);

    next.world.foundry.enqueue({ steps: [{ say: 'It did.' }] });
    back.say('Did that go through?');
    await until(() => turns(next.world) === 1, 'the follow-up');
    expect(next.world.foundry.requests.find(request => request.kind === 'turn')!.text)
      .toContain('Dan (voice): "Cancel the gym booking." [tools already run: slow_action:ok]');
    expect(runs).toBe(1);
    host.world.foundry.release('reply');
  }, 90_000);

  it('after a service stop: the ended conversation is current again, and takes the next spoken and typed turns', async () => {
    const database = createMemoryCallDatabase();
    const host = await processOn(database);
    const phone = await host.world.openLive();
    await host.world.app.close();
    expect(host.world.store.sessions.find(session => session.id === phone.sessionId)?.endedAt).not.toBeNull();

    const next = await processOn(database, { restartOf: host.world });
    savePressReplies(next.world);
    const sessions = next.world.store.sessions.length;
    const back = await next.world.openLive(phone.sessionId, true);
    expect(back.sessionId).toBe(phone.sessionId);
    expect(next.world.store.sessions.find(session => session.id === phone.sessionId)?.endedAt).toBeNull();

    next.world.foundry.enqueue({ steps: [{ say: 'Noon.' }] });
    back.say('What time is it?');
    await until(() => back.outputs().length === 1, 'the looked-up answer');
    next.world.foundry.enqueue({ steps: [{ say: 'Booked.' }] });
    back.device.sendTyped('Book the table.');
    await until(() => next.world.store.messages.some(message => message.text === 'Booked.'), 'the typed answer');
    await arrive();
    expect(next.world.store.messages.filter(message => ['Noon.', 'Booked.'].includes(message.text))
      .map(message => [message.sessionId, message.text])).toEqual([[phone.sessionId, 'Noon.'], [phone.sessionId, 'Booked.']]);
    expect(next.world.store.sessions.length).toBe(sessions);
  }, 90_000);

  it.each(['a dropped call it kept', 'a call it could not register'] as const)(
    'a recovery on a newer server keeps its conversation when the older one stops with %s', async held => {
      const database = createMemoryCallDatabase();
      const own = database.process();
      const older = await createParityWorld({ live: true, continuity: true, appOptions: { settingsStore: own.settings,
        callPresence: { enter: (owner: string, onlyIfIdle: boolean) => held === 'a call it could not register'
          ? Promise.reject(new Error('registration failed')) : own.presence.enter(owner, onlyIfIdle) } } });
      // The older server still holds the call as dropped, or does not yet know it is gone.
      const sessionId = held === 'a dropped call it kept' ? await dropped(older) : (await older.openLive()).sessionId;
      const newer = await processOn(database, { restartOf: older });
      const back = await newer.world.openLive(sessionId, true);
      await older.app.close();
      expect(newer.world.store.sessions.find(session => session.id === sessionId)?.endedAt).toBeNull();

      newer.world.foundry.enqueue({ steps: [{ say: 'Noon.' }] });
      back.say('What time is it?');
      await until(() => newer.world.store.messages.some(message => message.text === 'Noon.'), 'the saved answer');
      expect(newer.world.store.messages.find(message => message.text === 'Noon.')?.sessionId).toBe(sessionId);
    }, 90_000);

  it('a recovery the provider could not serve leaves the conversation recoverable by this and a later process', async () => {
    const database = createMemoryCallDatabase();
    const host = await processOn(database);
    const phone = await host.world.openLive();
    host.crash();
    const second = await processOn(database, { restartOf: host.world });
    second.world.failNextLiveCreate(500);
    expect((await offer(second.world, phone.sessionId)).answer).not.toBe('ready');
    await until(() => database.running() === 0, 'the failed recovery released');
    second.crash();

    const third = await processOn(database, { restartOf: second.world });
    expect((await offer(third.world, phone.sessionId)).answer).toBe('ready');
  }, 90_000);
});

describe('a recovery never takes over', () => {
  it.each(['on the same server', 'after a restart'] as const)(
    'a later login of Dan, as after an expired session, never goes on in it %s', async where => {
      const database = createMemoryCallDatabase();
      const host = await processOn(database);
      const sessionId = await dropped(host.world);
      let world = host.world;
      if (where === 'after a restart') {
        host.crash();
        world = (await processOn(database, { restartOf: host.world })).world;
      }
      for (const recover of [false, true]) {
        expect((await offer(world, sessionId, 'iphone', recover, 'laterphone')).answer).toBe('conversation_unavailable');
      }
      // The login that held it still goes on in it.
      expect((await offer(world, sessionId)).answer).toBe('ready');
    }, 90_000);
  it('a stale phone call another device replaces is not Dan ending it: one idle Start goes on, with what was cut off', async () => {
    const database = createMemoryCallDatabase();
    const host = await processOn(database);
    host.world.foundry.enqueue({ steps: [{ hold: 'pi' }, { say: 'Cancelled.' }] });
    const phone = await host.world.openLive();
    phone.say('Cancel the gym booking.');
    await host.world.foundry.reached('pi');
    phone.transcript('One moment, I am');
    await arrive();
    const sessionId = phone.sessionId;
    // The phone's socket is dead, but the host has not seen it close when Windows starts a call.
    const windows = await host.world.openLive('windows');
    await until(() => host.world.store.messages.filter(message => message.role === 'jarvis').length === 2, 'what was cut off');
    host.world.foundry.release('pi');
    for (const recover of [false, true, false, true]) {
      expect((await offer(host.world, sessionId, 'iphone', recover)).answer).toBe(recover ? 'call_active' : 'conversation_unavailable');
    }
    expect(windows.device.state()).toBe('live');
    await windows.end();
    await until(() => database.running() === 0, 'the other call released');

    const back = await host.world.openLive(sessionId, true);
    expect(back.sessionId).toBe(sessionId);
    await until(() => back.sideband().some(frame => frame.type === 'session.thinking.append'), 'the quiet context');
    await arrive();
    expect(host.world.store.messages.filter(message => message.sessionId === sessionId)
      .map(message => [message.role, message.text, message.interrupted]).sort()).toEqual([
      ['dan', 'Cancel the gym booking.', false],
      ['jarvis', LIVE_INTERRUPTED_STARTED, true],
      ['jarvis', 'One moment, I am', true],
    ].sort());
    expect(turns(host.world)).toBe(1);

    await back.end();
    await arrive();
    expect((await offer(host.world, sessionId)).answer).toBe('conversation_unavailable');
  }, 90_000);
  it.each(['a Windows Live call here', 'a Windows Live call on another process', 'a Windows Realtime call'] as const)(
    'refuses while %s runs, leaves it running, and works once it ended', async which => {
      const database = createMemoryCallDatabase();
      const host = await processOn(database);
      const sessionId = await dropped(host.world);
      const elsewhere = which === 'a Windows Live call on another process'
        ? (await processOn(database, { restartOf: host.world })).world : undefined;
      const other = which === 'a Windows Realtime call' ? await host.world.openVoice({ scope: 'windows' })
        : await host.world.openLive('windows');
      const tried = elsewhere ?? host.world;

      expect((await offer(tried, sessionId)).answer).toBe('call_active');
      await arrive();
      if ('device' in other) expect(other.device.state()).toBe('live');
      else expect(other.received.filter(event => event.type === 'jarvis.voice.error')).toEqual([]);

      await other.end();
      await until(() => database.running() === 0, 'the other call released');
      expect((await offer(tried, sessionId)).answer).toBe('ready');
    }, 90_000);

  it.each(['a Windows Live call', 'a Windows Realtime call'] as const)(
    '%s on this server that could not register is not read as idle', async which => {
      const database = createMemoryCallDatabase();
      const own = database.process();
      let registering = true;
      const world = await createParityWorld({ live: true, continuity: true, appOptions: {
        settingsStore: own.settings,
        callPresence: {
          enter: (owner: string, onlyIfIdle: boolean) => registering || onlyIfIdle
            ? own.presence.enter(owner, onlyIfIdle) : Promise.reject(new Error('registration failed')),
        },
      } });
      const sessionId = await dropped(world);
      await until(() => database.running() === 0, 'the dropped call released');
      registering = false;
      const other = which === 'a Windows Realtime call' ? await world.openVoice({ scope: 'windows' }) : await world.openLive('windows');
      expect([(await offer(world, sessionId)).answer, database.running()]).toEqual(['call_active', 0]);
      await other.end();
      await arrive();
      expect((await offer(world, sessionId)).answer).toBe('ready');
    }, 90_000);

  it('says the conversation is unavailable only once no call runs', async () => {
    const database = createMemoryCallDatabase();
    const host = await processOn(database);
    await dropped(host.world);
    const windows = await host.world.openLive('windows');
    expect((await offer(host.world, '999999')).answer).toBe('call_active');
    await windows.end();
    await until(() => database.running() === 0, 'the other call released');
    expect((await offer(host.world, '999999')).answer).toBe('conversation_unavailable');
  }, 90_000);

  it('a call another process starts while the recovery connects stops the recovery, not the other call', async () => {
    const database = createMemoryCallDatabase();
    const host = await processOn(database);
    const phone = await host.world.openLive();
    host.crash();
    const own = database.process();
    const elsewhere = database.process();
    let intrude = true;
    const next = await createParityWorld({ live: true, continuity: true, restartOf: host.world, appOptions: {
      settingsStore: own.settings,
      callPresence: {
        enter: async (owner: string, onlyIfIdle: boolean) => {
          const held = await own.presence.enter(owner, onlyIfIdle);
          if (onlyIfIdle && intrude && held !== 'busy') await elsewhere.presence.enter(owner, false);
          return held;
        },
      },
    } });
    expect((await offer(next, phone.sessionId)).answer).toBe('call_active');
    await until(() => database.running() === 1, 'the recovery released');
    elsewhere.kill();
    intrude = false;
    expect((await offer(next, phone.sessionId)).answer).toBe('ready');
  }, 90_000);

  it('two recoveries at once on two processes start one call', async () => {
    const database = createMemoryCallDatabase();
    const host = await processOn(database);
    const phone = await host.world.openLive();
    host.crash();
    const first = await processOn(database, { restartOf: host.world });
    const second = await processOn(database, { restartOf: host.world });
    const answers = await Promise.all([offer(first.world, phone.sessionId), offer(second.world, phone.sessionId)]);
    expect(answers.map(result => result.answer).sort()).toEqual(['call_active', 'ready']);
    expect(database.running()).toBe(1);
  }, 90_000);

  it.each([
    ['Dan ended it', 'conversation_unavailable'],
    ['another device kind asks', 'conversation_unavailable'],
    ['running calls cannot be read', 'call_state_unknown'],
  ] as const)('refuses when %s', async (why, reason) => {
    const database = createMemoryCallDatabase();
    const host = await processOn(database);
    const phone = await host.world.openLive();
    if (why === 'Dan ended it') await phone.end();
    else phone.device.close();
    await arrive();
    host.crash();
    const next = await processOn(database, { restartOf: host.world });
    if (why === 'running calls cannot be read') database.state.down = true;
    expect((await offer(next.world, phone.sessionId, why === 'another device kind asks' ? 'windows' : 'iphone')).answer).toBe(reason);
    expect(database.running()).toBe(0);
  }, 90_000);

  it('a host with no database neither advertises nor takes a recovery', async () => {
    const world = await createParityWorld({ live: true });
    const phone = await world.openLive();
    expect(phone.device.of('jarvis.live.entry')[0]).not.toHaveProperty('onlyIfIdle');
    const sessionId = await dropped(world);
    const port = (world.app.server.address() as { port: number }).port;
    const device = connectLiveDevice({ port, path: '/voice/live?scope=iphone', owner: parityOwner, newId: () => crypto.randomUUID(),
      protocols: [VOICE_SUBPROTOCOL, `jarvis.auth.${ownerSessionTokenPrefix}iphone.session`] });
    await until(() => device.state() === 'entry', 'the entry');
    device.offer(sdp, { resume: sessionId, onlyIfIdle: true });
    await until(() => device.closedWith() !== undefined, 'the refusal to close');
    expect(device.of('jarvis.live.ready')).toEqual([]);
  }, 90_000);
});

describe('a return without `onlyIfIdle`, the released phone\'s first ask, never runs beside another call', () => {
  const plain = (world: ParityWorld, sessionId: string) => offer(world, sessionId, 'iphone', false);
  const open = (world: ParityWorld, sessionId: string) => world.store.sessions.find(session => session.id === sessionId)?.endedAt === null;

  /** A kept phone conversation on a host whose next idle proof waits at the gate. */
  async function keptBehindGate(at: 'entry' | 'alone') {
    const database = createMemoryCallDatabase();
    const gate = gatedPresence(database, at);
    const world = await createParityWorld({ live: true, continuity: true,
      appOptions: { callPresence: gate.presence, settingsStore: gate.own.settings } });
    const sessionId = await dropped(world);
    await until(() => database.running() === 0, 'the dropped call released');
    gate.arm();
    return { database, gate, world, sessionId };
  }

  it.each(['a Windows Realtime call here', 'a call on another server'] as const)(
    'is told %s runs, leaves it alone, and goes on in the conversation once it ends', async which => {
      const database = createMemoryCallDatabase();
      const host = await processOn(database);
      const sessionId = await dropped(host.world);
      await until(() => database.running() === 0, 'the dropped call released');
      const voice = which === 'a Windows Realtime call here' ? await host.world.openVoice({ scope: 'windows' }) : undefined;
      const elsewhere = voice ? undefined : await database.process().presence.enter(parityOwner, false);
      const sessions = host.world.store.sessions.length;

      expect((await plain(host.world, sessionId)).answer).toBe('call_active');
      await until(() => database.running() === 1, 'only the other call');
      expect(open(host.world, sessionId)).toBe(true);
      expect(voice?.received.filter(event => event.type === 'jarvis.session.ended' || event.type === 'jarvis.session.failed') ?? [])
        .toEqual([]);

      await voice?.end();
      if (elsewhere !== 'busy') await elsewhere?.release();
      await until(() => database.running() === 0, 'the other call released');
      const back = await plain(host.world, sessionId);
      expect([back.answer, back.ready?.jarvisSessionId, host.world.store.sessions.length, database.running()])
        .toEqual(['ready', sessionId, sessions, 1]);
    }, 90_000);

  it('is refused at the grant when a call starts elsewhere meanwhile, and keeps the conversation', async () => {
    const { database, gate, world, sessionId } = await keptBehindGate('alone');
    const device = await sendOffer(world, sessionId, 'iphone', false);
    await gate.reached;
    const elsewhere = database.process();
    await elsewhere.presence.enter(parityOwner, false);
    gate.open();
    await until(() => device.of('jarvis.live.refused').length > 0, 'the refusal');
    expect(device.of('jarvis.live.refused')[0]).toMatchObject({ reason: 'call_active' });
    expect(device.of('jarvis.live.ready')).toEqual([]);
    await until(() => database.running() === 1, 'only the other call');
    elsewhere.kill();
    expect((await plain(world, sessionId)).answer).toBe('ready');
  }, 90_000);

  it('gives up a conversation a new call here ended while it asked', async () => {
    const { database, gate, world, sessionId } = await keptBehindGate('entry');
    const device = await sendOffer(world, sessionId, 'iphone', false);
    await gate.reached;
    const windows = await world.openLive('windows');
    await windows.end();
    await until(() => database.running() === 0, 'the other call released');
    gate.open();
    await until(() => device.of('jarvis.live.refused').length > 0, 'the refusal');
    expect(device.of('jarvis.live.refused')[0]).toMatchObject({ reason: 'conversation_unavailable' });
    await until(() => database.running() === 0, 'nothing held');
    expect(open(world, sessionId)).toBe(false);
  }, 90_000);

  it('a socket lost while it asks holds nothing, and the next tap goes on', async () => {
    const { database, gate, world, sessionId } = await keptBehindGate('entry');
    const device = await sendOffer(world, sessionId, 'iphone', false);
    await gate.reached;
    device.close();
    await arrive();
    gate.open();
    await arrive();
    expect([database.running(), open(world, sessionId)]).toEqual([0, true]);
    const back = await plain(world, sessionId);
    expect([back.answer, back.ready?.jarvisSessionId, database.running()]).toEqual(['ready', sessionId, 1]);
  }, 90_000);

  it('Dan\'s End while it asks ends the conversation', async () => {
    const { database, gate, world, sessionId } = await keptBehindGate('entry');
    const device = await sendOffer(world, sessionId, 'iphone', false);
    await gate.reached;
    device.end();
    await arrive();
    gate.open();
    await until(() => !open(world, sessionId), 'the conversation ended');
    await until(() => database.running() === 0, 'nothing held');
    expect((await plain(world, sessionId)).answer).toBe('conversation_unavailable');
    expect((await offer(world, sessionId)).answer).toBe('conversation_unavailable');
  }, 90_000);
});

describe('a return to a call still half open replaces it only while it is the sole call', () => {
  const open = (world: ParityWorld, sessionId: string) => world.store.sessions.find(session => session.id === sessionId)?.endedAt === null;

  /** An iPhone call whose network went without the host seeing its socket close, on a host with a shared database. */
  async function halfOpen() {
    const database = createMemoryCallDatabase();
    const gate = gatedPresence(database, 'alone');
    const world = await createParityWorld({ live: true, continuity: true,
      appOptions: { callPresence: gate.presence, settingsStore: gate.own.settings } });
    const phone = await world.openLive();
    await until(() => database.running() === 1, 'the phone registered');
    return { database, gate, world, phone, sessionId: phone.sessionId };
  }

  it.each([
    ['a Windows Realtime call here', false], ['a Windows Realtime call here', true],
    ['a call on another server', false], ['a call on another server', true],
  ] as const)('beside %s is refused and leaves both calls, then replaces alone (onlyIfIdle %s)', async (which, recover) => {
    const { database, world, phone, sessionId } = await halfOpen();
    const voice = which === 'a Windows Realtime call here' ? await world.openVoice({ scope: 'windows' }) : undefined;
    const elsewhere = voice ? undefined : await database.process().presence.enter(parityOwner, false);
    await until(() => database.running() === 2, 'both calls registered');
    const sessions = world.store.sessions.length;

    expect((await offer(world, sessionId, 'iphone', recover)).answer).toBe('call_active');
    expect([phone.device.state(), open(world, sessionId), database.running()]).toEqual(['live', true, 2]);
    expect(voice?.received.filter(event => event.type === 'jarvis.session.ended' || event.type === 'jarvis.session.failed') ?? [])
      .toEqual([]);

    await voice?.end();
    if (elsewhere !== 'busy') await elsewhere?.release();
    await until(() => database.running() === 1, 'only the half-open call');
    const back = await offer(world, sessionId, 'iphone', recover);
    expect([back.answer, back.ready?.jarvisSessionId, world.store.sessions.length]).toEqual(['ready', sessionId, sessions]);
    await until(() => database.running() === 1, 'the old call let go');
    expect(phone.device.of('jarvis.live.ended')[0]).toMatchObject({ reason: 'replaced' });
  }, 90_000);

  it('a call another server starts while it connects stops the return, keeping the conversation', async () => {
    const { database, gate, world, sessionId } = await halfOpen();
    gate.arm(1);
    const device = await sendOffer(world, sessionId, 'iphone', false);
    await gate.reached;
    const elsewhere = database.process();
    await elsewhere.presence.enter(parityOwner, false);
    gate.open();
    await until(() => device.of('jarvis.live.refused').length > 0, 'the refusal');
    expect(device.of('jarvis.live.refused')[0]).toMatchObject({ reason: 'call_active' });
    expect(device.of('jarvis.live.ready')).toEqual([]);
    await until(() => database.running() === 1, 'only the other call');
    elsewhere.kill();
    const back = await offer(world, sessionId, 'iphone', false);
    expect([back.answer, back.ready?.jarvisSessionId, open(world, sessionId)]).toEqual(['ready', sessionId, true]);
  }, 90_000);

  it('a socket seen to close while it asks is returned to as a kept conversation', async () => {
    const { database, gate, world, phone, sessionId } = await halfOpen();
    gate.arm();
    const device = await sendOffer(world, sessionId, 'iphone', false);
    await gate.reached;
    phone.device.close();
    await arrive();
    gate.open();
    await until(() => device.of('jarvis.live.ready').length > 0, 'the return');
    expect(device.of('jarvis.live.ready')[0]).toMatchObject({ jarvisSessionId: sessionId });
    await until(() => database.running() === 1, 'one call');
  }, 90_000);

  it('Dan\'s End while it asks ends the call and its conversation', async () => {
    const { database, gate, world, phone, sessionId } = await halfOpen();
    gate.arm();
    const device = await sendOffer(world, sessionId, 'iphone', false);
    await gate.reached;
    device.end();
    await arrive();
    gate.open();
    await until(() => phone.device.of('jarvis.live.ended').length > 0, 'the old call ended');
    await until(() => !open(world, sessionId) && database.running() === 0, 'the conversation ended');
    expect((await offer(world, sessionId)).answer).toBe('conversation_unavailable');
  }, 90_000);

  it('is refused while running calls cannot be read, and the half-open call stays', async () => {
    const { database, world, phone, sessionId } = await halfOpen();
    database.state.down = true;
    expect((await offer(world, sessionId, 'iphone', false)).answer).toBe('call_state_unknown');
    expect(phone.device.state()).toBe('live');
    database.state.down = false;
    expect((await offer(world, sessionId, 'iphone', false)).answer).toBe('ready');
  }, 90_000);
});
