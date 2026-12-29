// @vitest-environment jsdom
// The one conversation across account changes, through the real App, ShellLayout and JarvisPage. Synthetic accounts and data.
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { App } from './App';
import { backendFetch } from './backend-request';
import { forgetUnsettledCreates } from './tasks/unsettled-creates';

const auth = vi.hoisted(() => ({
  account: null as string | null,
  restored: [] as Array<(profile: { name: string } | null) => void>,
  held: false,
  /** Set to hold token requests until the test answers them. */
  tokens: null as Array<() => void> | null,
  uploads: 0,
  /** Ids of the uploads the chat asked the server to delete. */
  deleted: [] as string[],
}));
vi.mock('./auth', () => {
  const account = () => auth.account ? { homeAccountId: auth.account } : null;
  return {
    createAuthClient: () => ({
      initialize: async () => {},
      getActiveAccount: account,
      getAllAccounts: () => auth.account ? [account()] : [],
      acquireTokenSilent: () => new Promise((resolve) => {
        // A held request answers with whoever is signed in by then, as a shared session token would.
        const answer = () => resolve({ accessToken: `token-${auth.account}` });
        if (auth.tokens) auth.tokens.push(answer);
        else answer();
      }),
    }),
    // A held restore stands for the profile request: the chat stays mounted until it answers.
    restoreProfile: () => auth.held ? new Promise((resolve) => { auth.restored.push(resolve); }) : Promise.resolve({ name: 'Dan' }),
    hasSignedInDeviceBefore: () => false,
    isSignInRedirectPending: () => false,
    isSignInStorageEvent: () => true,
    MicrosoftSignInError: class extends Error {},
    needsSignInInteraction: () => false,
    confirmOwnerSession: async () => 'temporary',
    signIn: vi.fn(),
    signInFailureMessage: () => 'Sign-in failed.',
    signOut: async () => {},
    revokeAllOwnerSessions: async () => {},
    tryAutomaticSignInRedirect: async () => false,
    saveSignInReturnPath: () => {},
    takeSignInReturnPath: () => null,
  };
});
vi.mock('./backend-request', async (original) => ({ ...await original<typeof import('./backend-request')>(), backendFetch: vi.fn() }));
// No file leaves the test: the server takes every upload except one named "refused".
vi.mock('./chat-attachments', async (original) => ({
  ...await original<typeof import('./chat-attachments')>(),
  uploadAttachment: async (_token: unknown, _config: unknown, file: File) => {
    if (file.name.startsWith('refused')) throw new Error('The upload failed (HTTP 415).');
    const id = '8b3e4c90-5d6f-4e70-8b92-33445566778' + ((8 + auth.uploads++) % 16).toString(16);
    return { id, name: file.name, contentType: file.type, size: file.size, status: 'ready' };
  },
  deleteAttachment: async (_token: unknown, _config: unknown, id: string) => { auth.deleted.push(id); },
}));
vi.mock('./JarvisStage', () => ({ JarvisStage: ({ children }: { children?: ReactNode }) => <div>{children}</div> }));
vi.mock('./VoiceControls', () => ({
  VoiceControls: ({ onActiveChange }: { onActiveChange?: (active: boolean) => void }) =>
    <button type="button" onClick={() => onActiveChange?.(true)}>Start voice</button>,
}));

const config = { ...__JARVIS_CONFIG__, backendUrl: 'https://api.example.com' };
const at = '2026-12-29T00:00:00.000Z';
const row = (id: number, text = `Row ${id}`, extra: object = {}) => ({
  id: String(id), sessionId: '7', channel: 'chat', language: 'en', role: 'jarvis', text, model: null, at,
  interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [], ...extra,
});
const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => row(from + index));

let stored: ReturnType<typeof row>[];
let hold: ((url: URL) => boolean) | undefined;
let release: Array<() => void>;
let sends: string[];
let pressIds: Array<string | undefined>;
let posted: string[];
let bodies: Array<{ text: string; submissionId?: string; attachmentIds?: string[] }>;
let session: string;
let refusal: object | undefined;
let running: Array<{ sessionId: string; messageId: string }>;
let turn: ReadableStreamDefaultController<Uint8Array> | undefined;
let replay: () => Response;
/** The next response to a send never arrives, though the server may have stored it. */
let lost: boolean;
let historyDown: boolean;
/** Vault task requests; `answerCreate` answers a create, with 503 as one whose outcome is unknown. */
let vault: Array<{ method: string; authorization: string; text: string }>;
let answerCreate: (status: number) => Promise<void>;
/** Lift writes wait here for the test to answer them. */
let lifts: Array<{ authorization: string; body: string; answer: (status: number) => Promise<void> }>;
const liftEntry = {
  id: '11111111-1111-4111-8111-111111111111', exerciseName: 'Squat', weightKg: 100, reps: 5, sets: 3,
  performedAt: at, deletedAt: null, updatedAt: at, revision: 1,
};
const frame = (event: string, data: unknown) => new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const accepted = frame('user', { id: '20', sessionId: '7', role: 'dan', text: 'First question', model: null, at });

beforeEach(() => {
  localStorage.clear();
  auth.account = 'dan';
  auth.held = false;
  auth.restored = [];
  auth.tokens = null;
  auth.uploads = 0;
  auth.deleted = [];
  lost = false;
  historyDown = false;
  lifts = [];
  vault = [];
  forgetUnsettledCreates();
  posted = [];
  bodies = [];
  session = '7';
  stored = rows(1, 2);
  hold = undefined;
  release = [];
  sends = [];
  pressIds = [];
  refusal = undefined;
  running = [];
  turn = undefined;
  replay = runningReplay;
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  vi.mocked(backendFetch).mockReset().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const owner = new Headers(init?.headers).get('authorization') === 'Bearer token-dan';
    if (init?.method === 'POST') posted.push(`${url.pathname} ${new Headers(init.headers).get('authorization')}`);
    if (url.pathname === '/conversation/history') {
      if (historyDown) return new Response('{}', { status: 500 });
      // One row to a page, and only Dan has any.
      const before = Number(url.searchParams.get('before') ?? Infinity);
      const older = owner ? stored.filter(({ id }) => Number(id) < before) : [];
      const page = older.slice(-1);
      const reply = () => Response.json({ messages: page, nextCursor: older.length > 1 ? page[0]!.id : null });
      if (hold?.(url)) return new Promise<Response>((resolve) => { release.push(() => resolve(reply())); });
      return reply();
    }
    if (url.pathname === '/conversation/turns/active') return Response.json({ turns: running });
    if (url.pathname === '/conversation/sessions') return Response.json({ id: session, channel: 'chat' });
    if (url.pathname.endsWith('/turns') || url.pathname.endsWith('/steer')) {
      const body = JSON.parse(String(init?.body)) as { text: string; submissionId?: string };
      sends.push(body.text);
      pressIds.push(body.submissionId);
      bodies.push(body);
      if (lost) { lost = false; throw new TypeError('Network lost'); }
      if (hold?.(url)) return new Promise<Response>((resolve) => { release.push(() => resolve(Response.json({}, { status: 409 }))); });
      if (refusal) return Response.json(refusal, { status: 409 });
      if (url.pathname.endsWith('/steer')) {
        return Response.json({ id: String(30 + sends.length), sessionId: '7', role: 'dan', text: body.text, model: null, at });
      }
      return new Response(new ReadableStream({ start(controller) { turn = controller; } }));
    }
    if (url.pathname.endsWith('/events')) return replay();
    if (url.pathname === '/vault/tasks') {
      const posting = init?.method === 'POST';
      vault.push({
        method: init?.method ?? 'GET', authorization: new Headers(init?.headers).get('authorization')!,
        text: posting ? String(init.body) : url.searchParams.get('q') ?? '',
      });
      if (!posting) return Response.json({ items: [], readAt: at, today: '2026-12-29', total: 0, truncated: false });
      return new Promise<Response>((resolve) => {
        answerCreate = (status) => act(async () => {
          const written = { id: 'a'.repeat(64), path: 'Work/Tasks.md', line: 1, done: false, version: 'b'.repeat(64) };
          resolve(Response.json(status === 200 ? written : {}, { status }));
          await new Promise((done) => setTimeout(done, 0));
        });
      });
    }
    if (url.pathname === '/health/capabilities') {
      return Response.json({ module: 'health', version: 6, sources: ['daily.health.lifts'] });
    }
    if (url.pathname === '/health/lifts') {
      return new Promise<Response>((resolve) => {
        lifts.push({
          authorization: new Headers(init?.headers).get('authorization')!, body: String(init?.body),
          answer: (status) => act(async () => {
            resolve(Response.json(status === 200 ? { entry: liftEntry, replayed: false } : {}, { status }));
            await new Promise((done) => setTimeout(done, 0));
          }),
        });
      });
    }
    return new Response('{}', { status: 404 });
  });
});

/** A running turn replays its accepted message and stays open. */
const runningReplay = () => new Response(new ReadableStream({ start(controller) { turn = controller; controller.enqueue(accepted); } }));

function Router({ children, path = '/' }: { children: ReactNode; path?: string }) {
  const [router] = useState(() => createMemoryRouter([{ path: '*', element: children }], { initialEntries: [path] }));
  return <RouterProvider router={router} />;
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
const composer = () => screen.getByLabelText('Message Jarvis') as HTMLTextAreaElement;
const shows = (text: string) => screen.queryAllByText(text).length;
const recovery = (account: string) =>
  sessionStorage.getItem(`jarvis.chat.recovery.v1:${JSON.stringify([config.backendUrl, account])}`) ?? '';
const savedDraft = (account: string) =>
  sessionStorage.getItem(`jarvis.chat.draft:${JSON.stringify([config.backendUrl, account])}`) ?? '';

async function openChat() {
  const view = render(<Router><App config={config} /></Router>);
  await screen.findByText('Row 2', {}, { timeout: 8000 });
  // Let the shell's own reads finish, so nothing but the account change can re-render the chat's parent.
  await settle();
  return view;
}

/** Another tab changes the MSAL account; this tab restores its profile until `answerRestore`. The parent does not
 * re-render in between, so the mounted chat is still the previous account's. */
async function changeAccount(account: string | null) {
  auth.account = account;
  auth.held = true;
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'msal.account', newValue: String(account) })); });
}
const answerRestore = () => act(async () => { auth.restored.splice(0).forEach((resolve) => resolve({ name: 'Someone' })); });
/** Delivers the held responses; assertions right after see what arriving did, before anything else re-renders. */
const lateSuccess = () => act(async () => { release.splice(0).forEach((resolve) => resolve()); });
const comeBack = () => act(async () => { window.dispatchEvent(new Event('online')); });

/** Types into the composer, then sends (Enter), queues (Ctrl+Enter) or leaves it as a draft. */
async function type(text: string, then: 'send' | 'queue' | 'draft' = 'send') {
  fireEvent.change(composer(), { target: { value: text } });
  if (then === 'draft') return;
  await act(async () => { fireEvent.keyDown(composer(), { key: 'Enter', ctrlKey: then === 'queue' }); });
}

/** Dan sends one message the server accepts and is still answering, then queues another. */
async function askTwice() {
  await type('First question');
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  await act(async () => { turn!.enqueue(accepted); });
  await type('Waiting question', 'queue');
  expect(recovery('dan')).toContain('Waiting question');
}

it.each(['other', null])('keeps a late catch-up and Dan\'s pending message with Dan when the account becomes %s', async (next) => {
  await openChat();
  await askTwice();
  stored = rows(1, 6);
  hold = (url) => url.searchParams.get('before') === '5';
  await comeBack();
  await vi.waitFor(() => expect(release).toHaveLength(1));

  await changeAccount(next);
  hold = undefined;
  await lateSuccess();
  expect(shows('Row 4'), 'a row that arrived after the change').toBe(0);
  expect(recovery(next ?? 'owner'), 'recovery written for the new account').not.toContain('Waiting question');

  await answerRestore();
  await settle();
  expect(shows('Row 6') + shows('Row 2') + shows('Waiting question'), 'Dan\'s conversation in the new chat').toBe(0);

  await changeAccount('dan');
  await answerRestore();
  await screen.findByText('Row 6');
  expect(screen.getByRole('button', { name: 'Send queued messages' })).not.toBeNull();
  expect(shows('Waiting question')).toBe(1);
  expect(sends).toEqual(['First question']);
});

it('does not send or move a queued message when the running reply ends under another account', async () => {
  await openChat();
  await askTwice();

  await changeAccount('other');
  await act(async () => {
    turn!.enqueue(frame('done', { id: '21', sessionId: '7', role: 'jarvis', text: 'Late reply', model: null, at }));
    turn!.close();
  });
  await settle();

  expect(sends).toEqual(['First question']);
  // Files live only in the mounted composer, so Dan's refused or queued message is not moved into another's draft.
  expect(savedDraft('dan') + savedDraft('other')).not.toContain('Waiting question');
  expect(recovery('dan')).toContain('Waiting question');
  expect(recovery('other')).not.toContain('Waiting question');
  expect(shows('Late reply')).toBe(0);
});

it('leaves the chat as it was when Dan\'s account returns before the parent re-renders', async () => {
  await openChat();
  await askTwice();
  await type('Half written', 'draft');
  stored = rows(1, 6);
  hold = (url) => url.searchParams.get('before') === '5';
  await comeBack();
  await vi.waitFor(() => expect(release).toHaveLength(1));

  await changeAccount('other');
  hold = undefined;
  await lateSuccess();
  expect(screen.queryByLabelText('Message Jarvis')).toBeNull();

  auth.account = 'dan';
  await comeBack();
  await screen.findByText('Row 3');
  for (let id = 2; id <= 6; id += 1) expect(shows(`Row ${id}`), `Row ${id}`).toBe(1);
  expect(composer().value).toBe('Half written');
  expect(shows('Waiting question')).toBe(1);
  expect(screen.queryByText(/account changed|load conversation history/)).toBeNull();
  expect(sends).toEqual(['First question']);
});

it('ends voice with the hidden chat, so Dan does not return to a composer waiting for it', async () => {
  await openChat();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start voice' })); });
  expect(composer().closest('form')!.hidden).toBe(true);

  await changeAccount('other');
  await comeBack();
  expect(shows('Row 2')).toBe(0);
  await changeAccount('dan');
  await answerRestore();

  await screen.findByText('Row 2');
  expect(composer().closest('form')!.hidden).toBe(false);
});

it('keeps a send refused after the change as Dan\'s failed message, not as the shared draft', async () => {
  await openChat();
  hold = (url) => url.pathname.endsWith('/turns');
  await type('First question');
  await vi.waitFor(() => expect(release).toHaveLength(1));

  await changeAccount('other');
  await lateSuccess();

  expect(savedDraft('dan') + savedDraft('other')).not.toContain('First question');
  expect(recovery('dan')).toContain('First question');
  expect(recovery('other')).not.toContain('First question');
});

it('shows the unsent draft only to the account that typed it, never an ownerless one', async () => {
  sessionStorage.setItem('jarvis.chat.draft', 'Words with no owner');
  await openChat();
  expect(composer().value).toBe('');
  await type('Half written', 'draft');

  await changeAccount('other');
  await answerRestore();
  await screen.findByLabelText('Message Jarvis');
  expect(composer().value).toBe('');

  await changeAccount('dan');
  await answerRestore();
  await screen.findByText('Row 2');
  expect(composer().value).toBe('Half written');
});

const unconfirmed = () => screen.queryAllByText(/I lost track of that reply/).length;
const restore = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Restore message' })); });
/** Dan's message as history returns it to him, carrying the ID of the press that sent it. */
const saved = (id: number, text: string, submissionId: string, submissionKind = 'turn') =>
  row(id, text, { role: 'dan', submissionId, submissionKind });

/** Sends words the server never answers, then loses the page. */
async function sendAndReload(view: { unmount(): void }, text = 'First question') {
  hold = (url) => url.pathname.endsWith('/turns');
  await type(text);
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  view.unmount();
  hold = undefined;
  return openChat();
}

it('keeps an unconfirmed send across a reload and resends it only on request, as the same press', async () => {
  await sendAndReload(await openChat());
  expect(shows('First question')).toBe(1);
  expect(unconfirmed()).toBe(1);
  expect(composer().value).toBe('');
  expect(sends, 'nothing is resent on its own').toHaveLength(1);

  // The server had it all along and is still answering it.
  refusal = { error: 'Already received', code: 'submission_received', sourceTurnId: '20', turnId: '20', sessionId: '7' };
  running = [{ sessionId: '7', messageId: '20' }];
  stored = [...rows(1, 2), saved(20, 'First question', pressIds[0]!)];
  await restore();
  await type(composer().value);

  await vi.waitFor(() => expect(turn).toBeDefined());
  await act(async () => { turn!.enqueue(frame('done', { id: '21', sessionId: '7', role: 'jarvis', text: 'The answer', model: null, at })); turn!.close(); });
  await screen.findByText('The answer');
  expect(pressIds[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(pressIds[1]).toBe(pressIds[0]);
  expect(sends).toHaveLength(2);
  expect(shows('First question')).toBe(1);
  expect(unconfirmed()).toBe(0);
  expect(composer().value).toBe('');
  expect(recovery('dan')).toBe('');
});

it('clears restored words once history shows that press was received, and its warning once the reply is there', async () => {
  await sendAndReload(await openChat());
  await restore();
  expect(composer().value).toBe('First question');

  stored = [...rows(1, 2), saved(20, 'First question', pressIds[0]!)];
  await comeBack();
  await settle();

  expect(composer().value).toBe('');
  expect(shows('First question')).toBe(1);
  expect(unconfirmed(), 'the reply is still unconfirmed').toBe(1);
  expect(screen.queryByRole('button', { name: 'Restore message' })).toBeNull();

  stored.push(row(21, 'The answer', { replyToTurnId: '20' }));
  await comeBack();
  await screen.findByText('The answer');
  expect(unconfirmed()).toBe(0);
  expect(sends).toHaveLength(1);
  expect(recovery('dan')).toBe('');
});

const pressEnter = () => act(async () => { fireEvent.keyDown(composer(), { key: 'Enter' }); });
const received = { error: 'Already received', code: 'submission_received', sourceTurnId: '20', sessionId: '7' };

it('takes the same words again as a new press, and only the restored message as the first one', async () => {
  await sendAndReload(await openChat());
  await type('First question');
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(pressIds[1]).not.toBe(pressIds[0]);
  expect(unconfirmed(), 'the first stays unconfirmed').toBe(1);
  await act(async () => {
    turn!.enqueue(frame('user', { id: '22', sessionId: '7', role: 'dan', text: 'First question', model: null, at, submissionId: pressIds[1] }));
    turn!.enqueue(frame('done', { id: '23', sessionId: '7', role: 'jarvis', text: 'Second answer', model: null, at }));
    turn!.close();
  });
  await settle();

  await restore();
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(3));
  expect(pressIds[2]).toBe(pressIds[0]);
});

it('keeps the words Dan typed again when the receipt for the first press arrives late', async () => {
  await sendAndReload(await openChat());
  await restore();
  await type('First question!', 'draft');
  await type('First question', 'draft');

  stored = [...rows(1, 2), saved(20, 'First question', pressIds[0]!)];
  await comeBack();
  await settle();
  expect(composer().value).toBe('First question');

  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(pressIds[1]).toBeDefined();
  expect(pressIds[1]).not.toBe(pressIds[0]);
});

it.each(['a normal reply', 'already received'])(
  'resends a restored message and its file as the same press after a reload, in a new session: %s', async (answer) => {
    const press = '6f1c2a9e-3b4d-4c5e-8f70-112233445566';
    const file = { id: '7a2d3b8f-4c5e-4d6f-9a81-223344556677', name: 'a.txt', contentType: 'text/plain', size: 5 };
    sessionStorage.setItem(`jarvis.chat.recovery.v1:${JSON.stringify([config.backendUrl, 'dan'])}`, JSON.stringify({
      queue: [], savedAt: Date.now(),
      failedTurns: [{ id: 3, text: 'About the file', submissionId: press, attachments: [file],
        error: 'Unconfirmed', partialReply: '', acknowledgment: '' }],
    }));
    const view = await openChat();
    await restore();
    view.unmount();
    await openChat();
    expect(composer().value).toBe('About the file');
    expect(screen.getByRole('list', { name: 'Files to send' }).textContent).toContain('a.txt');

    session = '8';
    if (answer === 'already received') {
      refusal = received;
      stored = [...rows(1, 2), saved(20, 'About the file', press)];
    }
    await pressEnter();
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ text: 'About the file', submissionId: press, attachmentIds: [file.id] });
    expect(posted.at(-1)).toContain('/conversation/sessions/8/turns');
    if (answer === 'a normal reply') {
      await act(async () => {
        turn!.enqueue(frame('user', { id: '20', sessionId: '8', role: 'dan', text: 'About the file', model: null, at, submissionId: press }));
        turn!.enqueue(frame('done', { id: '21', sessionId: '8', role: 'jarvis', text: 'The answer', model: null, at }));
        turn!.close();
      });
    }
    await settle();

    expect(shows('About the file')).toBe(1);
    expect(composer().value).toBe('');
    expect(screen.queryByRole('list', { name: 'Files to send' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore message' })).toBeNull();
    if (answer === 'already received') {
      expect(shows('This draft was already sent. Nothing was sent twice.'), 'until its reply is read').toBe(1);
      stored.push(row(21, 'The answer', { replyToTurnId: '20' }));
      await comeBack();
      await screen.findByText('The answer');
    }
    expect(recovery('dan')).toBe('');
    expect(bodies).toHaveLength(1);
  });

it.each(['accepted', 'already received'])(
  'steers with the restored message\'s own press and with a new one for the same words retyped: %s', async (answer) => {
    await sendAndReload(await openChat());
    await type('Other question');
    await vi.waitFor(() => expect(sends).toHaveLength(2));
    await act(async () => { turn!.enqueue(frame('user', { id: '22', sessionId: '7', role: 'dan', text: 'Other question', model: null, at })); });

    if (answer === 'already received') refusal = received;
    await restore();
    await pressEnter();
    await vi.waitFor(() => expect(sends).toHaveLength(3));
    await settle();
    refusal = undefined;
    await type('First question');
    await vi.waitFor(() => expect(sends).toHaveLength(4));
    await settle();

    expect(posted.filter((request) => request.startsWith('/conversation/sessions/7/steer'))).toHaveLength(2);
    expect(pressIds[2]).toBe(pressIds[0]);
    expect(pressIds[3]).not.toBe(pressIds[0]);
    expect(unconfirmed()).toBe(0);
    expect(composer().value).toBe('');
  });

const textFile = (name: string) => new File(['notes'], name, { type: 'text/plain' });
const attach = (...files: File[]) => act(async () => {
  fireEvent.paste(composer(), { clipboardData: { files, getData: () => '' } });
});
const removeAttachment = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name: `Remove ${name}` })); });
const fileList = () => screen.queryByRole('list', { name: 'Files to send' })?.textContent ?? '';

it.each([
  ['the browser rejects a file', () => attach(new File(['x'], 'tool.exe'))],
  ['an empty selection', () => act(async () => { fireEvent.drop(composer(), { dataTransfer: { types: ['Files'], files: [] } }); })],
  ['the server refuses the upload', () => attach(textFile('refused.txt'))],
  ['a file is added and removed again', async () => { await attach(textFile('extra.txt')); await removeAttachment('extra.txt'); }],
])('resends a restored message as the same press when %s', async (_name, attempt) => {
  await sendAndReload(await openChat());
  await restore();
  await attempt();
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(2));

  expect(pressIds[1]).toBe(pressIds[0]);
  expect(bodies[1]!.attachmentIds).toBeUndefined();
});

it('sends a new press once a file is added to the restored message, and keeps the first warning', async () => {
  await sendAndReload(await openChat());
  await restore();
  await attach(textFile('extra.txt'));
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(2));

  expect(pressIds[1]).not.toBe(pressIds[0]);
  expect(bodies[1]!.attachmentIds).toEqual([uploadedId]);
  expect(unconfirmed()).toBe(1);
});

it('keeps the words and the file Dan is adding when the first press turns out to be received', async () => {
  await sendAndReload(await openChat());
  await restore();
  await attach(textFile('extra.txt'));
  stored = [...rows(1, 2), saved(20, 'First question', pressIds[0]!)];
  await comeBack();
  await settle();

  expect(composer().value).toBe('First question');
  expect(fileList()).toContain('extra.txt');
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(pressIds[1]).not.toBe(pressIds[0]);
});

/** One stored entry stops accepting writes, as a full quota would. */
function failWrites(prefix: string) {
  const write = Storage.prototype.setItem;
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key.startsWith(prefix)) throw new DOMException('Full', 'QuotaExceededError');
    write.call(this, key, value);
  });
}
const press = '6f1c2a9e-3b4d-4c5e-8f70-112233445566';
const seedUnconfirmedFile = () => sessionStorage.setItem(`jarvis.chat.recovery.v1:${JSON.stringify([config.backendUrl, 'dan'])}`,
  JSON.stringify({
    queue: [], savedAt: Date.now(),
    failedTurns: [{ id: 3, text: 'About the file', submissionId: press, error: 'Unconfirmed', partialReply: '',
      acknowledgment: '', attachments: [{ id: uploadedId, name: 'a.txt', contentType: 'text/plain', size: 5 }] }],
  }));

it.each(['Something else', 'About the file'])(
  'holds nothing after a reload when the record could not be saved and Dan then typed "%s"', async (typed) => {
    seedUnconfirmedFile();
    const view = await openChat();
    await restore();
    const full = failWrites('jarvis.chat.recovery.');
    await type('', 'draft');
    await type(typed, 'draft');
    view.unmount();
    full.mockRestore();
    await openChat();

    expect(composer().value).toBe(typed);
    expect(fileList()).toBe('');
    expect(screen.queryByRole('button', { name: 'Restore message' })).not.toBeNull();
    stored = [...rows(1, 2), saved(20, 'About the file', press)];
    await comeBack();
    await settle();
    expect(composer().value).toBe(typed);
    await pressEnter();
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect(pressIds[0]).not.toBe(press);
    expect(bodies[0]!.attachmentIds).toBeUndefined();
  });

it('still offers Restore after a reload when the restored words could not be saved', async () => {
  seedUnconfirmedFile();
  const view = await openChat();
  const full = failWrites('jarvis.chat.draft:');
  await restore();
  view.unmount();
  full.mockRestore();
  await openChat();

  expect(composer().value).toBe('');
  expect(fileList()).toBe('');
  await restore();
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  expect(bodies[0]).toMatchObject({ text: 'About the file', submissionId: press, attachmentIds: [uploadedId] });
});

const uploadedId = '8b3e4c90-5d6f-4e70-8b92-334455667788';
const secondId = '8b3e4c90-5d6f-4e70-8b92-334455667789';
const sentFile = { id: uploadedId, name: 'a.txt', contentType: 'text/plain', size: 5 };
const alreadySent = 'This draft was already sent. Nothing was sent twice.';
/** The first press as history returns it: stored, with its file. */
const storedWithFile = () => [...rows(1, 2),
  { ...saved(20, 'About the file', pressIds[0]!), attachments: [sentFile] } as ReturnType<typeof row>];

/** The next send's answer is lost, and Dan taps "Restore message" on it. */
async function loseAndRestore(text: string) {
  lost = true;
  await type(text);
  await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Restore message' })).not.toBeNull());
  await restore();
  expect(composer().value).toBe(text);
}

/** The server stores Dan's message and file, the answer is lost, and Dan restores both. */
async function loseSendWithFile() {
  const view = await openChat();
  await attach(textFile('a.txt'));
  await loseAndRestore('About the file');
  expect(fileList()).toContain('a.txt');
  return view;
}
const historyConfirms = async () => {
  stored = storedWithFile();
  await comeBack();
  await settle();
};

const draftDetached = 'Removed from this draft: “a.txt” already went with your earlier message. Attach it again to ask about it.';
const heldBack = 'Not sent: “a.txt” already went with your earlier message. Restore this to attach it again or send it without.';

/** Dan's message and file are stored but the answer is lost; while another reply runs, he restores them. */
async function restoreBehindRunningTurn() {
  await openChat();
  await attach(textFile('a.txt'));
  lost = true;
  await type('About the file');
  await screen.findByRole('button', { name: 'Restore message' });
  await answering('Another question', '22');
  await restore();
}
/** Sends words the server accepts and keeps answering. */
async function answering(text: string, id: string) {
  const sent = sends.length;
  await type(text);
  await vi.waitFor(() => expect(sends).toHaveLength(sent + 1));
  await acceptTurn(text, id);
}
const acceptTurn = (text: string, id: string) => act(async () => {
  turn!.enqueue(frame('user', { id, sessionId: '7', role: 'dan', text, model: null, at }));
});
const finishTurn = (id: string) => act(async () => {
  turn!.enqueue(frame('done', { id, sessionId: '7', role: 'jarvis', text: `Answer ${id}`, model: null, at }));
  turn!.close();
});
/** History confirms the first press; coming back also reattaches the running reply, on a new stream. */
async function historyConfirmsDuringReply() {
  replay = () => new Response(new ReadableStream({ start(controller) { turn = controller; } }));
  const streamed = turn;
  await historyConfirms();
  await vi.waitFor(() => expect(turn).not.toBe(streamed), { timeout: 5000 });
}

it('never sends a queued question without the file history shows was already sent', async () => {
  await restoreBehindRunningTurn();
  await type('What does the file say?');
  await type('Unrelated', 'queue');
  await historyConfirmsDuringReply();
  await finishTurn('23');
  await vi.waitFor(() => expect(sends).toHaveLength(3));
  await settle();

  expect(bodies.map(({ text, attachmentIds }) => [text, attachmentIds])).toEqual([
    ['About the file', [uploadedId]], ['Another question', undefined], ['Unrelated', undefined],
  ]);
  expect(shows('What does the file say?')).toBe(1);
  expect(shows(heldBack)).toBe(1);
  expect(auth.deleted).toEqual([]);

  // Dan decides: the words come back without the sent file, and only his Send posts them.
  await acceptTurn('Unrelated', '24');
  await finishTurn('25');
  await restore();
  expect(composer().value).toBe('What does the file say?');
  expect(fileList()).toBe('');
  await pressEnter();
  await vi.waitFor(() => expect(bodies).toHaveLength(4));
  expect(bodies[3]!.attachmentIds).toBeUndefined();
  expect(shows(heldBack)).toBe(0);
});

it('still sends an unchanged queued retry exactly as the first press once history shows it', async () => {
  await restoreBehindRunningTurn();
  await pressEnter();
  await historyConfirmsDuringReply();
  refusal = received;
  await finishTurn('23');
  await vi.waitFor(() => expect(bodies).toHaveLength(3));

  expect(bodies[2]).toEqual(bodies[0]);
  expect(shows(heldBack)).toBe(0);
  expect(auth.deleted).toEqual([]);
});

it('releases a sent file once history confirms the message, even after Dan edited the words', async () => {
  await loseSendWithFile();
  await type('About the file, please', 'draft');
  await historyConfirms();

  expect(composer().value).toBe('About the file, please');
  expect(fileList()).toBe('');
  expect(shows(draftDetached)).toBe(1);
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(shows(draftDetached)).toBe(0);
  expect(bodies[1]!.attachmentIds).toBeUndefined();
  expect(pressIds[1]).not.toBe(pressIds[0]);
  expect(auth.deleted).toEqual([]);
});

it.each(['cleared the restored words', 'changed nothing'])(
  'keeps Dan informed of a sent file when history confirms it and he has %s', async (state) => {
    await loseSendWithFile();
    const cleared = state === 'cleared the restored words';
    if (cleared) await type('', 'draft');
    await historyConfirms();

    expect(composer().value + fileList()).toBe('');
    // Only a file taken from something he was still writing needs saying; a message that was simply sent does not.
    expect(shows(draftDetached)).toBe(cleared ? 1 : 0);
    expect(sends, 'confirmation posts nothing').toHaveLength(1);
    await type('What does the file say?');
    await vi.waitFor(() => expect(sends).toHaveLength(2));
    expect(bodies[1]!.attachmentIds).toBeUndefined();
    expect(pressIds[1]).not.toBe(pressIds[0]);
    expect(auth.deleted).toEqual([]);
  });

it.each(['before', 'after'])('never deletes a sent file Dan removes %s history settles', async (when) => {
  await loseSendWithFile();
  await type('About the file, please', 'draft');
  if (when === 'after') await historyConfirms();
  else await removeAttachment('a.txt');
  if (when === 'before') await historyConfirms();

  expect(composer().value).toBe('About the file, please');
  expect(fileList()).toBe('');
  expect(auth.deleted).toEqual([]);
});

it('keeps a removed sent file on the first message, and Dan\'s shortened words, until history settles', async () => {
  await loseSendWithFile();
  await removeAttachment('a.txt');
  await type('', 'draft');
  await restore();
  expect(fileList()).toContain('a.txt');
  await removeAttachment('a.txt');
  await historyConfirms();

  expect(composer().value, 'without the file it is a new draft').toBe('About the file');
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(bodies[1]!.attachmentIds).toBeUndefined();
  expect(pressIds[1]).not.toBe(pressIds[0]);
  expect(auth.deleted).toEqual([]);
});

it('keeps a new file of the same name apart from the sent one, and still deletes it when removed', async () => {
  await loseSendWithFile();
  await type('About both', 'draft');
  await attach(textFile('a.txt'));
  await historyConfirms();

  expect(screen.getAllByRole('button', { name: 'Remove a.txt' })).toHaveLength(1);
  await removeAttachment('a.txt');
  expect(auth.deleted).toEqual([secondId]);
});

it('only detaches the file of a send the server refused, so the same message can still be restored', async () => {
  await openChat();
  await attach(textFile('a.txt'));
  refusal = { error: 'This session is still answering', code: 'chat_turn_active' };
  await type('About the file');
  await vi.waitFor(() => expect(composer().value).toBe('About the file'));
  await removeAttachment('a.txt');
  await type('', 'draft');
  await restore();

  expect(fileList()).toContain('a.txt');
  expect(auth.deleted).toEqual([]);
});

it('says a pending retry was already sent, without deleting or sending its file again', async () => {
  await loseSendWithFile();
  hold = (url) => url.pathname.endsWith('/turns');
  await pressEnter();
  await vi.waitFor(() => expect(release).toHaveLength(1));
  await historyConfirms();
  hold = undefined;

  expect(bodies[1]).toMatchObject({ submissionId: pressIds[0], attachmentIds: [uploadedId] });
  expect(fileList()).toBe('');
  expect(sends).toHaveLength(2);
  expect(auth.deleted).toEqual([]);
});

it.each(['removed', 'confirmed'])('never deletes or reuses a sent file held by a queued message that is %s', async (outcome) => {
  sessionStorage.setItem(`jarvis.chat.recovery.v1:${JSON.stringify([config.backendUrl, 'dan'])}`, JSON.stringify({
    queue: [], savedAt: Date.now(),
    failedTurns: [{ id: 3, text: 'About the file', submissionId: press, attachments: [sentFile],
      error: 'Unconfirmed', partialReply: '', acknowledgment: '' }],
  }));
  running = [{ sessionId: '7', messageId: '20' }];
  await openChat();
  await restore();
  await type('About the file, again', 'draft');
  await pressEnter();
  expect(screen.getByRole('button', { name: 'Remove queued message: About the file, again' })).not.toBeNull();

  if (outcome === 'confirmed') {
    stored = [...rows(1, 2), { ...saved(20, 'About the file', press), attachments: [sentFile] } as ReturnType<typeof row>];
    await comeBack();
    await settle();
    expect(screen.queryByText('1 file attached')).toBeNull();
  } else {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove queued message: About the file, again' })); });
  }
  expect(auth.deleted).toEqual([]);
});

it('keeps another account away from Dan\'s sent file and its own history', async () => {
  await loseSendWithFile();
  await type('About the file, please', 'draft');
  await changeAccount('other');
  await answerRestore();
  await screen.findByLabelText('Message Jarvis');
  await settle();
  expect(composer().value + fileList()).toBe('');

  await changeAccount('dan');
  await answerRestore();
  await screen.findByText('Row 2');
  await historyConfirms();
  expect(composer().value).toBe('About the file, please');
  expect(fileList()).toBe('');
  expect(auth.deleted).toEqual([]);
});

it('only detaches a sent file that came back after a reload', async () => {
  const view = await loseSendWithFile();
  view.unmount();
  await openChat();
  expect(fileList()).toContain('a.txt');
  await removeAttachment('a.txt');

  expect(auth.deleted).toEqual([]);
});

it('says beside the words that they were already sent when history cannot be read, until the reply is shown', async () => {
  await openChat();
  await loseAndRestore('First question');
  historyDown = true;
  refusal = received;
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  await settle();

  expect(shows(alreadySent)).toBe(1);
  expect(shows('First question')).toBe(1);
  expect(composer().value).toBe('');
  expect(screen.queryByRole('button', { name: 'Restore message' })).toBeNull();

  // Stored, but the server's turn failed: no reply ever follows it.
  historyDown = false;
  stored = [...rows(1, 2), saved(20, 'First question', pressIds[0]!)];
  await comeBack();
  await settle();
  expect(shows(alreadySent)).toBe(1);
  expect(shows('First question')).toBe(1);

  await changeAccount('other');
  await answerRestore();
  await screen.findByLabelText('Message Jarvis');
  expect(shows(alreadySent)).toBe(0);
  await changeAccount('dan');
  await answerRestore();
  await screen.findByText('First question');
  expect(shows(alreadySent)).toBe(1);

  stored.push(row(21, 'The answer', { replyToTurnId: '20' }));
  await comeBack();
  await screen.findByText('The answer');
  expect(shows(alreadySent)).toBe(0);
  expect(sends).toHaveLength(2);
});

it('says an already received correction was sent until history shows it', async () => {
  await openChat();
  await type('First question');
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  await act(async () => { turn!.enqueue(accepted); });
  // A lost correction returns to the composer by itself.
  lost = true;
  await type('Correction');
  await vi.waitFor(() => expect(composer().value).toBe('Correction'));
  historyDown = true;
  refusal = received;
  await pressEnter();
  await vi.waitFor(() => expect(sends).toHaveLength(3));
  await settle();
  expect(shows(alreadySent)).toBe(1);

  historyDown = false;
  stored = [...rows(1, 2), saved(22, 'Correction', pressIds[1]!, 'steer')];
  await comeBack();
  await settle();
  expect(shows(alreadySent)).toBe(0);
  expect(shows('Correction')).toBe(1);
});

const logForm = () => within(screen.getByRole('region', { name: 'Log a lift' }));
const field = (label: string) => (logForm().getByLabelText(label) as HTMLInputElement).value;
const liftButton = (name: string) => logForm().queryByRole('button', { name }) as HTMLButtonElement | null;
const click = (name: string) => act(async () => { fireEvent.click(liftButton(name)!); });

let workouts = 0;
/** Unsaved lifts outlive a page by design, so each case has its own backend. */
async function openWorkout() {
  const backendUrl = `https://lifts-${++workouts}.example.com`;
  render(<Router path="/health?section=track-workout"><App config={{ ...config, backendUrl }} healthEnabled /></Router>);
  await screen.findByRole('button', { name: 'Save lift' }, { timeout: 8000 });
  await settle();
}

async function saveSquat() {
  for (const [label, value] of [['Exercise', 'Squat'], ['Weight (kg)', '100'], ['Reps', '5'], ['Sets', '3']] as const) {
    fireEvent.change(logForm().getByLabelText(label), { target: { value } });
  }
  await click('Save lift');
}
/** Another tab changes the account, and this tab finishes restoring it. */
async function switchTo(account: string) {
  await changeAccount(account);
  await answerRestore();
  await screen.findByRole('button', { name: 'Save lift' });
  await settle();
}

function expectUntouchedForm() {
  expect(field('Exercise') + field('Weight (kg)')).toBe('');
  expect(liftButton('Save lift')!.disabled).toBe(false);
  expect(liftButton('Retry')).toBeNull();
  expect(logForm().queryByText('Lift saved.')).toBeNull();
}

it.each([500, 200])('keeps a lift Dan is saving with Dan while another account is signed in: %s', async (status) => {
  await openWorkout();
  await saveSquat();
  await vi.waitFor(() => expect(lifts).toHaveLength(1));

  await switchTo('other');
  expectUntouchedForm();
  await lifts[0]!.answer(status);
  await settle();
  expectUntouchedForm();

  await switchTo('dan');
  expect(lifts, 'nothing is sent by switching').toHaveLength(1);
  if (status === 200) return expectUntouchedForm();
  expect(field('Exercise')).toBe('Squat');
  await click('Retry');
  await vi.waitFor(() => expect(lifts).toHaveLength(2));
  expect(lifts[1]).toMatchObject({ body: lifts[0]!.body, authorization: 'Bearer token-dan' });
});

it('sends no lift when the account changes while its token is pending', async () => {
  await openWorkout();
  auth.tokens = [];
  await saveSquat();
  await vi.waitFor(() => expect(auth.tokens).not.toHaveLength(0));

  await changeAccount('other');
  await act(async () => { auth.tokens!.splice(0).forEach((answer) => answer()); auth.tokens = null; });
  await settle();
  expect(lifts).toEqual([]);

  await answerRestore();
  await screen.findByRole('button', { name: 'Save lift' });
  expectUntouchedForm();
  await switchTo('dan');
  expect(field('Exercise')).toBe('Squat');
  expect(liftButton('Retry')).not.toBeNull();
});

it('sends no retry from Dan\'s page once the account has changed, before the page is replaced', async () => {
  await openWorkout();
  await saveSquat();
  await vi.waitFor(() => expect(lifts).toHaveLength(1));
  await lifts[0]!.answer(500);

  await changeAccount('other');
  await click('Retry');
  await settle();
  expect(lifts).toHaveLength(1);
});

it('keeps an unsettled lift with Dan across sign-out and another account\'s sign-in', async () => {
  await openWorkout();
  await saveSquat();
  await vi.waitFor(() => expect(lifts).toHaveLength(1));

  await signInAs(null);
  await lifts[0]!.answer(500);
  await signInAs('other');
  expectUntouchedForm();
  await signInAs(null);
  await signInAs('dan');

  expect(field('Exercise')).toBe('Squat');
  expect(liftButton('Retry')).not.toBeNull();
  expect(lifts).toHaveLength(1);
});

/** A sign-out, or a sign-in after one, made in another tab. */
async function signInAs(account: string | null) {
  auth.account = account;
  if (account) localStorage.setItem('jarvis.sign-in-device', '1');
  else localStorage.removeItem('jarvis.sign-in-device');
  await act(async () => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'jarvis.sign-in-device', newValue: account && '1' }));
  });
  await settle();
}

const title = 'Dan private task';
const warning = /could not confirm that “Dan private task” was saved/;
const taskInput = () => screen.queryByPlaceholderText('New task') as HTMLInputElement | null;
const panelButton = (name: string) => screen.queryByRole('button', { name });
const clickIfShown = (name: string) => act(async () => { const button = panelButton(name); if (button) fireEvent.click(button); });
const creates = () => vault.filter(({ method }) => method === 'POST');
const workChoice = () => within(screen.getByRole('group', { name: 'Save to' })).getByRole('button', { name: 'Work' });
const dueDate = () => screen.getByLabelText('Due date') as HTMLInputElement;

/** Dan opens Notes with the task panel and adds a dated Work task, whose reply is still out. */
async function addPrivateTask() {
  render(<Router path="/notes?tasks=1"><App config={config} /></Router>);
  fireEvent.click(await screen.findByRole('button', { name: 'Add a task' }, { timeout: 8000 }));
  fireEvent.change(taskInput()!, { target: { value: title } });
  fireEvent.click(workChoice());
  fireEvent.change(dueDate(), { target: { value: '2026-12-31' } });
  await clickIfShown('Add');
  await vi.waitFor(() => expect(creates()).toHaveLength(1));
}

async function switchAndRestore(account: string) {
  await changeAccount(account);
  await answerRestore();
  await settle();
}

it.each([
  'before the change', 'while the check waits for a token', 'before the new page loads',
  'while the other account is shown', 'once Dan is back',
])('keeps Dan\'s unconfirmed task for Dan alone, to another account and back: reply lost %s', async (lost) => {
  await addPrivateTask();
  if (lost === 'before the change') {
    await answerCreate(503);
    await screen.findByRole('button', { name: 'Check again' });
  }
  if (lost === 'while the check waits for a token') {
    auth.tokens = [];
    await answerCreate(503);
    await vi.waitFor(() => expect(auth.tokens).not.toHaveLength(0));
  }
  await changeAccount('other');
  if (lost === 'before the new page loads') await answerCreate(503);
  await act(async () => { auth.tokens?.splice(0).forEach((answer) => answer()); auth.tokens = null; });
  // Dan's page is still up until the account is restored: its retries must not leave either.
  await settle();
  await clickIfShown('Check again');
  await clickIfShown('Add again');
  await settle();
  await answerRestore();
  await settle();
  if (lost === 'while the other account is shown') await answerCreate(503);

  const others = vault.filter(({ authorization }) => authorization !== 'Bearer token-dan');
  expect(others.filter(({ method, text }) => method !== 'GET' || text.includes('private'))).toEqual([]);
  expect(screen.queryByText(/private task/)).toBeNull();
  expect(taskInput()?.value ?? '').toBe('');

  await switchAndRestore('dan');
  if (lost === 'once Dan is back') {
    expect(taskInput()!.disabled, 'still on its way, so it cannot be added again').toBe(true);
    await answerCreate(503);
  }
  await screen.findByRole('button', { name: 'Check again' });
  expect(screen.getByText(warning)).not.toBeNull();
  expect(taskInput()!.value).toBe(title);
  expect(workChoice().getAttribute('aria-pressed')).toBe('true');
  expect(dueDate().value).toBe('2026-12-31');
  expect(panelButton('Add again')).not.toBeNull();
  expect(creates(), 'nothing is written by switching or returning').toHaveLength(1);

  const before = vault.length;
  await clickIfShown('Check again');
  await vi.waitFor(() => expect(vault.slice(before))
    .toContainEqual({ method: 'GET', authorization: 'Bearer token-dan', text: title }));
  expect(creates()).toHaveLength(1);
});

it.each(['the create succeeded while Dan was away', 'Dan signed out'])('brings no old warning back when %s', async (what) => {
  await addPrivateTask();
  if (what === 'Dan signed out') {
    await answerCreate(503);
    await screen.findByRole('button', { name: 'Check again' });
    await signInAs(null);
    await signInAs('dan');
  } else {
    await switchAndRestore('other');
    await answerCreate(200);
    await switchAndRestore('dan');
  }

  await screen.findByRole('button', { name: 'Add a task' });
  expect(screen.queryByText(warning)).toBeNull();
  expect(taskInput()).toBeNull();
  expect(creates()).toHaveLength(1);
});

it('keeps an unconfirmed send with Dan across an account switch', async () => {
  await openChat();
  hold = (url) => url.pathname.endsWith('/turns');
  await type('First question');
  await vi.waitFor(() => expect(sends).toHaveLength(1));

  await changeAccount('other');
  await answerRestore();
  await screen.findByLabelText('Message Jarvis');
  await settle();
  expect(shows('First question') + unconfirmed()).toBe(0);
  expect(recovery('other')).not.toContain('First question');

  await changeAccount('dan');
  await answerRestore();
  await screen.findByText('Row 2');
  expect(shows('First question')).toBe(1);
  expect(unconfirmed()).toBe(1);
  expect(sends).toHaveLength(1);
});

it('keeps an unconfirmed correction to a running reply across a reload', async () => {
  const view = await openChat();
  await type('First question');
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  await act(async () => { turn!.enqueue(accepted); });
  hold = (url) => url.pathname.endsWith('/steer');
  await type('Correction');
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  view.unmount();
  hold = undefined;
  await openChat();

  expect(shows('Correction')).toBe(1);
  expect(unconfirmed()).toBe(1);
  expect(pressIds[1]).toBeDefined();
  expect(sends).toHaveLength(2);

  stored = [...rows(1, 2), saved(22, 'Correction', pressIds[1]!, 'steer')];
  await comeBack();
  await settle();
  expect(shows('Correction')).toBe(1);
  expect(unconfirmed(), 'a stored correction needs no warning').toBe(0);
});

it.each(['first message', 'next message', 'correction'])(
  'sends nothing for a %s when the account changes while its token is pending', async (kind) => {
    await openChat();
    if (kind !== 'first message') {
      await type('Earlier question');
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      await act(async () => {
        turn!.enqueue(accepted);
        if (kind === 'next message') {
          turn!.enqueue(frame('done', { id: '21', sessionId: '7', role: 'jarvis', text: 'Earlier answer', model: null, at }));
          turn!.close();
        }
      });
      await settle();
    }
    const before = posted.length;
    auth.tokens = [];
    await type('Dan only');
    await vi.waitFor(() => expect(auth.tokens).not.toHaveLength(0));

    await changeAccount('other');
    await act(async () => { auth.tokens!.splice(0).forEach((answer) => answer()); auth.tokens = null; });
    await settle();

    expect(posted.slice(before).filter((request) => request.startsWith('/conversation/'))).toEqual([]);
    expect(recovery('dan')).toContain('Dan only');
    expect(recovery('other') + savedDraft('other')).not.toContain('Dan only');
  });

it('ignores a late older page after the account changes', async () => {
  await openChat();
  hold = (url) => url.searchParams.get('before') === '2';
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load older history' })); });
  await vi.waitFor(() => expect(release).toHaveLength(1));

  await changeAccount('other');
  await lateSuccess();
  expect(shows('Row 1')).toBe(0);
});

it('ignores a late reply found after its replay was evicted once the account changes', async () => {
  await openChat();
  await type('First question');
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  stored = [...rows(1, 2), row(20, 'First question', { role: 'dan' }), row(21, 'The answer', { replyToTurnId: '20' })];
  replay = () => new Response('{}', { status: 404 });
  hold = (url) => url.pathname === '/conversation/history';
  await act(async () => {
    turn!.enqueue(frame('user', { id: '20', sessionId: '7', role: 'dan', text: 'First question', model: null, at }));
    turn!.close();
  });
  await vi.waitFor(() => expect(release).toHaveLength(1), { timeout: 8000 });

  await changeAccount('other');
  await lateSuccess();
  expect(shows('The answer')).toBe(0);
});

it('ignores a late response after sign-out in another tab and keeps Dan\'s pending message', async () => {
  await openChat();
  await askTwice();
  stored = rows(1, 6);
  hold = (url) => url.searchParams.get('before') === '5';
  await comeBack();
  await vi.waitFor(() => expect(release).toHaveLength(1));

  localStorage.removeItem('jarvis.sign-in-device');
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'jarvis.sign-in-device', newValue: null })); });
  expect(screen.queryByLabelText('Message Jarvis')).toBeNull();
  const reads = vi.mocked(backendFetch).mock.calls.length;
  hold = undefined;
  await lateSuccess();
  expect(shows('Row 4')).toBe(0);
  await settle();
  expect(vi.mocked(backendFetch).mock.calls.length, 'requests after sign-out').toBe(reads);

  await act(async () => {
    localStorage.setItem('jarvis.sign-in-device', '1');
    window.dispatchEvent(new StorageEvent('storage', { key: 'jarvis.sign-in-device', newValue: '1' }));
  });
  await screen.findByText('Row 6');
  expect(shows('Waiting question')).toBe(1);
  expect(screen.getByRole('button', { name: 'Send queued messages' })).not.toBeNull();
});
