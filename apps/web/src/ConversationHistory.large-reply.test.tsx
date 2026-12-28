// @vitest-environment jsdom
// DB-01: a large saved reply against the backend's trimmed history pages, `detailOmitted` frames and evicted replays.
import type { PublicClientApplication } from '@azure/msal-browser';
import { failureCopy } from '@jarvis/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { backendFetch } from './backend-request';
import { ConversationHistory } from './ConversationHistory';
import type { PublicConfig } from '../config/public-config';

vi.mock('./backend-request', async (original) => ({ ...await original<typeof import('./backend-request')>(), backendFetch: vi.fn() }));
vi.mock('./VoiceControls', () => ({ VoiceControls: () => null }));

const at = '2026-12-28T10:00:00.000Z';
/** `size` is the stored MiB of a row; a history page holds at most 8, and its newest row always whole. */
const row = (id: string, sessionId: string, role: 'dan' | 'jarvis', text: string, size = 0.01, extra: object = {}) => ({
  size, message: { id, sessionId, channel: 'chat', language: 'en', role, text, model: null, at, interrupted: false,
    voiceMinutes: null, toolCalls: [] as unknown[], attachments: [], ...extra },
});
type Row = ReturnType<typeof row>;
const createdTask = (taskId: string) => ({ toolCalls: [{ id: `call-${taskId}`, tool: 'vault_task_create', outcome: 'ok', taskId }] });
const earlier = row('41', '6', 'jarvis', 'Earlier answer');
const question = row('42', '7', 'dan', 'Show the week', 0.01, createdTask('900'));
const first = row('43', '7', 'jarvis', 'First week', 8);
const followUp = row('44', '7', 'dan', 'And next week?');
const final = row('45', '7', 'jarvis', 'Both weeks', 8, { replyToTurnId: '42' });

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const sent = ({ id, sessionId, role, text }: Row['message'], extra: object = {}) => ({ id, sessionId, role, text, model: null, at, ...extra });
const accepted = frame('user', sent(question.message));
const continued = frame('continued', sent(first.message, { detailOmitted: true }));

function events(frames: string[], end: 'close' | 'open') {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames.join('')));
      if (end === 'close') controller.close();
    },
  }));
}

let stored: Row[];
let afterSend: Row[];
let turnStream: () => Response;
let replay: () => Response;
let requests: Array<{ method: string; path: string; query: URLSearchParams }>;

function historyPage(query: URLSearchParams) {
  const before = query.get('before');
  const session = query.get('sessionId');
  const matching = stored.filter(({ message }) => (!before || BigInt(message.id) < BigInt(before)) && (!session || message.sessionId === session));
  const page: Row['message'][] = [];
  let size = 0;
  for (const item of [...matching].reverse()) {
    if (page.length && size + item.size > 8) break;
    size += item.size;
    page.unshift(item.message);
  }
  return { messages: page, nextCursor: page.length < matching.length ? page[0]!.id : null };
}

beforeEach(() => {
  stored = [earlier];
  requests = [];
  replay = () => new Response('{}', { status: 404 });
  vi.mocked(backendFetch).mockReset().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, query: url.searchParams });
    if (url.pathname === '/conversation/turns/active') return Response.json({ turns: [] });
    if (url.pathname === '/conversation/history') return Response.json(historyPage(url.searchParams));
    if (url.pathname === '/conversation/sessions') return Response.json({ id: '7', channel: 'chat' });
    if (url.pathname.endsWith('/turns')) { stored = afterSend; return turnStream(); }
    if (url.pathname.endsWith('/events')) return replay();
    throw new Error(`Unexpected request ${url.pathname}`);
  });
});

const sends = () => requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/turns'));
const taskLinks = (taskId: string) => screen.queryAllByRole('link', { name: `Task #${taskId}` });
const shownOnce = (...texts: string[]) => { for (const text of texts) expect(screen.getAllByText(text), text).toHaveLength(1); };

async function open() {
  render(<MemoryRouter><ConversationHistory client={{} as PublicClientApplication}
    config={{ backendUrl: 'https://backend.example' } as PublicConfig} getAccessToken={async () => 'fixture'} /></MemoryRouter>);
}

async function send() {
  await screen.findByText('Earlier answer');
  const composer = screen.getByLabelText('Message Jarvis');
  fireEvent.change(composer, { target: { value: 'Show the week' } });
  await act(async () => { fireEvent.keyDown(composer, { key: 'Enter' }); });
}

it('reads an evicted turn from history once, without a failure or a second send', async () => {
  afterSend = [earlier, question, first, followUp, final];
  turnStream = () => events([accepted, continued], 'close');
  await open();
  await send();

  await screen.findByText('Both weeks', {}, { timeout: 8000 });
  await vi.waitFor(() => expect(taskLinks('900')).toHaveLength(1));
  shownOnce('Earlier answer', 'Show the week', 'First week', 'And next week?', 'Both weeks');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sends()).toHaveLength(1);
  expect(requests.some(({ query }) => query.get('sessionId') === '7')).toBe(true);
});

it('keeps one failure and re-reads the turn past a trimmed page when it ends in error', async () => {
  afterSend = [earlier, question, first, { ...followUp, size: 8 }];
  turnStream = () => events([accepted, continued, frame('error', { error: failureCopy.cut_off.chat })], 'close');
  await open();
  await send();

  await vi.waitFor(() => expect(taskLinks('900')).toHaveLength(1), { timeout: 8000 });
  shownOnce('Earlier answer', 'Show the week', 'First week', 'And next week?');
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(sends()).toHaveLength(1);
});

it('shows the question with its large reply when the page is opened afterwards', async () => {
  stored = [earlier, question, first, followUp, final];
  await open();

  await screen.findByText('Show the week');
  shownOnce('Show the week', 'First week', 'And next week?', 'Both weeks');
  expect(taskLinks('900')).toHaveLength(1);
  expect(sends()).toHaveLength(0);

  // Coming back reads only the latest page: what is already shown is not paged through again.
  const reads = () => requests.filter(({ path }) => path === '/conversation/history').length;
  const before = reads();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await vi.waitFor(() => expect(reads()).toBe(before + 1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(reads()).toBe(before + 1);
  shownOnce('Show the week', 'First week', 'And next week?', 'Both weeks');
});

it('does not let a replayed copy remove what history already gave a row', async () => {
  const stamped = { ...first, message: { ...first.message, ...createdTask('901') } };
  afterSend = [earlier, question, stamped];
  turnStream = () => events([accepted, continued], 'open');
  replay = () => events([accepted, continued, frame('delta', { text: 'Still working' })], 'open');
  await open();
  await send();
  await screen.findByText('First week');

  await act(async () => { window.dispatchEvent(new Event('online')); });
  await vi.waitFor(() => expect(taskLinks('901')).toHaveLength(1));
  await screen.findByText('Still working', {}, { timeout: 8000 });
  expect(taskLinks('901')).toHaveLength(1);
  shownOnce('First week');
  expect(sends()).toHaveLength(1);
});

it('reads one history page per refresh when the page is not trimmed', async () => {
  const reply = { ...final, size: 0.01 };
  afterSend = [earlier, question, reply];
  turnStream = () => events([accepted, frame('done', sent(reply.message))], 'close');
  await open();
  await send();

  await vi.waitFor(() => expect(taskLinks('900')).toHaveLength(1));
  shownOnce('Show the week', 'Both weeks');
  expect(requests.filter(({ path }) => path === '/conversation/history')).toHaveLength(2);
});
