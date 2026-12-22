import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceCommand } from '@jarvis/contracts';
import { googlePresentation, startWorkPresentation } from './work-presentation.js';
import { calendarPhoneRefusedNote, calendarPhoneShownNote, calendarPhoneUncertainNote } from './native-results.js';
import { phoneTurn } from './phone-origin.js';
import { markWindowsScopeUnbound, windowsTurn } from './windows-origin.js';
import { WorkspaceCommandBroker } from './workspace-commands.js';

/** The phone Voice window a calendar tool opens by itself, as the workspace receives it. */
async function shown(tool: string, result: Record<string, unknown>) {
  const commands: WorkspaceCommand[] = [];
  const app = {
    ownerObjectId: 'owner',
    jarvisActivityHub: { publish: () => {} },
    workspaceCommands: {
      isConnected: () => true,
      snapshot: () => undefined,
      originatingPhone: () => undefined,
      execute: async (_owner: string, command: WorkspaceCommand) => { commands.push(command); },
    },
  };
  startWorkPresentation(tool, {}, { server: app } as unknown as FastifyRequest, 'activity', `turn-${tool}`, new AbortController().signal, 'voice')
    .finish(result, true);
  await vi.waitFor(() => expect(commands.map(command => command.operation)).toEqual(['create', 'focus']));
  const create = commands[0]!;
  if (create.operation !== 'create') throw new Error('expected a create');
  return create.view;
}

describe('work presentation in phone Voice', () => {
  it('opens no text list for a calendar read, and shows an empty or finished result as a status, never as a text panel', async () => {
    // A calendar read has one presentation, the calendar visual archived by the tool endpoint; no text list opens live.
    const opened: WorkspaceCommand[] = [];
    const quiet = {
      ownerObjectId: 'owner',
      jarvisActivityHub: { publish: () => {} },
      workspaceCommands: {
        isConnected: () => true,
        snapshot: () => undefined,
        originatingPhone: () => undefined,
        execute: async (_owner: string, command: WorkspaceCommand) => { opened.push(command); },
      },
    };
    for (const tool of ['calendar_list_events', 'calendar_today_agenda', 'calendar_next_event']) {
      startWorkPresentation(tool, {}, { server: quiet } as unknown as FastifyRequest, 'activity', `turn-${tool}`, new AbortController().signal, 'voice')
        .finish({ timeZone: 'Europe/Copenhagen', events: [{ subject: 'Dentist', start: '2026-12-14T08:00:00Z', end: '2026-12-14T09:00:00Z' }] }, true);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(opened).toEqual([]);
    expect(await shown('calendar_find_free_slots', { durationMinutes: 30, slots: [] })).toMatchObject({
      renderer: 'status', data: { label: 'No free 30-minute slots found in that period.', state: 'ok' },
    });
    expect(await shown('calendar_create_event', { status: 'completed', summary: 'Dentist added on Monday at 09:00.' })).toMatchObject({
      renderer: 'status', data: { label: 'Done.', value: 'Dentist added on Monday at 09:00.', state: 'ok' },
    });
  });
});

describe('visible evidence of a calendar read some calendar could not answer', () => {
  const unreadable = 'Some calendars could not be read, so events may be missing.';
  const dentist = { subject: 'Dentist', start: '2026-12-14T08:00:00Z', end: '2026-12-14T09:00:00Z' };

  it('is never a clear status or a complete list, empty or populated, and a complete read still is', async () => {
    const read = (value: Record<string, unknown>, tool = 'calendar_list_events') => googlePresentation(tool, { timeZone: 'Europe/Copenhagen', ...value });

    // The same empty read is "no events" only when every calendar answered.
    expect(read({ events: [] })).toMatchObject({ status: { label: 'No events in this period.', state: 'ok' } });
    const emptyPartial = read({ events: [], truncated: false, partial: true });
    expect(emptyPartial).toMatchObject({ status: { state: 'warning' }, incomplete: unreadable });
    expect(JSON.stringify(emptyPartial)).not.toContain('No events in this period');

    // A populated read keeps its events and ends with the reason, which is also the partial source reason.
    expect(read({ events: [dentist] })).toMatchObject({ items: [{ title: 'Dentist' }] });
    const populated = read({ events: [dentist], truncated: false, partial: true });
    expect(populated).toMatchObject({ items: [{ title: 'Dentist' }, { title: unreadable }], incomplete: unreadable });

    // The next event: none found is "cannot tell", and a found one may not be the earliest.
    expect(read({ event: null, truncated: false }, 'calendar_next_event')).toMatchObject({ status: { state: 'ok' } });
    expect(read({ event: null, truncated: false, partial: true }, 'calendar_next_event'))
      .toMatchObject({ status: { state: 'warning' }, incomplete: unreadable });
    expect(read({ event: dentist, truncated: false, partial: true }, 'calendar_next_event'))
      .toMatchObject({ items: [{ title: 'Dentist' }, { title: unreadable }], incomplete: unreadable });

    // The window the live path opens carries the same partial source.
    expect(await shown('calendar_find_free_slots', { durationMinutes: 30, slots: [], partial: true })).toMatchObject({
      renderer: 'status', source: { status: 'partial' }, data: { state: 'warning' },
    });
  });
});

describe('calendar visual of an explicit show request in Voice', () => {
  const events = [
    // Overnight across the 2026-10-25 DST end in Europe/Copenhagen.
    { eventId: 'e1', calendarId: 'primary', readOnly: false, title: 'Night shift', allDay: false, start: '2026-10-24T20:00:00.000Z', end: '2026-10-25T06:00:00.000Z' },
    // All-day with an exclusive end.
    { eventId: 'e2', calendarId: 'family', readOnly: true, title: 'Clocks change', allDay: true, start: '2026-10-25', end: '2026-10-26' },
  ] as const;
  const payload = (complete: boolean) => ({
    kind: 'calendar-schedule' as const, timeZone: 'Europe/Copenhagen',
    range: { start: '2026-10-18T22:00:00.000Z', end: '2026-10-25T23:00:00.000Z' }, complete, events: [...events],
  });
  const fallbackView = {
    version: 1 as const, title: 'Next week', renderer: 'list' as const,
    source: { id: 'now', status: 'complete' as const, updatedAt: '2026-10-19T08:00:00.000Z' },
    data: { items: events.map((event) => ({ title: event.title })) },
  };
  const desktopA = { clientId: '11111111-1111-4111-8111-111111111111', ownerId: 'owner', surface: 'desktop' as const };
  const harness = (connected = true) => {
    const commands: WorkspaceCommand[] = [];
    const saved: unknown[][] = [];
    const app = {
      ownerObjectId: 'owner',
      jarvisActivityHub: { publish: () => {} },
      // A settings store that never answers: the visual must not wait for the work-activity setting.
      settingsStore: { get: () => new Promise(() => {}) },
      conversationStore: { saveVoiceWindow: async (...args: unknown[]) => { saved.push(args); return true; } },
      workspaceCommands: {
        isConnected: () => connected,
        snapshot: () => undefined,
        originatingPhone: () => undefined,
        execute: async (_owner: string, command: WorkspaceCommand) => { commands.push(command); },
      },
    };
    const read = (turn: string, tool: string, value: unknown, surface: 'voice' | 'carplay' = 'voice', origin: typeof desktopA | undefined = desktopA) => {
      // The tool route starts the presentation inside the turn's origin; the result arrives later outside it.
      const presentation = windowsTurn.run(origin, () => startWorkPresentation(
        tool, {}, { server: app } as unknown as FastifyRequest, 'activity', turn, new AbortController().signal, surface,
      ));
      presentation.finish({ status: 'completed' }, true, value ? { payload: value, exactIndexAlignment: false, fallbackView } as never : undefined);
    };
    return { commands, saved, read, app };
  };

  it('opens one desktop-only live visual with the verified week, and archives the replay', async () => {
    const { commands, saved, read } = harness();
    read('turn-a', 'calendar_list_events', payload(true));
    await vi.waitFor(() => expect(commands.map((command) => command.operation)).toEqual(['create', 'focus']));
    const create = commands[0]!;
    if (create.operation !== 'create') throw new Error('expected a create');
    expect(commands.every((command) => 'target' in command && command.target === 'desktop')).toBe(true);
    expect(create.viewId).toBe('google-turn-a');
    expect(create.view).toMatchObject({
      renderer: 'calendar-schedule', source: { status: 'complete' },
      data: { viewId: 'google-turn-a', timeZone: 'Europe/Copenhagen', complete: true, range: payload(true).range, events },
    });
    expect(JSON.stringify(create.view)).not.toContain('"kind"');
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]![4]).toMatchObject({ kind: 'calendar-schedule', viewId: 'google-turn-a', timeZone: 'Europe/Copenhagen', events });
    expect(saved[0]![3]).toMatchObject({ type: 'voice-window' });
  });

  it('updates the same window for a second read of the turn and archives under one history item', async () => {
    const { commands, saved, read } = harness();
    read('turn-b', 'calendar_list_events', payload(true));
    await vi.waitFor(() => expect(commands).toHaveLength(2));
    read('turn-b', 'calendar_today_agenda', payload(false));
    await vi.waitFor(() => expect(commands).toHaveLength(4));
    expect(commands.map((command) => command.operation)).toEqual(['create', 'focus', 'update', 'focus']);
    const update = commands[2]!;
    if (update.operation !== 'update') throw new Error('expected an update');
    expect(update.view).toMatchObject({ source: { status: 'partial' }, data: { complete: false } });
    await vi.waitFor(() => expect(saved).toHaveLength(2));
    expect(new Set(saved.map((args) => args[2])).size).toBe(1);
  });

  it('keeps the visual archived when no desktop takes it, and opens nothing on CarPlay or for a plain read', async () => {
    const offline = harness(false);
    offline.read('turn-c', 'calendar_list_events', payload(true));
    await vi.waitFor(() => expect(offline.saved).toHaveLength(1));

    const car = harness();
    car.read('turn-d', 'calendar_list_events', payload(true), 'carplay');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(car.commands).toEqual([]);

    const plain = harness();
    plain.read('turn-e', 'calendar_list_events', undefined);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(plain.commands).toEqual([]);
    expect(plain.saved).toEqual([]);
  });
});

describe('the live calendar visual is routed only to the Windows app that asked', () => {
  const owner = 'owner';
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const events = [
    { eventId: 'e1', calendarId: 'primary', readOnly: false, title: 'Planning', allDay: false, start: '2026-10-19T08:00:00.000Z', end: '2026-10-19T09:00:00.000Z' },
  ];
  const payload = (complete: boolean) => ({
    kind: 'calendar-schedule' as const, timeZone: 'Europe/Copenhagen',
    range: { start: '2026-10-18T22:00:00.000Z', end: '2026-10-25T23:00:00.000Z' }, complete, events,
  });
  const fallbackView = {
    version: 1 as const, title: 'Next week', renderer: 'list' as const,
    source: { id: 'now', status: 'complete' as const, updatedAt: '2026-10-19T08:00:00.000Z' },
    data: { items: [{ title: 'Planning' }] },
  };
  const originOf = (clientId: string, ownerId = owner) => ({ clientId, ownerId, surface: 'desktop' as const });

  /** Two Windows desktops and a phone on one real broker; the phone reported last. Every frame is acknowledged unless the phone is set to refuse or to disconnect. */
  function devices(options: { phone?: 'ack' | 'refuse' | 'drop' | 'none'; secondPhone?: boolean } = {}) {
    const phoneReply = options.phone ?? 'ack';
    const broker = new WorkspaceCommandBroker();
    const received: Record<'a' | 'b' | 'phone' | 'phone2', WorkspaceCommand[]> = { a: [], b: [], phone: [], phone2: [] };
    const sessions = {} as Record<'a' | 'b' | 'phone' | 'phone2', string>;
    const connections = {} as Record<'a' | 'b' | 'phone' | 'phone2', { close(): void }>;
    const connect = (name: 'a' | 'b' | 'phone' | 'phone2', clientId?: string) => {
      const connection = broker.connect(owner, (event, data) => {
        if (event === 'workspace-command') {
          const { command } = data as { command: WorkspaceCommand };
          received[name].push(command);
          const reply = name === 'phone' ? phoneReply : 'ack';
          if (reply === 'ack') queueMicrotask(() => broker.acknowledge(owner, sessions[name], command.commandId, true));
          else if (reply === 'refuse') queueMicrotask(() => broker.acknowledge(owner, sessions[name], command.commandId, false, 'The view cannot be drawn'));
          else queueMicrotask(() => connections[name].close());
        }
        return true;
      }, false, clientId);
      sessions[name] = connection.sessionId;
      connections[name] = connection;
      return connection;
    };
    const report = (name: 'a' | 'b' | 'phone' | 'phone2', windows: { viewId: string }[] = [], clientId?: string) => broker.updateSnapshot(owner, sessions[name], {
      windows: windows.map((window) => ({ ...window, title: 'Window', renderer: 'list', state: 'normal' })),
      contextPanelOpen: false, device: { kind: name.startsWith('phone') ? 'phone' : 'desktop' },
    } as never, clientId);
    const a = connect('a', idA); const b = connect('b', idB);
    report('a', [], idA); report('b', [], idB);
    if (phoneReply !== 'none') { connect('phone'); report('phone'); }
    if (options.secondPhone) { connect('phone2'); report('phone2'); }
    const saved: unknown[][] = [];
    const app = {
      ownerObjectId: owner,
      jarvisActivityHub: { publish: () => {} },
      conversationStore: { saveVoiceWindow: async (...args: unknown[]) => { saved.push(args); return true; } },
      workspaceCommands: broker,
    };
    const read = (turn: string, origin: ReturnType<typeof originOf> | undefined, value = payload(true), surface: 'voice' | 'carplay' = 'voice') => {
      const presentation = windowsTurn.run(origin, () => startWorkPresentation(
        'calendar_list_events', {}, { server: app } as unknown as FastifyRequest, 'activity', turn, new AbortController().signal, surface,
      ));
      return presentation.finish({ status: 'completed' }, true, { payload: value, exactIndexAlignment: false, fallbackView } as never);
    };
    return { broker, received, saved, read, a, b, report, app };
  }
  const operations = (commands: WorkspaceCommand[]) => commands.map((command) => command.operation);

  it('opens the window only on the requesting desktop even when another desktop and a phone reported later', async () => {
    const { received, saved, read, report } = devices();
    report('b', [], idB);
    read('turn-1', originOf(idA));
    await vi.waitFor(() => expect(operations(received.a)).toEqual(['create', 'focus']));
    const create = received.a[0]!;
    if (create.operation !== 'create') throw new Error('expected a create');
    expect(create.viewId).toBe('google-turn-1');
    expect(create.view).toMatchObject({ renderer: 'calendar-schedule', data: { viewId: 'google-turn-1' } });
    expect(received.b).toEqual([]);
    expect(received.phone).toEqual([]);
    // The archived replay carries the same id, so the live and archived views are one schedule.
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]![4]).toMatchObject({ kind: 'calendar-schedule', viewId: create.viewId });
  });

  it('keeps updating the requesting desktop for a second partial read after another desktop reports a newer snapshot', async () => {
    const { received, saved, read, report } = devices();
    read('turn-2', originOf(idB));
    await vi.waitFor(() => expect(operations(received.b)).toEqual(['create', 'focus']));
    report('a', [], idA);
    read('turn-2', originOf(idB), payload(false));
    await vi.waitFor(() => expect(operations(received.b)).toEqual(['create', 'focus', 'update', 'focus']));
    const update = received.b[2]!;
    if (update.operation !== 'update') throw new Error('expected an update');
    expect(update).toMatchObject({ viewId: 'google-turn-2', view: { source: { status: 'partial' }, data: { viewId: 'google-turn-2', complete: false } } });
    expect(received.a).toEqual([]);
    expect(received.phone).toEqual([]);
    await vi.waitFor(() => expect(saved).toHaveLength(2));
    expect(new Set(saved.map((args) => args[2])).size).toBe(1);
    expect(saved[1]![4]).toMatchObject({ viewId: 'google-turn-2', complete: false });
  });

  it('opens nothing live for another owner’s origin, and nothing on a phone when none of the asking owner session is connected, but still archives', async () => {
    const { received, saved, read } = devices({ phone: 'none' });
    read('turn-3', undefined);
    read('turn-4', originOf(idA, 'someone-else'));
    await vi.waitFor(() => expect(saved).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toEqual({ a: [], b: [], phone: [], phone2: [] });
  });

  it('sends nothing to another desktop when the requesting desktop has disconnected, and keeps the archive', async () => {
    const { received, saved, read, a } = devices();
    a.close();
    read('turn-5', originOf(idA));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toEqual({ a: [], b: [], phone: [], phone2: [] });
  });
});

describe('the calendar visual of phone Voice opens as a list on the phone that asked', () => {
  const owner = 'owner';
  const idA = '11111111-1111-4111-8111-111111111111';
  const events = [
    { eventId: 'e1', calendarId: 'primary', readOnly: false, title: 'Planning', allDay: false, start: '2026-10-19T08:00:00.000Z', end: '2026-10-19T09:00:00.000Z' },
  ];
  const payload = {
    kind: 'calendar-schedule' as const, timeZone: 'Europe/Copenhagen',
    range: { start: '2026-10-18T22:00:00.000Z', end: '2026-10-25T23:00:00.000Z' }, complete: true, events,
  };
  const fallbackView = {
    version: 1 as const, title: 'Next week', renderer: 'list' as const,
    source: { id: 'now', status: 'complete' as const, updatedAt: '2026-10-19T08:00:00.000Z' },
    data: { items: [{ title: 'Planning' }] },
  };

  /** A Windows app and a phone on one real broker. The phone either applies the view, refuses it, or goes away without answering. */
  function setup(phone: 'ack' | 'refuse' | 'drop' | 'none' = 'ack', secondPhone = false) {
    const broker = new WorkspaceCommandBroker();
    const received = { windows: [] as WorkspaceCommand[], phone: [] as WorkspaceCommand[], phone2: [] as WorkspaceCommand[] };
    const sessions = {} as Record<'windows' | 'phone' | 'phone2', string>;
    const connections = {} as Record<'windows' | 'phone' | 'phone2', { close(): void }>;
    const connect = (name: 'windows' | 'phone' | 'phone2', clientId?: string) => {
      const connection = broker.connect(owner, (event, data) => {
        if (event !== 'workspace-command') return true;
        const { command } = data as { command: WorkspaceCommand };
        received[name].push(command);
        const reply = name === 'phone' ? phone : 'ack';
        if (reply === 'ack') queueMicrotask(() => broker.acknowledge(owner, sessions[name], command.commandId, true));
        else if (reply === 'refuse') queueMicrotask(() => broker.acknowledge(owner, sessions[name], command.commandId, false, 'The view cannot be drawn'));
        else queueMicrotask(() => connections[name].close());
        return true;
      }, false, clientId, undefined, `session-${name}`);
      sessions[name] = connection.sessionId;
      connections[name] = connection;
      broker.updateSnapshot(owner, connection.sessionId, {
        windows: [], contextPanelOpen: false, device: { kind: name === 'windows' ? 'desktop' : 'phone' },
      } as never, clientId);
    };
    connect('windows', idA);
    if (phone !== 'none') connect('phone');
    if (secondPhone) connect('phone2');
    const saved: unknown[][] = [];
    const app = {
      ownerObjectId: owner,
      jarvisActivityHub: { publish: () => {} },
      conversationStore: { saveVoiceWindow: async (...args: unknown[]) => { saved.push(args); return true; } },
      workspaceCommands: broker,
    };
    // The relay binds the asking phone's owner session to a Voice turn; CarPlay and Windows requests are never bound to one.
    const begin = (tool: string, turn: string, surface: 'voice' | 'carplay' = 'voice', origin?: { clientId: string; ownerId: string; surface: 'desktop' }, asking = 'session-phone') =>
      windowsTurn.run(origin, () => phoneTurn.run(surface === 'voice' ? { ownerId: owner, ownerSessionId: asking } : undefined, () => startWorkPresentation(
        tool, {}, { server: app } as unknown as FastifyRequest, 'activity', turn, new AbortController().signal, surface,
      )));
    const read = (turn: string, surface: 'voice' | 'carplay' = 'voice', origin?: { clientId: string; ownerId: string; surface: 'desktop' }, asking?: string) =>
      begin('calendar_list_events', turn, surface, origin, asking)
        .finish({ status: 'completed' }, true, { payload, exactIndexAlignment: false, fallbackView } as never);
    return { received, saved, read, begin };
  }
  const operations = (commands: WorkspaceCommand[]) => commands.map((command) => command.operation);

  it('opens the list on the asking phone only, archives once and tells the model it is shown', async () => {
    const { received, saved, read } = setup();
    const outcome = await read('turn-p1');
    expect(outcome).toMatchObject({ shown: true, note: calendarPhoneShownNote });
    expect(received.windows).toEqual([]);
    expect(operations(received.phone)).toEqual(['create']);
    const create = received.phone[0]!;
    if (create.operation !== 'create') throw new Error('expected a create');
    expect(create).toMatchObject({ target: 'phone', viewId: 'google-turn-p1', view: { renderer: 'list' } });
    // The phone never receives the schedule renderer it cannot draw.
    expect(JSON.stringify(create.view)).not.toContain('calendar-schedule');
    // The single archive is the replay record and still carries the schedule payload under the same id.
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]![4]).toMatchObject({ kind: 'calendar-schedule', viewId: 'google-turn-p1', events });
  });

  it('tells the model a definite refusal in words and never resends', async () => {
    const { received, saved, read } = setup('refuse');
    const outcome = await read('turn-p2');
    expect(outcome).toEqual({ note: calendarPhoneRefusedNote });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(operations(received.phone)).toEqual(['create']);
    expect(received.windows).toEqual([]);
    expect(saved).toHaveLength(1);
  });

  it('neither claims nor retries a result it cannot confirm', async () => {
    const { received, saved, read } = setup('drop');
    const outcome = await read('turn-p3');
    expect(outcome).toEqual({ note: calendarPhoneUncertainNote });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(operations(received.phone)).toEqual(['create']);
    expect(saved).toHaveLength(1);
  });

  it('stays archive-only with no phone, with only another phone, on CarPlay and for an unbound Windows scope', async () => {
    const none = setup('none');
    expect(await none.read('turn-none')).toBeUndefined();
    await vi.waitFor(() => expect(none.saved).toHaveLength(1));
    expect(none.received).toEqual({ windows: [], phone: [], phone2: [] });
    const other = setup('ack', true);
    expect(await other.read('turn-other', 'voice', undefined, 'session-unknown')).toBeUndefined();
    await vi.waitFor(() => expect(other.saved).toHaveLength(1));
    expect(other.received).toEqual({ windows: [], phone: [], phone2: [] });
    const car = setup();
    expect(await car.read('turn-car', 'carplay')).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(car.received.phone).toEqual([]);
    const windows = setup();
    // A request from the authenticated Windows app is its own origin, so the phone is never addressed for it.
    expect(await windows.read('turn-win', 'voice', { clientId: idA, ownerId: owner, surface: 'desktop' })).toBeUndefined();
    await vi.waitFor(() => expect(operations(windows.received.windows)).toEqual(['create', 'focus']));
    expect(windows.received.phone).toEqual([]);
    const unbound = setup();
    markWindowsScopeUnbound('turn-unbound', owner);
    expect(await unbound.read('turn-unbound')).toBeUndefined();
    await vi.waitFor(() => expect(unbound.saved).toHaveLength(1));
    expect(unbound.received).toEqual({ windows: [], phone: [], phone2: [] });
  });

  it('with two phones connected opens the list only on the one that asked', async () => {
    const { received, saved, read } = setup('ack', true);
    expect(await read('turn-two', 'voice', undefined, 'session-phone2')).toMatchObject({ shown: true, note: calendarPhoneShownNote });
    expect(operations(received.phone2)).toEqual(['create']);
    expect(received.phone).toEqual([]);
    expect(received.windows).toEqual([]);
    await vi.waitFor(() => expect(saved).toHaveLength(1));
  });

  it('opens a general visual on the phone that asked when a Windows app is connected too', async () => {
    const { received, begin } = setup();
    begin('calendar_create_event', 'turn-v1').finish({ status: 'completed', summary: 'Dentist added on Monday at 09:00.' }, true);
    await vi.waitFor(() => expect(operations(received.phone)).toEqual(['create', 'focus']));
    expect(received.phone.every((command) => 'target' in command && command.target === 'phone')).toBe(true);
    expect(received.windows).toEqual([]);
  });
});
