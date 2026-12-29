// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { TasksPanel } from './TasksPanel';
import { VaultTaskUnconfirmed } from './tasks-data';
import { forgetUnsettledCreates, keepCreate, type UnsettledCreate } from './unsettled-creates';

vi.mock('../activity-context', () => ({ useJarvisActivity: () => ({ latestActivity: null }) }));
afterEach(() => { vi.unstubAllGlobals(); forgetUnsettledCreates(); });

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

const mayBeSaved = /could not confirm .* It may be in your vault anyway, possibly written differently/;
const sameTitle = /could not confirm .* has a task with the same title; check that it is the new one/;

/** Every create fails unconfirmed. The search matches the text as it reads back, which need not be what was typed. */
function failCreate(saved: ReturnType<typeof task>[]) {
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return json({ error: 'The task save outcome is unknown. Reread the task list before trying again.' }, 503);
    }
    const q = new URL(String(input)).searchParams.get('q')?.toLowerCase();
    return list(q ? saved.filter((item) => item.text.toLowerCase().includes(q)) : []);
  }));
  return posts;
}

async function add(text: string) {
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Add a task' }));
  type(text);
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
}

// The read-back forms are what the backend's write and read functions return for these titles.
it.each([
  ['an identical task is listed, maybe an earlier one', 'Buy  milk', 'Buy milk', sameTitle],
  ['a link reads back as its words', 'Read [the plan](https://x.example)', 'Read the plan', mayBeSaved],
  ['a task emoji is dropped', '✅ Pay rent', 'Pay rent', mayBeSaved],
])('never reports an unconfirmed create as saved or missing when %s', async (_name, typed, readBack, message) => {
  const posts = failCreate([task('c', 3, readBack, '6')]);
  await add(typed);

  expect(await screen.findByText(message)).not.toBeNull();
  expect(screen.queryByText(/not found|is in your task list|You can add it again/)).toBeNull();
  expect((screen.getByPlaceholderText('New task') as HTMLInputElement).value).toBe(typed);
  expect(screen.getByRole('button', { name: 'Add again' })).not.toBeNull();
  expect(posts).toHaveLength(1);
});

it('does not take a task on the other list or another date for the new one', async () => {
  failCreate([{ ...task('c', 3, 'Buy milk', '6'), scope: 'work' as never }, task('d', 4, 'Buy milk', '7', '2026-12-09')]);
  await add('Buy milk');
  expect(await screen.findByText(mayBeSaved)).not.toBeNull();
});

it('checks again on request and finds a write that landed later, without creating another', async () => {
  const saved: ReturnType<typeof task>[] = [];
  const posts = failCreate(saved);
  await add('Buy milk');
  await screen.findByText(mayBeSaved);
  saved.push(task('c', 3, 'Buy milk', '6'));
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));

  expect(await screen.findByText(sameTitle)).not.toBeNull();
  expect(posts).toHaveLength(1);
});

// A layout effect runs after the panel has rendered and before its effects.
function BeforeEffects({ run }: { run: () => void }) {
  useLayoutEffect(() => { run(); }, [run]);
  return null;
}

it('does not stay Adding when the create it came back to fails between render and effect', async () => {
  const posts = failCreate([]);
  const create: UnsettledCreate = {
    attempt: { attempt: 1, text: 'Buy milk', scope: 'personal', due: '', time: '' }, draft: 'Buy milk', date: '',
    saved: Promise.reject(new VaultTaskUnconfirmed()),
  };
  keepCreate(JSON.stringify(['https://api.example.test', undefined]), create);
  render(<><TasksPanel id="tasks" backendUrl="https://api.example.test" getAccessToken={async () => 'fixture'}
    onOpenNote={() => {}} onClose={() => {}} /><BeforeEffects run={() => { create.failure = new VaultTaskUnconfirmed(); }} /></>);

  expect(await screen.findByText(mayBeSaved)).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Add again' }).hasAttribute('disabled')).toBe(false);
  expect(posts).toHaveLength(0);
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
