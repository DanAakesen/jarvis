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
  it('opens a calendar as a structured list, and an empty or finished result as a status, never as a text panel', async () => {
    const agenda = await shown('calendar_list_events', { timeZone: 'Europe/Copenhagen', events: [
      { subject: 'Dentist', location: 'Vesterbro', start: '2026-12-14T08:00:00Z', end: '2026-12-14T09:00:00Z' },
      { subject: 'Holiday', allDay: true, start: '2026-12-15', end: '2026-12-16' },
    ] });
    expect(agenda).toMatchObject({ renderer: 'list', data: { items: [
      { title: 'Dentist', description: 'Monday 14 December · 09:00–10:00 · Vesterbro' },
      { title: 'Holiday', description: 'Tuesday 15 December · All day' },
    ] } });

    expect(await shown('calendar_find_free_slots', { durationMinutes: 30, slots: [] })).toMatchObject({
      renderer: 'status', data: { label: 'No free 30-minute slots found in that period.', state: 'ok' },
    });
    expect(await shown('calendar_create_event', { status: 'completed', summary: 'Dentist added on Monday at 09:00.' })).toMatchObject({
      renderer: 'status', data: { label: 'Done.', value: 'Dentist added on Monday at 09:00.', state: 'ok' },
    });
  });
});
