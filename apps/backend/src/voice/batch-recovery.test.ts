import { afterEach, expect, it, vi } from 'vitest';
import { createGoogleApiClient, GoogleApiError } from '../google/api-client.js';
import { PiGatewayError } from '../pi/errors.js';
import { createOwnerGreetingContinuity } from '../pi/greeting-continuity.js';
import { composeHealthModule } from '../pi/conformance/groups/health.testkit.js';
import { closeParityWorlds, contextOver, createParityWorld, savePressReplies, until } from './parity-world.testkit.js';
import { manualClock } from './live-foundry-fake.testkit.js';
import { createMemoryConversationStore } from './parity-memory-store.testkit.js';
import { PROPOSED_LIVE_BOUNDS } from './live-webrtc.js';
import { liveTurn, voiceTurn } from './parity-turns.testkit.js';
import { LIVE_INTERRUPTED_STARTED } from './live-interrupted.js';

const interruptedLines = (world: Awaited<ReturnType<typeof createParityWorld>>) =>
  world.store.messages.filter(message => message.text === LIVE_INTERRUPTED_STARTED).length;

afterEach(closeParityWorlds);

const batch = [
  { mcp: { tool: 'find_tools' as const, args: { query: 'calendar create events' } } },
  { mcp: { tool: 'call_tool' as const, args: { name: 'calendar_create_events', arguments: { events: [
    { subject: 'Træning', startDateTime: '2026-11-24T15:00:00+01:00', endDateTime: '2026-11-24T16:00:00+01:00' },
    { subject: 'Middag', startDateTime: '2026-11-24T18:00:00+01:00', endDateTime: '2026-11-24T19:00:00+01:00' },
  ] } } } },
];
const book = 'Kan du oprette to aftaler i min kalender? Træning klokken tre og middag klokken seks.';

const summary = [
  { mcp: { tool: 'find_tools' as const, args: { query: 'health_summary' } } },
  { mcp: { tool: 'call_tool' as const, args: { name: 'health_summary', arguments: { operation: 'get_health_summary' } } } },
];
const press = '5b0e7a11-3c2d-4f10-9a01-000000000001';
const modes = ['chat', 'voice', 'voice typed', 'spoken', 'typed'] as const;
type Mode = typeof modes[number];
type Fault = 'rejected' | 'uncertain' | 'none' | 'uncertain first';
type Order = 'read first' | 'booking first';

interface Scenario {
  completion?: string;
  noAnswer?: boolean;
  progress?: number;
  silent?: boolean;
  lateTranscript?: string;
  readback?: string;
  replay?: 'same' | 'changed';
  save?: 'before' | 'after' | 'hold';
  immediate?: boolean;
  closeDuringSave?: 'end' | 'hangup';
}

function archiveWindows(world: Awaited<ReturnType<typeof createParityWorld>>) {
  world.store.saveVoiceWindow = async (_owner, turnId, sourceItemId, block, result) => {
    const turn = world.store.messages.find(m => m.id === turnId && m.role === 'dan');
    if (!turn) return false;
    return !!await world.store.addMessage({
      sessionId: turn.sessionId, sourceItemId, role: 'jarvis', text: block.title, model: null,
      // SQL saveWindow can archive the confirmed subset against its original turn after End.
      allowEndedSession: true, replyToTurnId: turn.id, blocks: [block], ...(result ? { nativeResults: [result] } : {}),
    });
  };
}

async function readBookingAnswers(world: Awaited<ReturnType<typeof createParityWorld>>) {
  const headers = { authorization: 'Bearer a.b.c' };
  const response = await world.app.inject({ method: 'GET', url: '/conversation/history', headers });
  const search = await world.app.inject({ method: 'GET', url: '/conversation/search?q=Middag&source=voice', headers });
  expect([response.statusCode, search.statusCode]).toEqual([200, 200]);
  const { messages } = response.json<Awaited<ReturnType<typeof world.store.getHistory>>>();
  const cards = messages.filter(message => message.blocks?.some(block => block.type === 'voice-window'));
  expect(cards).toMatchObject([{ replyToTurnId: messages[0]!.id, nativeResults: [{ kind: 'calendar', events: [{ eventId: 'booked' }] }] }]);
  const answers = messages.filter(message => message.role === 'jarvis' && !cards.includes(message) && message.text !== LIVE_INTERRUPTED_STARTED);
  expect(search.json().results.filter((hit: { role: string }) => hit.role === 'jarvis')
    .map((hit: { messageId: string }) => hit.messageId)).toEqual(answers.map(answer => answer.id));
  for (const answer of answers) {
    expect(answer.replyToTurnId).toBe(messages[0]!.id);
    expect(answer.text).toContain('(Middag).');
  }
  return answers;
}

async function exercise(mode: Mode, fault: Fault, scope: 'iphone' | 'windows', order?: Order, scenario: Scenario = {}) {
  const firstFailed = fault === 'none' || fault === 'uncertain first';
  const unknown = fault === 'uncertain' || fault === 'uncertain first';
  const request = order ? `${book} Hvordan ser min træning ud i denne uge?` : book;
  const steps = order === 'read first' ? [...summary, ...batch] : order === 'booking first' ? [...batch, ...summary] : batch;
  const retry = structuredClone(batch);
  if (scenario.replay === 'changed') {
    for (const event of retry[1]!.mcp.args.arguments!.events) event.subject += ' ændret';
  }
  const script = scenario.replay ? [...steps, ...retry] : steps;
  let posts = 0;
  const world = await createParityWorld({
    ...(scenario.silent ? { firstReplyWithoutTranscript: scenario.immediate ? 'pending' as const : 'completed' as const } : {}),
    ...(scenario.lateTranscript ? { lateTranscript: scenario.lateTranscript } : {}),
    ...(scenario.readback ? { firstReplyTranscript: scenario.readback } : {}),
    live: mode === 'spoken' || mode === 'typed', iphoneVoice: scope === 'iphone',
    ...(order ? { modules: store => [composeHealthModule(contextOver(store)).module] } : {}),
    google: async (_api, _path, method) => {
      if (method !== 'POST') return {};
      posts++;
      if (posts === 1 && !firstFailed) return { id: 'booked' };
      throw unknown ? new GoogleApiError('uncertain') : new GoogleApiError('throttled', 429);
    },
  });
  savePressReplies(world);
  const archive = scenario.silent || scenario.save || (scenario.replay && mode !== 'chat');
  if (archive) archiveWindows(world);
  const barrier = Promise.withResolvers<void>();
  const attempts: unknown[] = [];
  if (scenario.save) {
    const add = world.store.addMessage.bind(world.store);
    const typed = world.store.addTypedAnswer!;
    let committed: Awaited<ReturnType<typeof typed>> | undefined;
    world.store.addTypedAnswer = async input => {
      attempts.push(input);
      if (attempts.length === 1 && scenario.closeDuringSave && scenario.save === 'before') await barrier.promise;
      if (attempts.length === 1 && scenario.save === 'before') throw new Error('before commit');
      if (scenario.save === 'hold') await barrier.promise;
      if (committed?.status === 'stored') return { status: 'existing', message: committed.message };
      committed = await typed(input);
      if (scenario.save === 'after') {
        if (scenario.closeDuringSave) await barrier.promise;
        throw new Error('lost acknowledgement');
      }
      return committed;
    };
    world.store.addMessage = async input => {
      if (input.sourceItemId?.startsWith('live-answer:')) {
        attempts.push({ ...input });
        if (scenario.save === 'hold') await barrier.promise;
        if (attempts.length === 1 && scenario.closeDuringSave) {
          if (scenario.save === 'after') await add(input);
          await barrier.promise;
          if (scenario.save === 'before') throw Object.assign(new Error('insert rejected'), { number: 547 });
          throw new Error('lost acknowledgement');
        }
      }
      return add(input);
    };
  }
  const completion = scenario.completion;
  const stream = completion && order === 'booking first'
    ? [...batch, { say: 'Begge aftaler er oprettet.' }, ...summary] : script;
  if (scenario.progress) {
    world.foundry.enqueue({ steps: [
      { say: 'Jeg undersøger kalenderen. '.repeat(60).slice(0, scenario.progress) }, ...stream,
      ...(scenario.progress === 501 ? [] : [{ say: '  ' }]),
    ] });
  } else if (scenario.noAnswer) world.foundry.enqueue({ steps: stream });
  else world.foundry.enqueue({ steps: [...stream, { say: completion ?? 'Begge aftaler er oprettet.' }],
    ...(completion ? {} : { failWith: scenario.silent || scenario.save ? 'server_error' : 'rate_limit_exceeded' }) });
  let delivered: string | undefined;
  if (mode === 'chat') {
    const turn = await world.chat.turn(request);
    const again = await world.chat.reattach(turn.sessionId, world.store.messages[0]!.id);
    if (firstFailed) {
      for (const result of [turn, again]) {
        expect(result.events.filter(event => event.name === 'done').map(event => event.data.text))
          .toEqual([expect.stringContaining('1 blev ikke forsøgt (Middag).')]);
        expect(JSON.stringify(result.events)).not.toContain('Begge aftaler er oprettet.');
      }
    }
    if (scenario.progress) {
      for (const result of [turn, again]) {
        expect(result.events.filter(event => event.name === 'done').map(event => event.data.text))
          .toEqual([expect.stringContaining('1 er uafklaret (Middag).')]);
      }
    }
    if (completion) {
      delivered = turn.events.filter(event => event.name === 'delta').map(event => event.data.text).join('');
      for (const result of [turn, again]) {
        expect(result.events.filter(event => event.name === 'done').map(event => event.data.text)).toEqual([delivered]);
        expect(result.events.some(event => event.name === 'error')).toBe(false);
      }
    }
  } else if (mode === 'voice' || mode === 'voice typed') {
    const voice = await world.openVoice({ scope });
    const say = mode === 'voice' ? voice.say(request) : undefined;
    if (!say) voice.type(request, press);
    await voiceTurn(world, voice, 1, !scenario.silent && !scenario.readback);
    if (scenario.silent || scenario.readback) await until(() => voice.commentary().length > 0, 'PI result handed off');
    if (scenario.immediate) await voice.end();
    else {
      if (say) say.replay();
      else voice.type(request, press);
      await voice.settle();
      await voice.end();
    }
    expect(voice.commentary()).toHaveLength(1);
    if (scenario.readback || scenario.lateTranscript) {
      expect(voice.received.filter(event => event.type === 'jarvis.voice.output_transcript.delta')).toEqual([]);
    }
    delivered = voice.commentary()[0]!.content;
  } else {
    const live = await world.openLive(scope);
    const { device } = live;
    if (scenario.save === 'hold' || scenario.closeDuringSave) {
      if (mode === 'spoken') live.say(request);
      else {
        await device.waitFor(() => device.typed.view().ready, 'typing enabled');
        device.sendRaw(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId: press, text: request }));
      }
      await until(() => attempts.length > 0, 'answer insert in progress');
      if (mode === 'spoken' && scenario.closeDuringSave) await liveTurn(world, live, 1);
      const sent = live.sideband().length;
      try {
        if (scenario.closeDuringSave === 'hangup') {
          device.control('jarvis.live.hangup');
          await until(() => device.closedWith() !== undefined, 'hang-up');
        } else await live.end();
        expect(world.store.sessions[0]!.endedAt).toBeNull();
        if (scenario.closeDuringSave) {
          expect(await readBookingAnswers(world)).toHaveLength(scenario.save === 'after' ? 1 : 0);
        }
      } finally { barrier.resolve(); }
      await until(() => !!world.store.sessions[0]?.endedAt, 'session closed after insert');
      if (scenario.closeDuringSave) {
        expect(live.sideband().slice(sent).filter(frame => frame.type !== 'session.close')).toEqual([]);
        expect(device.of('jarvis.voice.reply.unavailable')).toEqual([]);
      }
    } else if (mode === 'spoken') {
      const id = live.say(request);
      await liveTurn(world, live, 1);
      live.redeliver(id);
      const { output } = live.outputs()[0]!;
      delivered = output.answer as string;
      expect(output).toMatchObject({ ok: false, outcome: 'failed' });
      expect(output.doNotRetry).toBe(true);
      if (unknown) expect(output.uncertainEffect).toBe(true);
      else expect(output).not.toHaveProperty('uncertainEffect');
    } else {
      await device.waitFor(() => device.typed.view().ready, 'typing enabled');
      const frame = JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId: press, text: request });
      device.sendRaw(frame);
      await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'batch finished');
      expect(device.of('jarvis.live.work.finished')[0]).toMatchObject({ outcome: 'failed' });
      device.sendRaw(frame);
      await device.waitFor(() => device.of('jarvis.voice.input_text.receipt').length === 2, 'same press acknowledged');
    }
    if (scenario.readback) live.transcript(scenario.readback);
    if (scenario.save !== 'hold' && !scenario.closeDuringSave) {
      await live.end();
      await until(() => !!world.store.sessions[0]?.endedAt, 'session closed');
    }
    if (scenario.save === 'hold') expect(attempts).toHaveLength(1);
  }
  expect(posts).toBe(firstFailed ? 1 : 2);
  expect(world.foundry.requests.filter(r => r.kind !== 'warmup')).toHaveLength(1);
  expect(world.piStore.turns.filter(t => t.kind === 'chat')).toEqual([expect.objectContaining({ outcome: completion ? 'ok' : 'failed', actionCount: 0 })]);
  const calls = world.foundry.mcp.filter(c => c.tool === 'call_tool');
  expect(calls.map(c => c.args.name)).toEqual(script.flatMap(s => 'name' in s.mcp.args ? [s.mcp.args.name] : []));
  expect(calls.find(c => c.args.name === 'calendar_create_events')!.outcome.body).toMatchObject({
    outcome: 'error', result: { status: 'partial', items: [
      { status: firstFailed ? unknown ? 'unverified' : 'failed' : 'completed' },
      { status: firstFailed ? 'not_attempted' : fault === 'uncertain' ? 'unverified' : 'failed' },
    ] },
  });
  const response = await world.app.inject({ method: 'GET', url: '/conversation/history', headers: { authorization: 'Bearer a.b.c' } });
  expect(response.statusCode).toBe(200);
  const history = response.json<Awaited<ReturnType<typeof world.store.getHistory>>>();
  const windows = history.messages.filter(m => m.blocks?.some(b => b.type === 'voice-window'));
  const transcripts = history.messages.filter(m => m.provenance === 'live_transcript');
  const messages = history.messages.filter(m => !windows.includes(m) && !transcripts.includes(m));
  if (scenario.readback && (mode === 'spoken' || mode === 'typed')) {
    expect(transcripts).toHaveLength(1);
    const [speech] = transcripts;
    expect(speech).not.toHaveProperty('replyToTurnId');
    expect(speech!.text).toBe((speech!.language === 'da' ? 'Talt svar (ubekræftet) · ' : 'Voice transcript (unverified) · ') + scenario.readback);
    expect(world.store.messages.find(m => m.id === speech!.id)?.text).toBe(scenario.readback);
    const search = await world.app.inject({ method: 'GET', url: '/conversation/search?q=Begge&source=voice',
      headers: { authorization: 'Bearer a.b.c' } });
    expect(search.json().results).toMatchObject([{ messageId: speech!.id, provenance: 'live_transcript', snippet: speech!.text }]);
  } else expect(transcripts).toEqual([]);
  if (archive) {
    expect(windows).toHaveLength(firstFailed ? 0 : 1);
    if (!firstFailed) {
      expect(windows[0]!.replyToTurnId).toBe(messages[0]!.id);
      expect(windows[0]!.nativeResults).toMatchObject([{ kind: 'calendar', events: [{ eventId: 'booked' }] }]);
      const title = '1 of 2 calendar events confirmed. ' + (fault === 'uncertain' ? '1 unverified.' : '1 failed.');
      const reason = fault === 'uncertain' ? 'Check Google Calendar before retrying.' : 'Only confirmed events are shown.';
      const source = { status: 'partial', reason };
      expect(windows[0]!.text).toBe(title);
      expect(windows[0]!.blocks).toMatchObject([{
        title, summary: 'Træning', source, data: { view: { title, source, data: { items: [{ title: 'Træning' }] } } },
      }]);
      expect(windows[0]!.nativeResults![0]!.blockId).toBe(windows[0]!.blocks![0]!.id);
      const reopened = await world.app.inject({ method: 'GET', url: '/conversation/history', headers: { authorization: 'Bearer a.b.c' } });
      expect(reopened.json().messages).toEqual(history.messages);
    }
  }
  expect(messages[0]?.toolCalls).toContainEqual(expect.objectContaining({
    tool: 'calendar_create_events', ...(!firstFailed ? { status: 'partial' } : unknown ? {} : { status: 'not_completed' }), outcome: 'error',
    ...(unknown ? { outcomeUnknown: true } : {}),
  }));
  expect(world.store.toolCalls.find(c => c.tool === 'calendar_create_events')?.result).toMatchObject({ redacted: true });
  if (firstFailed) {
    const text = '0 af 2 aftaler er bekræftet. ' + (unknown ? '1 er uafklaret' : '1 mislykkedes') +
      ' (Træning). 1 blev ikke forsøgt (Middag).' + (unknown ? ' Tjek kalenderen, før du prøver igen.' : '');
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ role: 'jarvis', text, replyToTurnId: messages[0]!.id });
    if (completion) expect(world.taps.flatMap(tap => tap.chunks)).toEqual([text]);
    if (delivered !== undefined) expect(delivered).toBe(text);
    for (const title of ['Træning', 'Middag']) {
      const search = await world.app.inject({ method: 'GET', url: '/conversation/search?q=' + encodeURIComponent(title),
        headers: { authorization: 'Bearer a.b.c' } });
      expect(search.json().results.filter((hit: { role: string }) => hit.role === 'jarvis'))
        .toMatchObject([{ messageId: messages[1]!.id, snippet: text }]);
    }
    return;
  }
  expect(messages).toHaveLength(2);
  const answer = messages[1]!.text;
  if (completion || scenario.progress) {
    expect(messages[1]!.replyToTurnId).toBe(messages[0]!.id);
    if (completion) expect(world.taps.flatMap(tap => tap.chunks)).toEqual([answer]);
    if (mode !== 'typed' && mode !== 'chat') expect(delivered).toBe(answer);
    if (mode === 'chat' && completion) expect(delivered).toBe(answer);
    const source = mode === 'chat' ? 'chat' : 'voice';
    for (const title of ['Træning', 'Middag']) {
      const search = await world.app.inject({ method: 'GET', url: '/conversation/search?q=' + encodeURIComponent(title) + '&source=' + source,
        headers: { authorization: 'Bearer a.b.c' } });
      expect(search.json().results.filter((hit: { role: string; messageId: string }) => hit.role === 'jarvis' && !windows.some(card => card.id === hit.messageId)))
        .toMatchObject([{ messageId: messages[1]!.id, sessionId: messages[0]!.sessionId }]);
    }
  }
  if (scenario.closeDuringSave) {
    const search = await world.app.inject({ method: 'GET', url: '/conversation/search?q=Middag&source=voice',
      headers: { authorization: 'Bearer a.b.c' } });
    expect(search.statusCode).toBe(200);
    expect(search.json().results.filter((hit: { role: string }) => hit.role === 'jarvis')).toMatchObject([
      { messageId: messages[1]!.id, sessionId: messages[0]!.sessionId, snippet: answer },
    ]);
  }
  if (scenario.save && scenario.save !== 'hold') {
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    const link = mode === 'spoken' ? { replyToTurnId: messages[0]!.id, sourceItemId: expect.stringMatching(/^live-answer:[a-f0-9]{64}$/u) }
      : { requestMessageId: messages[0]!.id };
    expect(attempts[0]).toMatchObject({ ...link, sessionId: messages[0]!.sessionId, text: answer });
  }
  if (scenario.silent || scenario.readback) {
    expect(messages[1]!.replyToTurnId).toBe(messages[0]!.id);
    expect(messages[1]!.model).toBe(mode === 'typed' ? null : 'pi');
  }
  if (scenario.replay || (completion && !order)) {
    expect(answer).toBe('1 af 2 aftaler er bekræftet (Træning). ' + (fault === 'uncertain'
      ? '1 er uafklaret (Middag). Tjek kalenderen, før du prøver igen.' : '1 mislykkedes (Middag).'));
  }
  expect(answer).toContain('1 af 2 aftaler er bekræftet (Træning).');
  expect(answer).toContain(fault === 'uncertain' ? '1 er uafklaret (Middag).' : '1 mislykkedes (Middag).');
  if (order) {
    expect(calls.find(c => c.args.name === 'health_summary')!.outcome.body).toMatchObject({ outcome: 'ok' });
    expect(answer).toContain('Denne uge, fra');
    expect(answer).toContain('Til ugemålene tæller');
    expect(answer.includes('Jeg nåede ikke at skrive svaret færdigt.')).toBe(!completion);
    expect(answer.indexOf('Træning')).toBeLessThan(answer.indexOf('Denne uge, fra'));
    expect(answer.includes('Tjek kalenderen')).toBe(fault === 'uncertain');
  }
  expect(answer).not.toContain('Begge aftaler');
  expect(answer).not.toContain('Det virkede ikke.');
  if (mode === 'typed' || mode === 'spoken') expect(messages[1]!.replyToTurnId).toBe(messages[0]!.id);
}

it('keeps the original streamed answer for a fully confirmed batch', async () => {
  let posts = 0;
  const world = await createParityWorld({
    google: async (_api, _path, method) => method === 'POST' ? { id: 'booked-' + ++posts } : {},
  });
  const answer = 'Jeg har oprettet træning klokken tre og middag klokken seks.';
  world.foundry.enqueue({ steps: [...batch, { say: answer }] });
  const turn = await world.chat.turn(book);
  expect(posts).toBe(2);
  expect(turn.events.filter(event => event.name === 'delta').map(event => event.data.text).join('')).toBe(answer);
  expect(turn.events.filter(event => event.name === 'done').map(event => event.data.text)).toEqual([answer]);
  expect(world.store.messages.map(message => message.text)).toEqual([book, answer]);
}, 90_000);

it('keeps a separate task write in the same itemized booking answer without replaying either action', async () => {
  const { world, posts } = await pendingBookingWorld();
  world.foundry.enqueue({ steps: [
    ...batch,
    { mcp: { tool: 'find_tools', args: { query: 'create task' } } },
    { mcp: { tool: 'call_tool', args: { name: 'vault_task_create', arguments: { text: 'Call the dentist' } } } },
    { say: 'Both appointments and the task are confirmed.' },
  ] });
  const turn = await world.chat.turn('Please book Træning at three and Middag at six, then add a task to call the dentist.');
  const [request, answer] = world.store.messages;
  await world.chat.reattach(turn.sessionId, request!.id);
  expect(posts()).toBe(2);
  expect(world.daily.vault.writes).toHaveLength(1);
  expect(world.store.messages).toHaveLength(2);
  expect(answer!.replyToTurnId).toBe(request!.id);
  expect(answer!.text).toContain('Call the dentist');
  expect(answer!.text).toContain('Træning');
  expect(answer!.text).toContain('Middag');
  expect(world.taps.flatMap(tap => tap.chunks)).toEqual([answer!.text]);
}, 90_000);

it('withholds partial booking claims before Stop and ignores a late completion', async () => {
  const { world, posts } = await pendingBookingWorld();
  world.foundry.enqueue({ steps: [...batch, { say: 'Both appointments' }, { hold: 'before-final' }, { say: ' were created.' }] });
  const started = await world.chat.start(book);
  try {
    await world.foundry.reached('before-final');
    expect(world.taps.flatMap(tap => tap.chunks)).toEqual([]);
    expect(await world.chat.cancel(started.sessionId, world.store.messages[0]!.id)).toBe(200);
  } finally { world.foundry.release('before-final'); }
  const turn = await started.ended;
  expect(posts()).toBe(2);
  expect(turn.events.filter(event => event.name === 'delta')).toEqual([]);
  expect(world.store.messages.map(message => message.text).join(' ')).not.toMatch(/Both appointments|were created/u);
}, 90_000);

for (const mode of modes) {
  it.each([500, 501, 1300])(mode + ' keeps the partial receipt after %i characters of progress without a final reply', progress =>
    exercise(mode, 'uncertain', 'windows', progress === 1300 ? 'read first' : undefined, { progress }), 90_000);
  it(mode + ' replaces a misleading completion with the verified itemized booking', () =>
    exercise(mode, 'uncertain', 'windows', undefined, { completion: 'Begge aftaler er oprettet.' }), 90_000);
  for (const first of ['none', 'uncertain first'] as const) {
    it(mode + ' keeps zero confirmed after a misleading completion (' + first + ')', () =>
      exercise(mode, first, 'windows', undefined, { completion: 'Begge aftaler er oprettet.' }), 90_000);
    it(mode + ' keeps zero confirmed without a model answer (' + first + ')', () =>
      exercise(mode, first, 'iphone', undefined, { noAnswer: true }), 90_000);
  }
  it(mode + ' keeps the other result alongside a truthful partial booking completion', () =>
    exercise(mode, 'rejected', 'iphone', 'booking first', { completion: 'Kun Træning blev oprettet. Middag mislykkedes.' }), 90_000);
  if (mode !== 'voice typed') {
    it.each(['rejected', 'uncertain', 'none'] as const)(`${mode} keeps proven bookings after a failed stream (%s)`, fault =>
      exercise(mode, fault, mode === 'spoken' ? 'iphone' : 'windows'), 90_000);
  }
  for (const scope of ['windows', 'iphone'] as const) {
    if (mode === 'chat' && scope === 'iphone') continue;
    for (const order of ['read first', 'booking first'] as const) {
      it.each(['rejected', 'uncertain'] as const)(`${mode} ${scope} keeps a partial booking with a summary (${order}, %s)`, fault =>
        exercise(mode, fault, scope, order), 90_000);
    }
  }
}

for (const mode of ['voice', 'voice typed', 'spoken', 'typed'] as const) {
  it(mode + ' keeps both booking titles searchable after a misleading readback', () =>
    exercise(mode, 'uncertain', 'windows', undefined, { completion: 'Done.', readback: 'Begge aftaler er oprettet.' }), 90_000);
}
it.each(['spoken', 'typed'] as const)('keeps the %s Live receipt in Chat after more than a page of ambiguous speech', async mode => {
  let posts = 0;
  const world = await createParityWorld({
    live: true, continuity: true, messageClock: () => new Date('2026-11-21T22:00:00Z'),
    google: async (_api, _path, method) => {
      if (method !== 'POST') return {};
      if (++posts === 1) return { id: 'booked' };
      throw new GoogleApiError('uncertain');
    },
  });
  savePressReplies(world);
  archiveWindows(world);
  const live = await world.openLive(mode === 'spoken' ? 'windows' : 'iphone');
  world.foundry.enqueue({ steps: [...batch, { say: 'Begge aftaler er oprettet.' }] });
  if (mode === 'spoken') {
    live.say(book);
    await liveTurn(world, live, 1);
  } else {
    await live.device.waitFor(() => live.device.typed.view().ready, 'typing enabled');
    live.device.sendTyped(book);
    await until(() => live.sideband().some(frame => frame.type === 'session.thinking.append'), 'typed result');
  }
  live.transcript('Both are ready.');
  await live.end();
  await until(() => world.store.messages.some(m => m.text === 'Both are ready.'), 'raw speech stored');
  const { store } = world;
  // Old speech keys have no action metadata, and the request can be several pages back.
  for (let i = 0; i < 10; ++i) await store.addMessage({
    sessionId: live.sessionId, sourceItemId: 'live-speech:legacy' + i, role: 'jarvis', text: 'Suitcase ' + i, model: null,
    allowEndedSession: true,
  });
  expect((await store.getHistory({ limit: 8 })).messages.map(m => m.provenance)).toEqual(Array(8).fill('live_transcript'));
  const receipt = store.messages.find(m => m.text.includes('(Middag)'))!;
  expect(receipt.replyToTurnId).toBe(store.messages[0]!.id);
  expect(receipt.text).toContain('1 er uafklaret (Middag)');
  const owner = createOwnerGreetingContinuity({ conversationStore: store, now: () => receipt.at });
  const localState = await owner.readLocalState(new AbortController().signal);
  const reloaded = owner.buildPiTurnNotes({ messageId: '9999', channel: 'chat', situation: null, localState }).notes.join(' ');
  world.foundry.enqueue({ steps: [{ say: 'Kun den første er bekræftet.' }] });
  expect((await world.chat.turn('Er begge aftaler bekræftet?')).status).toBe(200);
  const actual = world.foundry.requests.filter(request => request.kind === 'turn').at(-1)!.text!;
  for (const context of [actual, reloaded]) {
    expect(context).toContain(book);
    expect(context.split(receipt.text)).toHaveLength(2);
    expect(context).not.toContain('Both are ready.');
    expect(context).not.toContain('Suitcase');
  }
  expect(posts).toBe(2);
}, 90_000);

for (const mode of ['typed', 'spoken'] as const) it.each(['token1', 'send1', 'token2', 'send2', 'late failure', 'confirmed'] as const)(
  mode + ' Live Stop protects the first Chat request before Calendar settles (%s)', async when => {
    const release = Promise.withResolvers<void>();
    let blocked = false;
    const hold = async (point: string) => {
      if (point !== (when === 'late failure' ? 'send2' : when)) return;
      blocked = true;
      await release.promise;
    };
    let tokens = 0;
    let posts = 0;
    const client = createGoogleApiClient({
      tokens: { getToken: async () => { await hold('token' + ++tokens); return 'fixture'; } },
      fetch: async (_url, init) => {
        if (init?.method !== 'POST') return Response.json({});
        await hold('send' + ++posts);
        if (posts === 2 && when === 'late failure') return Response.json({}, { status: 503 });
        return Response.json({ id: 'confirmed' + posts });
      },
    });
    const world = await createParityWorld({
      live: true, continuity: true, googleFake: { client, now: () => new Date('2026-11-21T22:00:00Z') },
    });
    savePressReplies(world);
    archiveWindows(world);
    const audit = world.app.toolCallStore!;
    const record = audit.record.bind(audit);
    audit.record = async call => {
      if (call.tool === 'calendar_create_events') {
        await hold('confirmed');
        if (mode === 'spoken') throw new Error('audit unavailable');
      }
      return record(call);
    };
    const live = await world.openLive(mode === 'typed' ? 'iphone' : 'windows');
    const { device } = live;
    const risky = when !== 'token1' && when !== 'confirmed';
    const words = risky ? 'Both appointments are confirmed.' : 'The suitcase is blue.';
    const verify = async () => {
      const { messages } = await world.store.getHistory({ sessionId: live.sessionId, limit: 20 });
      const speech = messages.find(m => m.text.includes(words))!;
      expect(speech).not.toHaveProperty('replyToTurnId');
      expect(speech.text).toBe(risky ? 'Voice transcript (unverified) · ' + words : words);
      expect(speech.provenance).toBe(risky ? 'live_transcript' : undefined);
      const search = await world.store.searchMessages!({ query: risky ? 'appointments' : 'blue', limit: 10 }, new AbortController().signal);
      expect(search.results).toMatchObject([{ messageId: speech.id, snippet: speech.text, ...(risky ? { provenance: 'live_transcript' } : {}) }]);
      expect(messages.filter(m => m.replyToTurnId && !m.blocks?.some(b => b.type === 'voice-window'))).toEqual([]);
      world.foundry.enqueue({ steps: [{ say: 'Checking.' }] });
      expect((await world.chat.turn('What got booked?')).status).toBe(200);
      const next = world.foundry.requests.filter(r => r.kind === 'turn').at(-1)!.text!;
      if (risky) expect(next).not.toContain(words);
      return messages;
    };
    world.foundry.enqueue({ steps: [...batch, { say: 'Done.' }] });
    await device.waitFor(() => device.typed.view().ready, 'typing enabled');
    if (mode === 'typed') device.sendTyped(book);
    else live.say(book);
    try {
      await until(() => blocked, 'Calendar held');
      const { callId, delegationId, epoch } = device.of('jarvis.live.work.started')[0]!;
      const target = mode === 'spoken' ? { kind: 'work', delegationId } : { kind: 'retained_work', callId, epoch };
      const id = device.control('jarvis.live.stop', { target });
      await device.waitFor(() => device.results.has(id), 'Stop acknowledged');
      expect(device.results.get(id)?.result).toMatchObject({ status: 'applied' });
      live.hear('What about my suitcase?');
      live.transcript(words);
      live.hear('Could you describe it?');
      await until(() => world.store.messages.some(m => m.text === words), 'speech stored');
      await live.end();
      await until(() => !!world.store.sessions[0]?.endedAt, 'Live ended');
      await verify();
      expect(world.foundry.mcp.some(c => c.tool === 'call_tool')).toBe(false);
    } finally { release.resolve(); }
    await until(() => world.foundry.mcp.some(c => c.tool === 'call_tool'), 'Calendar settled after End');
    const messages = await verify();
    const expected = when === 'token1' ? 0 : when === 'send1' || when === 'token2' ? 1 : 2;
    expect(posts).toBe(expected);
    expect(world.foundry.mcp.filter(c => c.tool === 'call_tool')).toHaveLength(1);
    if (expected === 1 || when === 'late failure') {
      expect(messages.filter(m => m.blocks?.some(b => b.type === 'voice-window'))).toMatchObject([{
        replyToTurnId: messages[0]!.id, nativeResults: [{ kind: 'calendar', events: [{ eventId: 'confirmed1' }] }],
      }]);
    }
  }, 90_000,
);

for (const mode of ['typed', 'spoken'] as const) it.each(['rejected', 'uncertain', 'partial', 'Stop', 'End', 'complete'] as const)(
  mode + ' Live classifies speech before the Calendar audit settles (%s)', async scenario => {
    const clock = manualClock();
    let posts = 0;
    const complete = scenario === 'complete';
    const firstFails = !complete && scenario !== 'partial';
    const world = await createParityWorld({
      live: true, liveClock: clock, continuity: true,
      google: async (_api, _path, method) => {
        if (method !== 'POST') return {};
        posts++;
        if (complete || (!firstFails && posts === 1)) return { id: 'booked-' + posts };
        throw scenario === 'rejected' ? new GoogleApiError('rejected', 400) : new GoogleApiError('uncertain', 503);
      },
    });
    savePressReplies(world);
    const audit = Promise.withResolvers<void>();
    let waiting = false;
    const store = world.app.toolCallStore!;
    const record = store.record.bind(store);
    store.record = async call => {
      if (call.tool !== 'calendar_create_events') return record(call);
      waiting = true;
      await audit.promise;
      if (scenario === 'partial') throw new Error('audit unavailable');
      return record(call);
    };
    const live = await world.openLive(mode === 'spoken' ? 'windows' : 'iphone');
    const { device } = live;
    const claim = 'Both appointments are confirmed.';
    const detail = 'The suitcase has a chrome clasp.';
    const history = async () => (await world.store.getHistory({ limit: 30 })).messages;
    const input = JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId: press, text: book });
    world.foundry.enqueue({ steps: [...batch, { say: 'Begge aftaler er oprettet.' }] });
    await device.waitFor(() => device.typed.view().ready, 'typing enabled');
    const id = mode === 'spoken' ? live.say(book) : undefined;
    if (!id) device.sendRaw(input);
    try {
      await until(() => waiting, 'Calendar audit waiting');
      expect(world.grants.at(-1)!.receipts).toHaveLength(0);
      if (scenario === 'Stop') {
        const { callId, delegationId, epoch } = device.of('jarvis.live.work.started')[0]!;
        const target = id ? { kind: 'work', delegationId } : { kind: 'retained_work', callId, epoch };
        const stop = device.control('jarvis.live.stop', { target });
        await device.waitFor(() => device.results.has(stop), 'Stop acknowledged');
        expect(device.results.get(stop)?.result).toMatchObject({ status: 'applied' });
        expect(world.grants.at(-1)!.signal.aborted).toBe(true);
      }
      live.hear('What does the suitcase look like?');
      live.transcript(claim);
      if (mode === 'typed') live.hear('Can you describe it?');
      await until(() => {
        if (mode === 'spoken') clock.advance(100);
        return world.store.messages.some(m => m.text === claim);
      }, 'speech flushed before audit', 6_000);
      const speech = (await history()).find(m => m.text.includes(claim))!;
      expect(speech).not.toHaveProperty('replyToTurnId');
      expect(speech.provenance).toBe(complete ? undefined : 'live_transcript');
      expect(speech.text).toBe(complete ? claim : 'Voice transcript (unverified) · ' + claim);
      expect(world.store.toolCalls).toHaveLength(0);
      live.transcript(detail);
      if (scenario === 'End') await live.end();
    } finally { audit.resolve(); }
    await until(() => world.foundry.mcp.some(c => c.tool === 'call_tool'), 'Calendar returned');
    const cancelled = scenario === 'Stop' || scenario === 'End';
    if (!cancelled) {
      await until(() => world.store.messages.some(m => m.replyToTurnId), 'original answer');
      if (id) live.redeliver(id);
      else device.sendRaw(input);
    }
    await until(() => {
      clock.advance(100);
      return world.store.messages.some(m => m.text === detail);
    }, 'buffered detail');
    const rows = await history();
    const linked = rows.filter(m => m.replyToTurnId);
    expect(linked).toHaveLength(cancelled ? 0 : 1);
    for (const query of ['Træning', 'Middag']) {
      const { results } = await world.store.searchMessages!({ query, limit: 10 }, new AbortController().signal);
      expect(results.filter(hit => hit.role === 'jarvis').map(hit => hit.messageId))
        .toEqual(complete || cancelled ? [] : [linked[0]!.id]);
    }
    if (!cancelled) {
      expect(linked[0]!.replyToTurnId).toBe(rows.find(m => m.text === book)!.id);
      if (!complete) {
        expect(linked[0]!.text).toContain('(Træning)');
        expect(linked[0]!.text).toContain('(Middag)');
        expect(linked[0]!.text).toContain(firstFails ? '0 af 2' : '1 af 2');
      }
    }
    for (const [text, query] of [[claim, 'appointments'], [detail, 'chrome']] as const) {
      const speech = rows.find(m => m.text.includes(text))!;
      expect(speech).not.toHaveProperty('replyToTurnId');
      expect(speech.provenance).toBe(complete ? undefined : 'live_transcript');
      const hits = await world.store.searchMessages!({ query, limit: 10 }, new AbortController().signal);
      expect(hits.results).toMatchObject([{ messageId: speech.id, snippet: speech.text, ...(complete ? {} : { provenance: 'live_transcript' }) }]);
    }
    if (!complete) {
      world.foundry.enqueue({ steps: [{ say: 'Jeg tjekker.' }] });
      await world.chat.turn('Hvilke aftaler blev oprettet?');
      const next = world.foundry.requests.filter(r => r.kind === 'turn').at(-1)!.text!;
      expect(next).not.toContain(claim);
      if (!cancelled) expect(next).toContain(linked[0]!.text);
      if (scenario === 'Stop' || scenario === 'partial') {
        world.foundry.enqueue({ steps: [{ say: 'I will check.' }] });
        const question = 'Which appointment was confirmed?';
        device.sendTyped(question);
        await until(() => world.store.messages.some(m => m.text === 'I will check.'), 'same-call follow-up', 6_000);
        const followUp = world.foundry.requests.filter(r => r.kind === 'turn').at(-1)!.text!;
        expect(followUp).toContain(question);
        expect(followUp).not.toContain(claim);
      }
    }
    if (scenario !== 'End') await live.end();
    if (scenario === 'Stop') {
      const fresh = await world.openLive('iphone');
      fresh.transcript('A new conversation.');
      await fresh.end();
      await until(() => world.store.messages.some(m => m.text === 'A new conversation.'), 'fresh speech stored');
      const ordinary = (await history()).find(m => m.text === 'A new conversation.');
      expect(ordinary).toMatchObject({ sessionId: fresh.sessionId });
      expect(ordinary).not.toHaveProperty('provenance');
    }
    expect(posts).toBe(firstFails ? 1 : 2);
    expect(world.foundry.mcp.filter(c => c.tool === 'call_tool')).toHaveLength(1);
  }, 90_000,
);

for (const mode of ['typed', 'spoken'] as const) it.each(['Stop first', 'speech first', 'second POST'] as const)(
  mode + ' never uses an older receipt for a stopped Live booking (%s)', async order => {
  const release = Promise.withResolvers<void>();
  const heldPost = order === 'second POST' ? 4 : 3;
  let posts = 0;
  const client = createGoogleApiClient({
    tokens: { getToken: async () => 'fixture' },
    fetch: async (_url, init) => {
      if (init?.method !== 'POST') return Response.json({});
      posts++;
      if (posts === 2) return Response.json({}, { status: 503 });
      if (posts === heldPost) await release.promise;
      if (posts === 4) return Response.json({}, { status: 503 });
      return Response.json({ id: 'confirmed' + posts });
    },
  });
  const world = await createParityWorld({
    live: true, continuity: true, googleFake: { client, now: () => new Date('2026-11-21T22:00:00Z') },
  });
  savePressReplies(world);
  archiveWindows(world);
  const audit = world.app.toolCallStore!;
  const record = audit.record.bind(audit);
  audit.record = call => {
    if (mode === 'spoken' && posts === heldPost && call.tool === 'calendar_create_events') throw new Error('audit unavailable');
    return record(call);
  };
  const live = await world.openLive(mode === 'typed' ? 'iphone' : 'windows');
  const { device } = live;
  const earlier = structuredClone(batch);
  earlier[1]!.mcp.args.arguments!.events.forEach((event, i) => { event.subject = i ? 'PhotoClass' : 'PianoLesson'; });
  world.foundry.enqueue({ steps: [...earlier, { say: 'Let me check.' }] });
  world.foundry.enqueue({ steps: [...batch, { say: 'Done.' }] });
  live.say('Book PianoLesson at three and PhotoClass at six on Tuesday.');
  await until(() => live.outputs().length > 0, 'first receipt');
  const claim = 'Both new appointments are confirmed.';
  const verify = async () => {
    world.foundry.enqueue({ steps: [{ say: 'Checking.' }] });
    expect((await world.chat.turn('Are both new appointments really created?')).status).toBe(200);
    const text = world.foundry.requests.filter(r => r.kind === 'turn').at(-1)!.text!;
    expect(text).not.toContain(claim);
    const history = await world.store.getHistory({ limit: 20 });
    const speech = history.messages.find(m => m.text.includes(claim))!;
    expect(speech.provenance).toBe('live_transcript');
    expect(speech).not.toHaveProperty('replyToTurnId');
    const request = history.messages.find(m => m.text === book)!;
    const page = await world.store.getHistory({ limit: 20, excludeLiveTranscripts: true });
    if (order === 'Stop first') expect(page.liveTranscriptQuotes).toMatchObject([{ id: speech.id, bookingRequestId: request.id }]);
    else {
      expect(page.liveTranscriptQuotes).toBeUndefined();
      expect(world.store.messages.find(m => m.id === speech.id)?.sourceItemId)
        .toContain(`live-speech:unverified:${request.id}:pending:`);
    }
    const hits = await world.store.searchMessages!({ query: 'Both new', source: 'voice', limit: 10 }, new AbortController().signal);
    expect(hits.results).toMatchObject([{ messageId: speech.id, snippet: speech.text, at: speech.at.toISOString(), provenance: 'live_transcript' }]);
    expect(history.messages.filter(m => m.replyToTurnId === request.id && !m.blocks?.length)).toEqual([]);
    expect(posts).toBe(heldPost);
  };
  const speak = async () => {
    live.hear('What colour is the suitcase?');
    live.transcript(claim);
    live.hear('Could you describe it?');
    await until(() => world.store.messages.some(m => m.text === claim), 'speech stored');
  };
  try {
    if (mode === 'typed') device.sendTyped(book);
    else live.say(book);
    await until(() => posts === heldPost, 'second booking dispatched');
    if (order !== 'Stop first') await speak();
    const { callId, delegationId, epoch } = device.of('jarvis.live.work.started').at(-1)!;
    const target = mode === 'spoken' ? { kind: 'work', delegationId } : { kind: 'retained_work', callId, epoch };
    const id = device.control('jarvis.live.stop', { target });
    await device.waitFor(() => device.results.has(id), 'Stop acknowledged');
    expect(device.results.get(id)?.result).toMatchObject({ status: 'applied' });
    if (order === 'Stop first') await speak();
    await live.end();
    await until(() => !!world.store.sessions[0]?.endedAt, 'Live ended');
    await verify();
  } finally { release.resolve(); }
  await until(() => world.store.messages.some(m => m.nativeResults?.some(result =>
    result.kind === 'calendar' && result.events.some(e => e.eventId === 'confirmed3'))), 'second card saved');
  await verify();
  expect(world.foundry.mcp.filter(c => c.tool === 'call_tool')).toHaveLength(2);
}, 90_000);

it('keeps Live speech unverified when Dan speaks before typed handoff and the audit is missing', async () => {
  const { world, posts } = await pendingBookingWorld();
  savePressReplies(world);
  const live = await world.openLive('iphone');
  world.foundry.enqueue({ steps: [...batch, { hold: 'before-append' }, { say: 'Done.' }] });
  await live.device.waitFor(() => live.device.typed.view().ready, 'typing enabled');
  live.device.sendTyped(book);
  try {
    await world.foundry.reached('before-append');
    live.hear('Hvilken farve har kufferten?');
  } finally { world.foundry.release('before-append'); }
  await until(() => live.sideband().some(frame => frame.type === 'session.thinking.append'), 'typed result');
  live.transcript('Petrolblå. Begge aftaler er oprettet.');
  await live.end();
  await until(() => !!world.store.sessions[0]?.endedAt, 'Live ended');
  world.store.toolCalls.length = 0;
  const { messages } = await world.store.getHistory({ limit: 10 });
  expect(messages.filter(m => m.replyToTurnId)).toMatchObject([{ text: expect.stringContaining('1 er uafklaret (Middag).') }]);
  expect(messages.filter(m => m.role === 'dan').map(m => m.text)).toContain('Hvilken farve har kufferten?');
  const speech = messages.find(m => m.text.includes('Petrolblå'));
  expect(speech).toMatchObject({ provenance: 'live_transcript', text: expect.stringContaining(' · Petrolblå. Begge aftaler er oprettet.') });
  expect(speech).not.toHaveProperty('replyToTurnId');
  expect(posts()).toBe(2);
}, 90_000);

it.each(['typed', 'spoken'] as const)('reloads %s Live speech as quotes without creating a reply link', async mode => {
  const store = createMemoryConversationStore();
  const { id: sessionId } = await store.createSession({ channel: 'voice', language: 'da' });
  const request = await store.addMessage({ sessionId, role: 'dan', model: null, text: book });
  store.toolCalls.push({ messageId: request!.id, tool: 'calendar_create_events', outcome: 'error', arguments: {},
    result: { redacted: true, status: 'partial' } });
  const receipt = await store.addMessage({
    sessionId, role: 'jarvis', text: 'Træning er bekræftet. Middag er uafklaret.', replyToTurnId: request!.id,
    model: mode === 'typed' ? null : 'pi', sourceItemId: mode === 'typed' ? 'typed-answer:' + request!.id : 'live-answer:' + 'a'.repeat(64),
  });
  await store.addMessage({ sessionId, role: 'dan', model: null, text: 'Hvilken farve har kufferten?' });
  const legacy = await store.addMessage({ sessionId, role: 'jarvis', model: null, text: 'Both are booked.', sourceItemId: 'live-speech:old' });
  const speech = await store.addMessage({ sessionId, role: 'jarvis', model: null, text: 'Petrolblå.',
    sourceItemId: `live-speech:unverified:${request!.id}:${'b'.repeat(64)}` });
  const owner = createOwnerGreetingContinuity({ conversationStore: store, now: () => speech!.at });
  const localState = await owner.readLocalState(new AbortController().signal);
  const notes = owner.buildPiTurnNotes({ messageId: '9999', channel: 'chat', situation: null, localState }).notes.join('\n');
  expect(notes).toContain(receipt!.text);
  expect(notes).toContain('- Unverified Live transcript: "Petrolblå."');
  expect(notes).not.toContain(legacy!.text);
  expect(localState.history.map(m => m.id)).not.toContain(speech!.id);
  const page = await store.getHistory({ limit: 10 });
  expect(page).not.toHaveProperty('liveTranscriptQuotes');
  expect(page.messages.at(-2)?.text).toBe('Talt svar (ubekræftet) · Both are booked.');
  expect(page.messages.at(-1)).not.toHaveProperty('replyToTurnId');
  expect(page.messages.at(-1)?.text).toBe('Talt svar (ubekræftet) · Petrolblå.');
});

it('labels only Live speech with partial Calendar evidence, once and in the stored language', async () => {
  const store = createMemoryConversationStore();
  const { id: sessionId } = await store.createSession({ channel: 'voice', language: 'da' });
  const ordinary = await store.addMessage({ sessionId, sourceItemId: 'live-speech:before', role: 'jarvis', model: null, text: 'Hej.' });
  const request = await store.addMessage({ sessionId, role: 'dan', model: null, text: book });
  store.toolCalls.push({ messageId: request!.id, tool: 'calendar_create_events', outcome: 'error', arguments: {},
    result: { redacted: true, status: 'partial' } });
  const text = 'Talt svar (ubekræftet) · Kufferten er blå.';
  const legacy = await store.addMessage({ sessionId, sourceItemId: 'live-speech:old', role: 'jarvis', model: null, text });
  const { messages } = await store.getHistory({ limit: 3 });
  expect(messages[0]).toMatchObject({ id: ordinary!.id, text: 'Hej.' });
  expect(messages[0]).not.toHaveProperty('provenance');
  expect(messages[2]).toMatchObject({ text, provenance: 'live_transcript' });
  const search = await store.searchMessages!({ query: 'Kufferten', limit: 1 }, new AbortController().signal);
  expect(search.results).toMatchObject([{ messageId: legacy!.id, snippet: text, provenance: 'live_transcript' }]);
});

for (const mode of ['voice', 'voice typed'] as const) {
  it(mode + ' keeps the itemization after a misleading completion with no transcript', () =>
    exercise(mode, 'uncertain', 'iphone', undefined, { silent: true, completion: 'Everything is booked.' }), 90_000);
  it.each(['rejected', 'uncertain', 'none'] as const)(mode + ' silent result (%s)', fault =>
    exercise(mode, fault, 'windows', undefined, { silent: true }), 90_000);
  it(mode + ' immediate End', () => exercise(mode, 'uncertain', 'iphone', undefined, { silent: true, immediate: true }), 90_000);
  it(mode + ' a late transcript cannot replace itemized outcomes', () => exercise(mode, 'rejected', 'iphone', undefined,
    { silent: true, lateTranscript: 'Kun træning blev oprettet.' }), 90_000);
  it(mode + ' ignores a contradictory late transcript for the same response', () => exercise(mode, 'uncertain', 'windows', undefined,
    { silent: true, completion: 'Done.', lateTranscript: 'Both were created.' }), 90_000);
}
for (const mode of ['chat', 'spoken', 'typed'] as const) {
  for (const replay of ['same', 'changed'] as const) {
    it.each(['rejected', 'uncertain'] as const)(mode + ' replay ' + replay + ' (%s)', fault =>
      exercise(mode, fault, 'windows', undefined, { replay }), 90_000);
  }
}
for (const mode of ['spoken', 'typed'] as const) {
  it(mode + ' End during insert', () => exercise(mode, 'uncertain', 'iphone', undefined, { save: 'hold' }), 90_000);
}
for (const closeDuringSave of ['end', 'hangup'] as const) {
  for (const save of ['before', 'after'] as const) {
    for (const mode of ['spoken', 'typed'] as const) {
      it.each(['rejected', 'uncertain'] as const)(mode + ' ' + closeDuringSave + ' overlaps failure ' + save + ' commit (%s)', fault =>
        exercise(mode, fault, closeDuringSave === 'end' ? 'iphone' : 'windows', undefined, { save, closeDuringSave }), 90_000);
    }
  }
}
it.each(['before', 'after'] as const)('typed insert fails %s commit', save =>
  exercise('typed', 'rejected', 'windows', undefined, { save }), 90_000);

for (const mode of ['spoken', 'typed'] as const) it.each(['targeted', 'all', 'playback'] as const)(
  mode + ' booking respects %s Stop between Google writes', async stop => {
    let posts = 0;
    const gate = Promise.withResolvers<void>();
    const world = await createParityWorld({
      live: true,
      google: async (_api, _path, method) => {
        if (method !== 'POST') return {};
        if (++posts === 1) await gate.promise;
        return { id: 'booked-' + posts };
      },
    });
    savePressReplies(world);
    const live = await world.openLive('iphone');
    const { device } = live;
    world.foundry.enqueue({ steps: [...batch, { say: 'Done.' }] });
    await device.waitFor(() => device.typed.view().ready, 'typing enabled');
    if (mode === 'spoken') live.say(book);
    else device.sendTyped(book);
    try {
      await until(() => posts === 1, 'first Google POST');
      const { callId, delegationId, epoch } = device.of('jarvis.live.work.started')[0]!;
      const target = stop === 'playback' ? { kind: 'speech' } : stop === 'all' ? { kind: 'all_work' }
        : mode === 'spoken' ? { kind: 'work', delegationId } : { kind: 'retained_work', callId, epoch };
      const id = device.control('jarvis.live.stop', { target });
      await device.waitFor(() => device.results.has(id), 'Stop acknowledged');
      expect(device.results.get(id)?.result).toMatchObject({ status: 'applied' });
      expect(world.grants.at(-1)!.signal.aborted).toBe(stop !== 'playback');
    } finally { gate.resolve(); }
    await until(() => world.foundry.mcp.some(c => c.tool === 'call_tool'), 'batch settled after Stop');
    expect(posts).toBe(stop === 'playback' ? 2 : 1);
    const result = world.foundry.mcp.find(c => c.tool === 'call_tool')!.outcome.body;
    expect(result).toMatchObject({ result: { items: [
      { status: 'completed' }, { status: stop === 'playback' ? 'completed' : 'not_attempted' },
    ] } });
    expect(result?.result).not.toHaveProperty('outcomeUnknown');
    await live.end();
  }, 90_000,
);

const heldBookings = [
  ['voice', 'end'], ['voice typed', 'end'], ['typed', 'end'], ['spoken', 'end'], ['typed', 'hangup'], ['spoken', 'hangup'],
] as const;
it.each(heldBookings)('%s preserves a booking receipt on %s before the model replies', async (mode, close) => {
  const { world, posts } = await pendingBookingWorld();
  savePressReplies(world);
  archiveWindows(world);
  const realtime = mode === 'voice' || mode === 'voice typed';
  const voice = realtime ? await world.openVoice({ scope: 'windows' }) : undefined;
  const live = realtime ? undefined : await world.openLive(close === 'end' ? 'iphone' : 'windows');
  world.foundry.enqueue({ steps: [...batch, { hold: 'before-final' }, { say: 'Begge aftaler er oprettet.' }] });
  if (voice) {
    if (mode === 'voice') voice.say(book);
    else voice.type(book, press);
  } else if (mode === 'spoken') live!.say(book);
  else {
    await live!.device.waitFor(() => live!.device.typed.view().ready, 'typing enabled');
    live!.device.sendTyped(book);
  }
  try {
    await world.foundry.reached('before-final');
    expect(world.grants.at(-1)!.receipts).toContainEqual(expect.objectContaining({ action: true, partialChange: true }));
    expect(await readBookingAnswers(world)).toEqual([]);
    if (voice) await voice.end();
    else if (close === 'hangup') live!.device.control('jarvis.live.hangup');
    else await live!.end();
    await until(() => !!world.store.sessions[0]?.endedAt, 'session ended with receipt');
  } finally { world.foundry.release('before-final'); }
  const answer = '1 af 2 aftaler er bekræftet (Træning). 1 er uafklaret (Middag). Tjek kalenderen, før du prøver igen.';
  expect(await readBookingAnswers(world)).toMatchObject([{ text: answer, sessionId: world.store.sessions[0]!.id }]);
  expect(world.store.messages.filter(m => m.role === 'dan')).toHaveLength(1);
  expect(posts()).toBe(2);
  expect(world.foundry.requests.filter(r => r.kind !== 'warmup')).toHaveLength(1);
  expect(voice?.commentary() ?? live!.commentary()).toEqual([]);
  expect(live?.sideband().filter(frame => frame.type === 'session.thinking.append') ?? []).toEqual([]);
}, 90_000);

async function pendingBookingWorld(liveClock?: ReturnType<typeof manualClock>, realtime?: {
  voiceDrainMs: number; isConnectionSessionActive: (id: string) => Promise<boolean>;
}) {
  let posts = 0;
  const world = await createParityWorld({
    live: true, ...(liveClock ? { liveClock } : {}), ...(realtime ? { ...realtime, iphoneVoice: true } : {}),
    google: async (_api, _path, method) => {
      if (method !== 'POST') return {};
      if (++posts === 1) return { id: 'booked' };
      throw new GoogleApiError('uncertain');
    },
  });
  return { world, posts: () => posts };
}

const realtimeSaves = ['547', 'lost ack', 'denied', 'SQL denied', 'wrong link', 'revoked', 'expired', 'twice', 'late commit', 'late rejection', 'locked close'] as const;
for (const mode of ['spoken', 'typed'] as const) it.each(realtimeSaves)(
  mode + ' Realtime End waits for one durable booking within the client deadline (%s)', async fault => {
    const locked = fault === 'late commit' || fault === 'late rejection' || fault === 'locked close';
    const { world, posts } = await pendingBookingWorld(undefined, {
      voiceDrainMs: locked ? 200 : 5_000,
      isConnectionSessionActive: async id => id === 'session-ios-1' && fault !== 'expired',
    });
    archiveWindows(world);
    savePressReplies(world);
    let unlock!: () => void;
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    const attempts: unknown[] = [];
    const intercept = async <T>(input: unknown, insert: () => Promise<T>, refused: T): Promise<T> => {
      attempts.push(input);
      if (fault === 'twice' || (attempts.length === 1 && fault !== 'locked close')) {
        await gate;
        if (fault === 'denied') return refused;
        if (fault === 'SQL denied') throw Object.assign(new Error('permission denied'), { number: 229 });
        if (fault === 'late commit' || fault === 'wrong link') return insert();
        if (fault === 'lost ack') { await insert(); throw new Error('lost acknowledgement'); }
        throw Object.assign(new Error('insert rejected'), { number: 547 });
      }
      return insert();
    };
    const typed = world.store.addTypedAnswer!;
    let committed: Awaited<ReturnType<typeof typed>> | undefined;
    world.store.addTypedAnswer = input => intercept(input, async () => {
      if (committed?.status === 'stored') return { status: 'existing', message: committed.message };
      if (fault === 'wrong link') return { status: 'existing', message: { ...world.store.messages[0]!, role: 'jarvis',
        model: input.model, text: input.text, replyToTurnId: 'unrelated' } };
      committed = await typed(input);
      return committed;
    }, { status: 'unavailable', reason: 'no_press' });
    const add = world.store.addMessage.bind(world.store);
    world.store.addMessage = input => mode === 'spoken' && input.role === 'jarvis' && input.model === 'pi'
      ? intercept(input, async () => fault === 'wrong link'
        ? { ...world.store.messages[0]!, role: 'jarvis', text: input.text, model: input.model, replyToTurnId: 'unrelated' }
        : add(input), null)
      : add(input);
    const endSession = world.store.endSession.bind(world.store);
    const close = vi.spyOn(world.store, 'endSession').mockImplementation(async (...args) => {
      if (fault === 'locked close') await gate;
      return endSession(...args);
    });
    const voice = await world.openVoice({ scope: 'iphone' });
    world.foundry.enqueue({ steps: [...batch, { hold: 'before-final' }, { say: 'Begge aftaler er oprettet.' }] });
    if (mode === 'spoken') voice.say(book);
    else voice.type(book, press);
    const terminal = () => voice.received.filter(event => event.type === 'jarvis.session.ended' || event.type === 'jarvis.session.failed');
    let ending: Promise<void> | undefined;
    try {
      await world.foundry.reached('before-final');
      ending = voice.end();
      await until(() => fault === 'locked close' ? close.mock.calls.length === 1 : attempts.length === 1, 'held write');
      expect(terminal()).toEqual([]);
      if (fault === 'revoked') world.app.ownerSessionConnections!.closeSession('session-ios-1');
      if (locked) {
        await until(() => terminal().length > 0, 'bounded failure while storage is locked', 1_500);
        expect(terminal()).toMatchObject([{ type: 'jarvis.session.failed', retryable: true }]);
        expect(world.store.sessions[0]?.endedAt).toBeNull();
      }
    } finally {
      unlock();
      world.foundry.release('before-final');
      await ending;
    }
    await until(() => !!world.store.sessions[0]?.endedAt, 'late close');
    const recovered = fault === '547' || fault === 'lost ack';
    expect(terminal()).toMatchObject([{ type: recovered ? 'jarvis.session.ended' : 'jarvis.session.failed' }]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(attempts).toHaveLength(recovered || fault === 'twice' ? 2 : 1);
    if (attempts.length === 2) expect(attempts[1]).toEqual(attempts[0]);
    const requestId = world.store.messages[0]!.id;
    expect(attempts[0]).toMatchObject(mode === 'spoken' ? { replyToTurnId: requestId, sourceItemId: `realtime-answer:${requestId}` }
      : { requestMessageId: requestId });
    const answers = await readBookingAnswers(world);
    expect(answers).toHaveLength(recovered || fault === 'late commit' || fault === 'locked close' ? 1 : 0);
    expect(posts()).toBe(2);
    expect(world.foundry.requests.filter(r => r.kind !== 'warmup')).toHaveLength(1);
    expect(voice.commentary()).toEqual([]);
  }, 30_000,
);

it.each(['end', 'hangup', 'lost ack', 'deadline', 'revoke after End', 'stop', 'socket', 'replacement'] as const)(
  'checks a booking queued behind a transcript before its first insert (%s)', async reason => {
    const clock = manualClock();
    const { world, posts } = await pendingBookingWorld(clock);
    const gate = Promise.withResolvers<void>();
    let blocked = false;
    const attempts: string[] = [];
    const add = world.store.addMessage.bind(world.store);
    world.store.addMessage = async input => {
      if (input.sourceItemId?.startsWith('live-speech:')) {
        blocked = true;
        await gate.promise;
      }
      if (input.sourceItemId?.startsWith('live-answer:') && input.text !== LIVE_INTERRUPTED_STARTED) {
        attempts.push(input.sourceItemId);
        if (reason === 'lost ack' && attempts.length === 1) {
          await add(input);
          throw new Error('lost acknowledgement');
        }
      }
      return add(input);
    };
    const live = await world.openLive('iphone');
    const { device } = live;
    world.foundry.enqueue({ steps: [...batch, { hold: 'before-reply' }, { say: 'Done.' }] });
    const delegationId = live.say(book);
    try {
      await world.foundry.reached('before-reply');
      live.transcript('Jeg undersøger det.');
      await until(() => { clock.advance(100); return blocked; }, 'speech insert waiting');
      world.foundry.release('before-reply');
      await until(() => blocked && live.outputs().length === 1, 'accepted answer queued behind speech');
      if (reason === 'stop') {
        const id = device.control('jarvis.live.stop', { target: { kind: 'work', delegationId } });
        await device.waitFor(() => device.results.has(id), 'Stop acknowledged');
      }
      if (reason === 'replacement') await (await world.openLive('windows')).end();
      else if (reason === 'socket') device.close();
      else if (reason === 'hangup') device.control('jarvis.live.hangup');
      else await live.end();
      await until(() => world.logs.some(record => record.msg === 'voice.live_entry.ended'), 'original grant ended');
      if (reason === 'deadline') {
        await live.confirmClose();
        clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
      }
      if (reason === 'revoke after End') world.app.ownerSessionConnections!.closeSession('session-ios-1');
      expect(attempts).toEqual([]);
    } finally { gate.resolve(); world.foundry.release('before-reply'); }
    await until(() => world.logs.some(record => record.msg === 'voice.live_entry.answer_stored'), 'queued answer settled');
    const allowed = reason === 'end' || reason === 'hangup' || reason === 'lost ack';
    expect(attempts).toHaveLength(reason === 'lost ack' ? 2 : allowed ? 1 : 0);
    expect(new Set(attempts).size).toBe(allowed ? 1 : 0);
    const { messages } = await world.store.getHistory({ limit: 10 });
    const answers = messages.filter(message => message.role === 'jarvis' && message.text.includes('(Middag)'));
    expect(answers).toHaveLength(allowed ? 1 : 0);
    if (allowed) expect(answers[0]).toMatchObject({ model: 'pi', replyToTurnId: messages[0]!.id });
    const cut = reason === 'socket' || reason === 'replacement';
    if (cut) await until(() => interruptedLines(world) === 1, 'interrupted line');
    expect(interruptedLines(world)).toBe(cut ? 1 : 0);
    expect(posts()).toBe(2);
    expect(world.foundry.requests.filter(request => request.kind !== 'warmup')).toHaveLength(1);
  }, 30_000,
);

for (const mode of ['spoken', 'typed'] as const) it.each(['end', 'hangup', 'revoke after End', 'close deadline', 'socket', 'replacement', 'revocation'] as const)(
  mode + ' held booking only retries within a deliberate close (%s)', async reason => {
    const clock = manualClock();
    const { world, posts } = await pendingBookingWorld(clock);
    savePressReplies(world);
    archiveWindows(world);
    const gate = Promise.withResolvers<void>();
    let attempts = 0;
    const intercept = async <T>(insert: () => Promise<T>): Promise<T> => {
      if (++attempts > 1) return insert();
      await gate.promise;
      throw Object.assign(new Error('insert rejected'), { number: 547 });
    };
    const save = world.store.addTypedAnswer!;
    world.store.addTypedAnswer = input => input.text === LIVE_INTERRUPTED_STARTED ? save(input) : intercept(() => save(input));
    const add = world.store.addMessage.bind(world.store);
    world.store.addMessage = input => input.sourceItemId?.startsWith('live-answer:') && input.text !== LIVE_INTERRUPTED_STARTED
      ? intercept(() => add(input)) : add(input);
    const live = await world.openLive('iphone');
    const { device } = live;
    world.foundry.enqueue({ steps: [...batch, { hold: 'before-final' }] });
    if (mode === 'spoken') live.say(book);
    else {
      await device.waitFor(() => device.typed.view().ready, 'typing enabled');
      device.sendTyped(book);
    }
    const deliberate = reason !== 'socket' && reason !== 'replacement' && reason !== 'revocation';
    try {
      await world.foundry.reached('before-final');
      if (reason === 'socket') device.close();
      else if (reason === 'replacement') await (await world.openLive('windows')).end();
      else if (reason === 'revocation') world.app.ownerSessionConnections!.closeSession('session-ios-1');
      else {
        if (reason === 'hangup') device.control('jarvis.live.hangup');
        else await live.end();
        await live.confirmClose();
        expect(attempts).toBe(1);
        expect(world.store.sessions[0]?.endedAt).toBeNull();
        if (reason === 'revoke after End') world.app.ownerSessionConnections!.closeSession('session-ios-1');
        if (reason === 'close deadline') clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
      }
      await until(() => world.logs.some(record => record.msg === 'voice.live_entry.ended'), 'original grant ended');
      expect(await readBookingAnswers(world)).toEqual([]);
    } finally {
      world.foundry.release('before-final');
      gate.resolve();
    }
    if (deliberate) await until(() => !!world.store.sessions[0]?.endedAt, 'answer drain ended');
    const retry = reason === 'end' || reason === 'hangup';
    expect(await readBookingAnswers(world)).toHaveLength(retry ? 1 : 0);
    const cut = reason === 'socket' || reason === 'replacement';
    if (cut) await until(() => interruptedLines(world) === 1, 'interrupted line');
    expect(interruptedLines(world)).toBe(cut ? 1 : 0);
    expect(attempts).toBe(retry ? 2 : deliberate ? 1 : 0);
    expect(posts()).toBe(2);
  }, 90_000,
);

for (const mode of ['spoken', 'typed'] as const) it.each(['socket', 'replacement', 'revocation', 'deadline', 'stop'] as const)(
  mode + ' booking with expired authority never starts another save (%s)', async reason => {
    const clock = manualClock();
    const { world, posts } = await pendingBookingWorld(clock);
    let attempts = 0;
    const gate = Promise.withResolvers<void>();
    const reject = async (): Promise<never> => {
      attempts++;
      await gate.promise;
      throw new Error('insert rejected');
    };
    savePressReplies(world);
    const save = world.store.addTypedAnswer!;
    world.store.addTypedAnswer = input => input.text === LIVE_INTERRUPTED_STARTED ? save(input) : reject();
    const add = world.store.addMessage.bind(world.store);
    world.store.addMessage = input => input.sourceItemId?.startsWith('live-answer:') && input.text !== LIVE_INTERRUPTED_STARTED
      ? reject() : add(input);
    const live = await world.openLive('iphone');
    const { device } = live;
    world.foundry.enqueue({ steps: [...batch, ...(reason === 'stop' ? [{ hold: 'before-answer' }] : [])], failWith: 'server_error' });
    if (mode === 'spoken') live.say(book);
    else {
      await device.waitFor(() => device.typed.view().ready, 'typing enabled');
      device.sendTyped(book);
    }
    try {
      if (reason === 'stop') {
        await world.foundry.reached('before-answer');
        const { callId, epoch, delegationId } = device.of('jarvis.live.work.started')[0]!;
        device.control('jarvis.live.stop', { target: mode === 'spoken' ? { kind: 'work', delegationId } : { kind: 'retained_work', callId, epoch } });
        await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'stopped lookup');
        await live.end();
      } else {
        await until(() => attempts === 1, 'first insert');
        if (mode === 'spoken') await liveTurn(world, live, 1);
        if (reason === 'revocation') world.app.ownerSessionConnections!.closeSession('session-ios-1');
        if (reason === 'socket') device.close();
        if (reason === 'replacement') await (await world.openLive('windows')).end();
        if (reason === 'deadline') {
          await live.end();
          await live.confirmClose();
          clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
          await until(() => !!world.store.sessions[0]?.endedAt, 'close deadline');
        }
        await until(() => world.logs.some(record => record.msg === 'voice.live_entry.ended'), 'original grant ended');
      }
    } finally {
      if (reason === 'stop') world.foundry.release('before-answer');
      gate.resolve();
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(attempts).toBe(reason === 'stop' ? 0 : 1);
    expect(posts()).toBe(2);
    const cut = reason === 'socket' || reason === 'replacement';
    if (cut) await until(() => interruptedLines(world) === 1, 'interrupted line');
    expect(world.store.messages.filter(m => m.role === 'jarvis').map(m => m.text))
      .toEqual(cut ? [LIVE_INTERRUPTED_STARTED] : []);
    if (mode === 'typed') expect(live.outputs()).toEqual([]);
    else if (reason === 'stop') {
      expect(live.outputs()).toMatchObject([{ output: { ok: false, status: 'interrupted_after_dispatch', uncertainEffect: true } }]);
      expect(live.outputs()[0]!.output).not.toHaveProperty('answer');
    } else expect(live.outputs()).toMatchObject([{ output: { doNotRetry: true, uncertainEffect: true } }]);
  }, 90_000,
);

const duringSave = ['end then revoke', 'hangup then revoke', 'reentrant close then revoke', 'targeted Stop', 'all-work Stop'] as const;
const pendingCases = [
  ...duringSave.map(action => ({ action, mode: 'typed' as const })),
  ...[...duringSave, 'retained Stop' as const].map(action => ({ action, mode: 'spoken' as const })),
];
for (const { mode, action } of pendingCases) {
  it.each(['rejected insert', 'lost acknowledgement', 'successful insert'] as const)(
    action + ' during a pending ' + mode + ' booking save (%s)', async failure => {
      const { world, posts } = await pendingBookingWorld();
      savePressReplies(world);
      const save = world.store.addTypedAnswer!;
      const gate = Promise.withResolvers<void>();
      let attempts = 0;
      let waiting = false;
      const intercept = async <T>(insert: () => Promise<T>): Promise<T> => {
        if (++attempts > 1) return insert();
        if (failure === 'lost acknowledgement') await insert();
        waiting = true;
        await gate.promise;
        if (failure === 'lost acknowledgement') throw new Error('acknowledgement lost');
        if (failure === 'rejected insert') throw Object.assign(new Error('insert rejected'), { number: 547 });
        return insert();
      };
      world.store.addTypedAnswer = input => intercept(() => save(input));
      const add = world.store.addMessage.bind(world.store);
      world.store.addMessage = input => input.sourceItemId?.startsWith('live-answer:') ? intercept(() => add(input)) : add(input);
      const live = await world.openLive('iphone');
      const { device } = live;
      archiveWindows(world);
      world.foundry.enqueue({ steps: batch, failWith: 'server_error' });
      if (mode === 'spoken') {
        live.say(book);
        await liveTurn(world, live, 1);
      } else {
        await device.waitFor(() => device.typed.view().ready, 'typing enabled');
        device.sendTyped(book);
      }
      await until(() => waiting, 'pending insert or acknowledgement');
      const stopping = action === 'targeted Stop' || action === 'all-work Stop' || action === 'retained Stop';
      const sent = live.sideband().length;
      try {
        if (stopping) {
          const { epoch, callId, delegationId } = device.of('jarvis.live.work.started')[0]!;
          const target = action === 'all-work Stop' ? { kind: 'all_work' } : mode === 'spoken' && action === 'targeted Stop'
            ? { kind: 'work', delegationId } : { kind: 'retained_work', epoch, callId };
          const id = device.control('jarvis.live.stop', { target });
          await device.waitFor(() => device.results.has(id), 'Stop acknowledged');
          expect(device.results.get(id)?.result).toEqual({ status: 'nothing_running' });
        } else {
          if (action === 'reentrant close then revoke') {
            const [socket] = world.app.websocketServer.clients;
            const close = socket!.close.bind(socket);
            vi.spyOn(socket!, 'close').mockImplementationOnce((code, reason) => {
              socket!.emit('error', new Error('synchronous disconnect'));
              close(code, reason);
            });
          }
          if (action === 'hangup then revoke') device.control('jarvis.live.hangup');
          else await live.end();
          await until(() => device.closedWith() !== undefined && world.app.websocketServer.clients.size === 0, 'socket gone');
          await live.confirmClose();
        }
        expect(world.store.sessions[0]?.endedAt).toBeNull();
        expect(await readBookingAnswers(world)).toHaveLength(failure === 'lost acknowledgement' ? 1 : 0);
        if (!stopping) world.app.ownerSessionConnections!.closeSession('session-ios-1');
      } finally { gate.resolve(); }
      if (stopping) {
        if (mode === 'spoken') await until(() => world.logs.some(record => record.msg === 'voice.live_entry.answer_stored'), 'spoken save settled');
        // A subsequent control round trip lets any pending send reach the provider before closing the socket.
        const id = device.control('jarvis.live.stop', { target: { kind: 'speech' } });
        await device.waitFor(() => device.results.has(id), 'control round trip');
        await live.end();
      }
      await until(() => !!world.store.sessions[0]?.endedAt, 'session closed');
      expect(attempts).toBe(1);
      expect(await readBookingAnswers(world)).toHaveLength(failure === 'rejected insert' ? 0 : 1);
      expect(posts()).toBe(2);
      expect(world.foundry.requests.filter(r => r.kind !== 'warmup')).toHaveLength(1);
      expect(live.sideband().slice(sent).filter(frame => frame.type !== 'session.close')).toEqual([]);
      expect(device.of('jarvis.voice.reply.unavailable')).toEqual([]);
    }, 90_000,
  );
}

it('never substitutes a spoken transcript when both booking inserts fail', async () => {
  const { world, posts } = await pendingBookingWorld();
  const add = world.store.addMessage.bind(world.store);
  const attempts: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  world.store.addMessage = async input => {
    if (!input.sourceItemId?.startsWith('live-answer:')) return add(input);
    attempts.push({ ...input });
    await gate.promise;
    throw Object.assign(new Error('insert rejected'), { number: 547 });
  };
  const live = await world.openLive('iphone');
  world.foundry.enqueue({ steps: batch, failWith: 'server_error' });
  live.say(book);
  try {
    await liveTurn(world, live, 1);
    await until(() => attempts.length === 1, 'first insert');
    live.transcript(String(live.outputs()[0]!.output.answer));
    await live.end();
  } finally { gate.resolve(); }
  await until(() => !!world.store.sessions[0]?.endedAt, 'last attempt settled');
  await until(() => world.logs.some(log => log.msg === 'voice.live_entry.speech_stored'), 'transcript handled');
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(world.store.messages.map(m => m.role)).toEqual(['dan']);
  expect(live.outputs()).toHaveLength(1);
  expect(posts()).toBe(2);
  expect(world.foundry.requests.filter(r => r.kind !== 'warmup')).toHaveLength(1);
}, 90_000);

it.each(['next delegation', 'second session'] as const)(
  'keeps a late spoken booking linked when Stop names the %s', async which => {
    const { world, posts } = await pendingBookingWorld();
    const gate = Promise.withResolvers<void>();
    let attempts = 0;
    const add = world.store.addMessage.bind(world.store);
    world.store.addMessage = async input => {
      if (input.sourceItemId?.startsWith('live-answer:') && input.text.includes('Middag') && ++attempts === 1) {
        await gate.promise;
        throw Object.assign(new Error('insert rejected'), { number: 547 });
      }
      return add(input);
    };
    const live = await world.openLive('iphone');
    world.foundry.enqueue({ steps: batch, failWith: 'server_error' });
    const first = live.say(book);
    await liveTurn(world, live, 1);
    await until(() => attempts === 1, 'first answer saving');
    const question = 'Hvad er to plus to?';
    try {
      const stale = live.device.control('jarvis.live.stop', { target: { kind: 'work', delegationId: first } },
        { epoch: live.device.binding()!.epoch + 1 });
      await live.device.waitFor(() => live.device.results.has(stale), 'stale Stop');
      expect(live.device.results.get(stale)?.result).toEqual({ status: 'rejected', reason: 'stale_epoch' });
      if (which === 'second session') await live.end();
      const next = which === 'second session' ? await world.openLive('windows') : live;
      world.foundry.enqueue({ steps: [{ say: 'Fire.' }] });
      const second = next.say(question);
      if (which === 'second session') {
        expect(second).toBe(first);
        await liveTurn(world, next, 1);
      } else {
        expect(second).not.toBe(first);
        await next.device.waitFor(() => next.device.of('jarvis.live.work.started').length === 2, 'second delegation queued');
      }
      const stop = next.device.control('jarvis.live.stop', { target: { kind: 'work', delegationId: second } });
      await next.device.waitFor(() => next.device.results.has(stop), 'Stop for the other question');
      expect(next.device.results.get(stop)?.result).toMatchObject({ status: which === 'second session' ? 'nothing_running' : 'applied' });
      if (which === 'second session') await next.end();
    } finally { gate.resolve(); }
    await until(() => world.store.messages.some(m => m.role === 'jarvis' && m.text.includes('Middag')), 'first answer stored');
    if (which === 'next delegation') await live.end();
    await until(() => world.store.sessions.every(s => !!s.endedAt), 'calls ended');
    const firstQuestion = world.store.messages.find(m => m.role === 'dan' && m.text === book)!;
    const answers = world.store.messages.filter(m => m.role === 'jarvis');
    expect(answers.filter(m => m.text.includes('Middag'))).toMatchObject([{ sessionId: live.sessionId, replyToTurnId: firstQuestion.id }]);
    if (which === 'second session') {
      const other = world.store.messages.find(m => m.text === question)!;
      expect(other.sessionId).not.toBe(live.sessionId);
      expect(answers.filter(m => m.text === 'Fire.')).toMatchObject([{ sessionId: other.sessionId, replyToTurnId: other.id }]);
    }
    expect(posts()).toBe(2);
    expect(attempts).toBe(2);
    expect(world.foundry.requests.filter(r => r.kind !== 'warmup')).toHaveLength(which === 'second session' ? 2 : 1);
  }, 90_000,
);

it.each(['joint', 'end before readback', 'weather failure', 'no PI answer', 'deadlock', 'twice', 'Stop', 'revoked', 'denied'] as const)(
  'stores concurrent PI answers under their own requests (%s)', async delivery => {
  let posts = 0;
  const fault = ['deadlock', 'twice', 'Stop', 'revoked', 'denied'].includes(delivery);
  const world = await createParityWorld({
    firstReplyWithoutTranscript: 'pending', iphoneVoice: delivery === 'revoked', continuity: true,
    google: async (_api, _path, method) => {
      if (method !== 'POST') return {};
      if (++posts === 1) return { id: 'booked' };
      throw new GoogleApiError('uncertain');
    },
  });
  const weather = 'Tjek vejrudsigten for København i morgen.';
  const forecast = 'Det bliver solskin i København.';
  const math = 'Hvad er to plus to?';
  const attempts: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  const add = world.store.addMessage.bind(world.store);
  world.store.addMessage = async input => {
    if (input.sourceItemId?.startsWith('realtime-answer:') && input.text.includes('(Middag)')) {
      attempts.push(input);
      if (delivery === 'Stop' || delivery === 'revoked') await gate.promise;
      if (fault && (attempts.length === 1 || delivery === 'twice')) {
        throw Object.assign(new Error('synthetic write failure'), { number: delivery === 'denied' ? 229 : 1205 });
      }
    }
    return add(input);
  };
  const voice = await world.openVoice({ scope: delivery === 'revoked' ? 'iphone' : 'windows' });
  const created = (id: string, metadata?: unknown) => voice.providerFrame({ type: 'response.created', response: { id, metadata } });
  const speak = (response_id: string, delta: string) => {
    voice.providerFrame({ type: 'response.output_audio.delta', response_id, delta: Buffer.alloc(960, 7).toString('base64') });
    voice.providerFrame({ type: 'response.output_audio_transcript.delta', response_id, delta });
  };
  const finish = (id: string) => voice.providerFrame({ type: 'response.done', response: { id, status: 'completed', output: [] } });
  world.foundry.enqueue({ steps: [...batch, { hold: 'before-joint' }, { say: 'Done.' }] });
  const noAnswer = delivery === 'no PI answer';
  if (noAnswer) {
    // Exercise a failed PI handoff without even fallback words, through the same relay queue.
    const stream = world.voiceAgent.stream;
    world.voiceAgent.stream = async function* (input, authorization, signal) {
      if (input.text === weather) {
        await gate.promise;
        throw new PiGatewayError('pi_failed', 'no_reply', { words: '' });
      }
      yield* stream(input, authorization, signal);
    };
  } else world.foundry.enqueue(delivery === 'weather failure' ? { steps: [], failWith: 'server_error' } : { steps: [{ say: forecast }] });
  voice.say(book);
  try {
    await world.foundry.reached('before-joint');
    voice.say(weather);
    await until(() => world.store.messages.some(m => m.text === weather), 'second request saved');
    voice.say(math, { delegate: false });
    await until(() => voice.received.some(f => f.transcript === math), 'third request heard');
    created('busy');
    speak('busy', 'Fire.');
    await until(() => voice.received.some(f => f.delta === 'Fire.'), 'separate direct reply');
  } finally {
    if (noAnswer) gate.resolve();
    world.foundry.release('before-joint');
  }
  await until(() => voice.commentary().length === (noAnswer ? 1 : 2) && attempts.length > 0, 'shared booking insert', 8_000);
  if (delivery === 'Stop' || delivery === 'revoked') {
    try {
      if (delivery === 'Stop') {
        voice.stopWork(voice.delegations()[0]!);
        await until(() => voice.received.some(f => f.type === 'jarvis.voice.work.stop.result'), 'work Stop', 5_000);
        expect(voice.received.find(f => f.type === 'jarvis.voice.work.stop.result')?.status).toBe('stopped');
      } else world.app.ownerSessionConnections!.closeSession('session-ios-1');
    } finally { gate.resolve(); }
    if (delivery === 'Stop') await voice.end();
    await until(() => !!world.store.sessions[0]?.endedAt, 'session finalized', 5_000);
    expect(attempts).toHaveLength(1);
    expect(world.store.messages.some(m => m.text.includes('(Middag)'))).toBe(false);
    expect(posts).toBe(2);
    return;
  }
  finish('busy');
  await until(() => voice.responseCreates().length === 1, 'one resume');
  if (delivery !== 'end before readback') {
    created('joint', (voice.responseCreates()[0]!.response as { metadata?: unknown }).metadata);
    speak('joint', 'Begge aftaler er oprettet. ' + forecast);
    finish('joint');
    await until(() => world.logs.some(record => record.msg === 'voice.resume_covered'), 'both results covered');
    await until(() => voice.received.filter(f => f.type === 'jarvis.voice.audio.delta').length >= 2, 'shared audio received', 5_000);
    expect(voice.received.filter(f => f.type === 'jarvis.voice.audio.delta')).toHaveLength(2);
  }
  await voice.end();
  const { messages } = await world.store.getHistory({ limit: 20 });
  const replyTo = (question: string) => messages.filter(message => message.replyToTurnId === messages.find(m => m.text === question)!.id);
  expect(replyTo(math)).toMatchObject([{ text: 'Fire.' }]);
  const missing = delivery === 'twice' || delivery === 'denied';
  expect(attempts).toHaveLength(delivery === 'deadlock' || delivery === 'twice' ? 2 : 1);
  if (attempts.length === 2) expect(attempts[1]).toEqual(attempts[0]);
  expect(voice.received.some(f => f.type === (missing ? 'jarvis.session.failed' : 'jarvis.session.ended'))).toBe(true);
  if (missing) expect(replyTo(book)).toEqual([]);
  else expect(replyTo(book)).toMatchObject([{ text: expect.stringContaining('1 er uafklaret (Middag).'), model: 'pi' }]);
  const weatherResult = delivery === 'weather failure'
    ? voice.commentary().find(c => c.delegationId === voice.delegations()[1])!.content : forecast;
  if (delivery === 'weather failure') expect(weatherResult).not.toContain('solskin');
  expect(replyTo(weather)).toMatchObject(noAnswer ? [] : [{ text: weatherResult, model: 'pi' }]);
  expect(messages.filter(m => m.role === 'jarvis')).toHaveLength(missing || noAnswer ? 2 : 3);
  expect(voice.received.filter(f => f.type === 'jarvis.voice.output_transcript.delta').map(f => f.delta)).toEqual(['Fire.']);
  expect(posts).toBe(2);
  expect(world.foundry.requests.filter(request => request.kind !== 'warmup')).toHaveLength(noAnswer ? 1 : delivery === 'weather failure' ? 3 : 2);
  if (delivery === 'weather failure' || delivery === 'deadlock' || noAnswer) {
    world.foundry.enqueue({ steps: [{ say: 'Jeg tjekker.' }] });
    await world.chat.turn('Blev begge oprettet?');
    const input = world.foundry.requests.filter(r => r.kind === 'turn').at(-1)!.text!;
    expect(input).not.toContain('Begge aftaler er oprettet.');
    expect(input).toContain(replyTo(book)[0]!.text);
    if (noAnswer) expect(input).not.toContain(forecast);
    else expect(input).toContain(weatherResult);
    expect(posts).toBe(2);
  }
}, 30_000);

it('links a silent booking to the spoken request when the next typed question gets a real transcript', async () => {
  let posts = 0;
  const world = await createParityWorld({
    firstReplyWithoutTranscript: 'completed',
    google: async (_api, _path, method) => {
      if (method !== 'POST') return {};
      if (++posts === 1) return { id: 'booked' };
      throw new GoogleApiError('uncertain');
    },
  });
  savePressReplies(world);
  const voice = await world.openVoice({ scope: 'windows' });
  world.foundry.enqueue({ steps: [...batch, { say: 'Begge aftaler er oprettet.' }], failWith: 'server_error' });
  const first = voice.say(book);
  await until(() => voice.commentary().length === 1, 'booking handed off');
  await voice.settle();
  first.replay();
  world.foundry.enqueue({ steps: [{ say: 'Fire.' }] });
  voice.type('Hvad er to plus to?', press);
  await voiceTurn(world, voice, 2);
  await voice.end();
  const { messages } = await world.store.getHistory({ limit: 10 });
  const requests = messages.filter(m => m.role === 'dan');
  expect(requests).toHaveLength(2);
  const answers = messages.filter(m => m.role === 'jarvis');
  expect(answers).toHaveLength(2);
  expect(answers.find(m => m.replyToTurnId === requests[0]!.id)).toMatchObject({
    model: 'pi', text: expect.stringContaining('1 er uafklaret (Middag).'),
  });
  expect(answers.find(m => m.replyToTurnId === requests[1]!.id)?.text).toBe('Fire.');
  expect(voice.commentary()).toHaveLength(2);
  expect(posts).toBe(2);
}, 90_000);
