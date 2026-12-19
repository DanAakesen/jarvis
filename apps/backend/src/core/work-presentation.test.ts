import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceCommand } from '@jarvis/contracts';
import { startWorkPresentation } from './work-presentation.js';
import { windowsTurn } from './windows-origin.js';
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

  /** Two Windows desktops and a phone on one real broker; the phone reported last. Every frame is acknowledged. */
  function devices() {
    const broker = new WorkspaceCommandBroker();
    const received: Record<'a' | 'b' | 'phone', WorkspaceCommand[]> = { a: [], b: [], phone: [] };
    const sessions = {} as Record<'a' | 'b' | 'phone', string>;
    const connect = (name: 'a' | 'b' | 'phone', clientId?: string) => {
      const connection = broker.connect(owner, (event, data) => {
        if (event === 'workspace-command') {
          const { command } = data as { command: WorkspaceCommand };
          received[name].push(command);
          queueMicrotask(() => broker.acknowledge(owner, sessions[name], command.commandId, true));
        }
        return true;
      }, false, clientId);
      sessions[name] = connection.sessionId;
      return connection;
    };
    const report = (name: 'a' | 'b' | 'phone', windows: { viewId: string }[] = [], clientId?: string) => broker.updateSnapshot(owner, sessions[name], {
      windows: windows.map((window) => ({ ...window, title: 'Window', renderer: 'list', state: 'normal' })),
      contextPanelOpen: false, device: { kind: name === 'phone' ? 'phone' : 'desktop' },
    } as never, clientId);
    const a = connect('a', idA); const b = connect('b', idB); connect('phone');
    report('a', [], idA); report('b', [], idB); report('phone');
    const saved: unknown[][] = [];
    const app = {
      ownerObjectId: owner,
      jarvisActivityHub: { publish: () => {} },
      conversationStore: { saveVoiceWindow: async (...args: unknown[]) => { saved.push(args); return true; } },
      workspaceCommands: broker,
    };
    const read = (turn: string, origin: ReturnType<typeof originOf> | undefined, value = payload(true)) => {
      const presentation = windowsTurn.run(origin, () => startWorkPresentation(
        'calendar_list_events', {}, { server: app } as unknown as FastifyRequest, 'activity', turn, new AbortController().signal, 'voice',
      ));
      presentation.finish({ status: 'completed' }, true, { payload: value, exactIndexAlignment: false, fallbackView } as never);
    };
    return { broker, received, saved, read, a, b, report };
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

  it('opens nothing live without an authenticated Windows requester (phone Voice) or for another owner, but still archives', async () => {
    const { received, saved, read } = devices();
    read('turn-3', undefined);
    read('turn-4', originOf(idA, 'someone-else'));
    await vi.waitFor(() => expect(saved).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toEqual({ a: [], b: [], phone: [] });
  });

  it('sends nothing to another desktop when the requesting desktop has disconnected, and keeps the archive', async () => {
    const { received, saved, read, a } = devices();
    a.close();
    read('turn-5', originOf(idA));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toEqual({ a: [], b: [], phone: [] });
  });
});
