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
