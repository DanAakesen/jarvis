// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TasksPanel } from './TasksPanel';

vi.mock('../activity-context', () => ({ useJarvisActivity: () => ({ latestActivity: null }) }));
afterEach(() => vi.unstubAllGlobals());

const hex = (value: string) => value.repeat(64);
const path = 'Personal/Tasks.md';
const task = (id: string, line: number, text: string, version: string, dueDate: string | null = null) => ({
  id: hex(id), path, line, text, version: hex(version), done: false, dueDate, dueTime: null, dueAt: null,
  priority: 'normal' as const, scope: 'personal' as const, heading: null,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const list = (items: unknown[]) => json({ items, readAt: '2026-12-01T08:00:00.000Z', today: '2026-12-01', total: items.length, truncated: false });

function open() {
  render(<TasksPanel id="tasks" backendUrl="https://api.example.test" getAccessToken={async () => 'fixture'}
    onOpenNote={() => {}} onClose={() => {}} />);
}

function type(text: string) {
  fireEvent.change(screen.getByPlaceholderText('New task'), { target: { value: text } });
}

it('keeps Undo on the completed occurrence and follows the rows a repeating completion moved', async () => {
  const writes: Array<{ method: string; line: number; version: string; done?: boolean }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
    if (init?.method !== 'PATCH') return list([task('a', 1, 'Water plants', '1', '2026-12-01'), task('b', 2, 'Call bank', '2')]);
    const body = JSON.parse(String(init.body)) as { line: number; version: string; done: boolean };
    writes.push({ method: 'PATCH', ...body });
    if (writes.length === 1) {
      return json({ id: hex('b'), path, line: 2, done: true, version: hex('3'), nextTask: task('a', 1, 'Water plants', '4', '2026-12-08') });
    }
    return json({ id: hex(body.line === 2 ? 'b' : 'c'), path, line: body.line, done: body.done, version: hex('5') });
  }));
  open();
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Water plants' }));

  await vi.waitFor(() => expect(screen.getAllByRole('checkbox', { name: 'Water plants' })).toHaveLength(2));
  expect(screen.getAllByRole('checkbox', { name: 'Water plants' }).map((box) => box.getAttribute('aria-checked')).sort())
    .toEqual(['false', 'true']);
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  await vi.waitFor(() => expect(writes[1]).toMatchObject({ line: 2, version: hex('3'), done: false }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Call bank' }));
  await vi.waitFor(() => expect(writes[2]).toMatchObject({ line: 3, version: hex('2'), done: true }));
});

it.each([
  ['finds it', [task('c', 3, 'Buy milk', '6')], /is in your task list/, 'Add again'],
  ['does not find it', [], /was not found in your vault/, 'Add'],
])('checks the vault after an unconfirmed create and %s', async (_name, found, message, action) => {
  let posts = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts += 1;
      return json({ error: 'The task save outcome is unknown. Reread the task list before trying again.' }, 503);
    }
    return list(new URL(String(input)).searchParams.get('q') ? found : []);
  }));
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Add a task' }));
  type('Buy  milk');
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));

  expect(await screen.findByText(message)).not.toBeNull();
  expect((screen.getByPlaceholderText('New task') as HTMLInputElement).value).toBe('Buy  milk');
  expect(screen.getByRole('button', { name: action })).not.toBeNull();
  expect(screen.queryByText('The task could not be saved. Try again.')).toBeNull();
  expect(posts).toBe(1);
});

it('keeps a retained draft on its own list and reports a definite rejection as one', async () => {
  const posted: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
    if (init?.method !== 'POST') return list([]);
    posted.push(JSON.parse(String(init.body)));
    return json({ error: 'Write a few words for the task.' }, 400);
  }));
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Add a task' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Save to' })).getByRole('button', { name: 'Work' }));
  type('Send the report');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel new task' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add a task' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));

  expect(await screen.findByText('Write a few words for the task.')).not.toBeNull();
  expect(posted).toEqual([{ text: 'Send the report', scope: 'work' }]);
  expect(screen.queryByText(/could not confirm/)).toBeNull();
});
