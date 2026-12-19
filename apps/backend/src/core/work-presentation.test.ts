import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceCommand } from '@jarvis/contracts';
import { startWorkPresentation } from './work-presentation.js';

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
    const read = (turn: string, tool: string, value: unknown, surface: 'voice' | 'carplay' = 'voice') => startWorkPresentation(
      tool, {}, { server: app } as unknown as FastifyRequest, 'activity', turn, new AbortController().signal, surface,
    ).finish({ status: 'completed' }, true, value ? { payload: value, exactIndexAlignment: false, fallbackView } as never : undefined);
    return { commands, saved, read };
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
