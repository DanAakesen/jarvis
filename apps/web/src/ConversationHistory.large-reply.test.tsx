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
let historyFault: ((query: URLSearchParams) => Response | Promise<Response> | undefined) | undefined;
let requests: Array<{ method: string; path: string; query: URLSearchParams }>;
let running: () => Response | Promise<Response>;

function historyPage(query: URLSearchParams) {
  const before = query.get('before');
  const session = query.get('sessionId');
  const matching = stored.filter(({ message }) => (!before || BigInt(message.id) < BigInt(before)) && (!session || message.sessionId === session));
  const page: Row['message'][] = [];
  const limit = Number(query.get('limit') ?? 50);
  let size = 0;
  for (const item of [...matching].reverse()) {
    if (page.length && (page.length === limit || size + item.size > 8)) break;
    size += item.size;
    page.unshift(item.message);
  }
  return { messages: page, nextCursor: page.length < matching.length ? page[0]!.id : null };
}

beforeEach(() => {
  stored = [earlier];
  requests = [];
  running = () => Response.json({ turns: [] });
  replay = () => new Response('{}', { status: 404 });
  historyFault = undefined;
  vi.mocked(backendFetch).mockReset().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, query: url.searchParams });
    if (url.pathname === '/conversation/turns/active') return running();
    if (url.pathname === '/conversation/history') return historyFault?.(url.searchParams) ?? Response.json(historyPage(url.searchParams));
    if (url.pathname === '/conversation/sessions') return Response.json({ id: '7', channel: 'chat' });
    if (url.pathname.endsWith('/turns')) { stored = afterSend; return turnStream(); }
    if (url.pathname.endsWith('/events')) return replay();
    throw new Error(`Unexpected request ${url.pathname}`);
  });
});

const sends = () => requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/turns'));
const taskLinks = (taskId: string) => screen.queryAllByRole('link', { name: `Task #${taskId}` });
const shownOnce = (...texts: string[]) => { for (const text of texts) expect(screen.getAllByText(text), text).toHaveLength(1); };

async function open(client: object = {}) {
  return render(<MemoryRouter><ConversationHistory client={client as PublicClientApplication}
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
  // The pass that finds the reply reads the question too; no row is asked for on its own.
  expect(requests.some(({ query }) => query.get('sessionId') !== null)).toBe(false);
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

/** One row to a page: the rows `from` to `to`, all in one session. */
const pages = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) =>
  row(String(from + index), '7', 'jarvis', `Row ${from + index}`, 8));
const reads = () => requests.filter(({ path }) => path === '/conversation/history').map(({ query }) => query.get('before') ?? 'latest');
const comeBack = () => act(async () => { window.dispatchEvent(new Event('online')); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
const rowsShown = (from: number, to: number) => shownOnce(...Array.from({ length: to - from + 1 }, (_, index) => `Row ${from + index}`));

it('reads back every row of a long gap, once, without leaving a silent hole', async () => {
  stored = pages(1, 2);
  await open();
  await screen.findByText('Row 2');
  stored = pages(1, 30);
  await comeBack();

  await screen.findByText('Row 3');
  rowsShown(2, 30);
  // Latest, then one page for each missing row; the row already shown is not asked for again.
  expect(reads()).toHaveLength(1 + 28);
  await comeBack();
  await settle();
  expect(reads()).toHaveLength(1 + 28 + 1);
  fireEvent.click(screen.getByRole('button', { name: 'Load older history' }));
  await screen.findByText('Row 1');
  expect(reads().at(-1)).toBe('2');
  expect(screen.queryByRole('button', { name: 'Load older history' })).toBeNull();
  rowsShown(1, 30);
});

it('reads everything that arrived in a conversation that was empty', async () => {
  stored = [];
  await open();
  await screen.findByText(/on your mind/);
  await settle();
  stored = pages(1, 3);
  await comeBack();

  await screen.findByText('Row 1');
  rowsShown(1, 3);
});

it('continues a failed read from where it stopped', async () => {
  stored = pages(1, 2);
  await open();
  await screen.findByText('Row 2');
  stored = pages(1, 10);
  let broken = true;
  historyFault = (query) => broken && query.get('before') === '7' ? new Response('{}', { status: 500 }) : undefined;
  await comeBack();
  await screen.findByRole('button', { name: 'Retry' });
  rowsShown(7, 10);

  broken = false;
  const before = reads().length;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
  await screen.findByText('Row 3');
  rowsShown(2, 10);
  expect(reads().slice(before)).toEqual(['latest', '7', '6', '5', '4']);
});

it('runs a refresh asked for while a read was failing, as its retry', async () => {
  stored = pages(1, 2);
  await open();
  await screen.findByText('Row 2');
  stored = pages(1, 10);
  let fail!: () => void;
  const held = new Promise<void>((resolve) => { fail = resolve; });
  historyFault = (query) => query.get('before') === '7' ? held.then(() => new Response('{}', { status: 500 })) : undefined;
  await comeBack();
  await vi.waitFor(() => expect(reads().at(-1)).toBe('7'));
  await comeBack();
  historyFault = undefined;
  await act(async () => { fail(); });

  await screen.findByText('Row 3');
  rowsShown(2, 10);
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});

it('stops when the cursor does not move', async () => {
  stored = pages(1, 2);
  await open();
  await screen.findByText('Row 2');
  stored = pages(1, 10);
  historyFault = (query) => query.get('before') === '10'
    ? Response.json({ messages: [pages(9, 9)[0]!.message], nextCursor: '10' }) : undefined;
  await comeBack();

  await screen.findByRole('button', { name: 'Retry' });
  await settle();
  expect(reads()).toEqual(['latest', 'latest', '10']);
});

it.each(['the page closes', 'another account signs in'])('stops reading back when %s', async (reason) => {
  stored = pages(1, 2);
  let account = 'dan';
  const view = await open({ getActiveAccount: () => ({ homeAccountId: account }), getAllAccounts: () => [] });
  await screen.findByText('Row 2');
  stored = pages(1, 10);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  historyFault = (query) => query.get('before') === '9' ? held.then(() => Response.json(historyPage(query))) : undefined;
  await comeBack();
  await vi.waitFor(() => expect(reads().at(-1)).toBe('9'));

  if (reason === 'the page closes') view.unmount(); else account = 'someone else';
  await act(async () => { release(); });
  await settle();
  expect(reads().at(-1)).toBe('9');
});

it('finds an evicted reply however many newer rows there are, without sending again', async () => {
  const answered = row('43', '7', 'jarvis', 'The answer', 8, { replyToTurnId: '42' });
  afterSend = [earlier, question, answered, ...pages(44, 70)];
  turnStream = () => events([accepted], 'close');
  await open();
  await send();

  await screen.findByText('The answer', {}, { timeout: 8000 });
  await settle();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sends()).toHaveLength(1);
});

// The shape measured against a real backend: the evicted reply is 23 pages back, behind 22 newer rows.
const asked = row('42', '7', 'dan', 'Show the week', 8, createdTask('900'));
const answer = row('43', '7', 'jarvis', 'The answer', 8, { replyToTurnId: '42' });
const newer = pages(44, 65).map((item) => item.message.id === '60'
  ? { ...item, message: { ...item.message, replyToTurnId: '59' } } : item);
const historyReads = reads;
/** Latest and every page down to the question, and the usual read after a turn. */
const oneTraversal = ['latest', ...Array.from({ length: 23 }, (_, index) => String(65 - index)), 'latest'];

async function recoverEvicted(end: 'close' | 'open' = 'close') {
  afterSend = [earlier, asked, answer, ...newer];
  turnStream = () => events([frame('user', sent(asked.message))], end);
  const view = await open();
  await send();
  return view;
}

function recovered() {
  shownOnce('Earlier answer', 'Show the week', 'The answer');
  rowsShown(44, 65);
  expect(taskLinks('900')).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sends()).toHaveLength(1);
}

/** Holds the page before `cursor` until the returned release is called. */
function holdPage(cursor: string) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  historyFault = (query) => query.get('before') === cursor && !query.get('sessionId')
    ? held.then(() => Response.json(historyPage(query))) : undefined;
  return () => act(async () => { historyFault = undefined; release(); });
}

it('recovers an evicted reply with one walk through history', async () => {
  await recoverEvicted();
  await screen.findByText('The answer', {}, { timeout: 8000 });
  await settle();
  recovered();
  expect(historyReads().slice(1)).toEqual(oneTraversal);
});

it('uses the read already under way when Dan comes back to an evicted turn', async () => {
  await recoverEvicted('open');
  await screen.findByText('Show the week');
  const release = holdPage('50');
  await comeBack();
  await vi.waitFor(() => expect(requests.some(({ path }) => path.endsWith('/events'))).toBe(true), { timeout: 8000 });
  await settle();
  await release();
  await screen.findByText('The answer');
  await settle();
  recovered();
  expect(historyReads().slice(1)).toEqual(oneTraversal);
});

it('resumes an interrupted recovery where it stopped and drops its failure once the reply is read', async () => {
  let failed = false;
  historyFault = (query) => {
    if (failed || query.get('before') !== '50') return undefined;
    failed = true;
    return new Response('{}', { status: 500 });
  };
  await recoverEvicted();
  await screen.findByText('The answer', {}, { timeout: 8000 });
  await settle();
  recovered();
  const unfiltered = historyReads().slice(1).filter((read) => read !== 'latest');
  // Only the page that failed was asked for twice.
  expect(unfiltered.filter((read, index) => unfiltered.indexOf(read) !== index)).toEqual(['50']);
});

it('shows a message that arrives during recovery, at no extra read', async () => {
  const release = holdPage('50');
  await recoverEvicted();
  await vi.waitFor(() => expect(historyReads()).toContain('50'), { timeout: 8000 });
  stored = [...stored, ...pages(66, 66)];
  await release();
  await screen.findByText('Row 66');
  await settle();
  recovered();
  shownOnce('Row 66');
  expect(historyReads().slice(1)).toEqual(oneTraversal);
});

it('stops recovering under another account and resumes, without resending, when Dan returns', async () => {
  let account = 'dan';
  afterSend = [earlier, asked, answer, ...newer];
  turnStream = () => events([frame('user', sent(asked.message))], 'close');
  await open({ getActiveAccount: () => ({ homeAccountId: account }) });
  const release = holdPage('50');
  await send();
  await vi.waitFor(() => expect(historyReads()).toContain('50'), { timeout: 8000 });

  account = 'other';
  await release();
  await settle();
  const stopped = historyReads().length;
  expect(historyReads().at(-1)).toBe('50');
  expect(screen.queryByText('Show the week')).toBeNull();

  account = 'dan';
  await comeBack();
  await screen.findByText('The answer');
  await settle();
  recovered();
  // The latest page, then on from where the other account's switch cut it off.
  expect(historyReads().slice(stopped)).toEqual(['latest', '49', '48', '47', '46', '45', '44', '43']);
});

/** A row as a read made while its turn ran gives it: before the tool results. */
const toolless = (item: Row) => ({ ...item, message: { ...item.message, toolCalls: [] } });
let live: ReadableStreamDefaultController<Uint8Array>;
/** A turn still running: its accepted message, and a stream the test closes. */
const liveTurn = () => new Response(new ReadableStream({
  start(controller) { live = controller; controller.enqueue(new TextEncoder().encode(accepted)); },
}));
const attempts = () => requests.filter(({ path }) => path.endsWith('/events')).length;

it('has the task of a question read mid-turn after the walk to its reply fails and Dan comes back',
  { timeout: 20_000 }, async () => {
    afterSend = [earlier, toolless(asked)];
    turnStream = liveTurn;
    replay = liveTurn;
    await open();
    await send();
    await screen.findByText('Show the week');
    await comeBack();
    await vi.waitFor(() => expect(attempts()).toBe(1), { timeout: 8000 });

    // Large replies push the question behind the one that answered it, and a page on the way there fails.
    stored = [earlier, asked, answer, ...newer];
    let broken = true;
    historyFault = (query) => broken && query.get('before') === '50' ? new Response('{}', { status: 500 }) : undefined;
    replay = () => new Response('{}', { status: 404 });
    await act(async () => { live.close(); });
    await screen.findByRole('button', { name: 'Retry' }, { timeout: 8000 });
    await settle();
    expect(taskLinks('900')).toHaveLength(0);

    broken = false;
    await comeBack();
    await screen.findByText('The answer', {}, { timeout: 8000 });
    await settle();
    recovered();
  });

it.each(['the evicted turn\'s recovery', 'an earlier refresh', 'a refresh after the stream was given up'])(
  'shows the task of a correction read mid-turn when %s is first to read the reply', { timeout: 20_000 }, async (reader) => {
    const corrected = { ...followUp, message: { ...followUp.message, ...createdTask('902') } };
    afterSend = [earlier, toolless(question), toolless(followUp)];
    turnStream = liveTurn;
    replay = liveTurn;
    await open();
    await send();
    await screen.findByText('Show the week');
    await comeBack();
    await screen.findByText('And next week?');
    await vi.waitFor(() => expect(attempts()).toBe(1), { timeout: 8000 });
    expect(taskLinks('902')).toHaveLength(0);

    if (reader === 'a refresh after the stream was given up') {
      replay = () => new Response('{}', { status: 500 });
      await act(async () => { live.close(); });
      await screen.findByRole('alert', {}, { timeout: 8000 });
      await settle();
    }
    stored = [earlier, question, corrected, final];
    replay = () => new Response('{}', { status: 404 });
    if (reader === 'the evicted turn\'s recovery') await act(async () => { live.close(); });
    else await comeBack();
    await screen.findByText('Both weeks', {}, { timeout: 8000 });
    if (reader !== 'a refresh after the stream was given up') await vi.waitFor(() => expect(attempts()).toBe(2), { timeout: 8000 });
    await settle();

    expect(taskLinks('902')).toHaveLength(1);
    expect(taskLinks('900')).toHaveLength(1);
    shownOnce('Show the week', 'And next week?', 'Both weeks');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(sends()).toHaveLength(1);
    // The turn's rows are read back once, however many things noticed it had ended.
    expect(reads().filter((read) => read === '45')).toHaveLength(1);
  });

it('reaches an accepted older turn when the chat reopens on a newer first page', async () => {
  let list!: () => void;
  const listed = new Promise<void>((resolve) => { list = resolve; });
  // The first page ends a newer turn, so the first read stops far above the older one.
  stored = [earlier, asked, answer, ...newer.map((item) => item.message.id === '65'
    ? { ...item, message: { ...item.message, replyToTurnId: '64' } } : item)];
  // Listed while it was still running, and gone from the list after.
  const turns = [{ sessionId: '7', messageId: '42' }];
  running = () => listed.then(() => Response.json({ turns: turns.splice(0) }));
  await open();
  await screen.findByText('Row 64');
  await settle();
  await act(async () => { list(); });
  await screen.findByText('The answer', {}, { timeout: 8000 });
  await settle();

  shownOnce('Show the week', 'The answer');
  rowsShown(44, 65);
  expect(taskLinks('900')).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(sends()).toHaveLength(0);
});
