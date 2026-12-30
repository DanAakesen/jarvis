// @vitest-environment jsdom
import type { PublicClientApplication } from '@azure/msal-browser';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { ConversationHistory } from './ConversationHistory';
import type { PublicConfig } from '../config/public-config';

const turns = vi.hoisted(() => [] as Array<{
  text: string; files: string[] | undefined; press: string | undefined; finish: (reply: unknown) => void; fail: (reason: Error) => void;
}>);

vi.mock('./VoiceControls', () => ({ VoiceControls: () => null }));
vi.mock('./conversation-history', async (original) => ({
  ...await original<typeof import('./conversation-history')>(),
  createChatSession: async () => ({ id: '1' }),
  loadActiveChatTurns: async () => [],
  loadConversationHistory: async () => ({ messages: [], nextCursor: null }),
  sendChatTurn: (...args: unknown[]) => new Promise((finish, fail) => {
    turns.push({ text: args[3] as string, files: args[11] as string[] | undefined, press: args[18] as string | undefined, finish, fail });
  }),
}));
vi.mock('./chat-attachments', async (original) => ({
  ...await original<typeof import('./chat-attachments')>(),
  uploadAttachment: async (_token: unknown, _config: unknown, file: File) =>
    ({ id: `id-${file.name}`, name: file.name, contentType: file.type, size: file.size, status: 'ready' }),
  deleteAttachment: async () => {},
}));

const config = { backendUrl: 'https://api.example.test' } as PublicConfig;
const composer = () => screen.getByLabelText('Message Jarvis') as HTMLTextAreaElement;
const chips = () => screen.queryByRole('list', { name: 'Files to send' })?.textContent ?? '';

async function attach(name: string) {
  const file = new File(['notes'], name, { type: 'text/plain' });
  await act(async () => { fireEvent.paste(composer(), { clipboardData: { files: [file], getData: () => '' } }); });
}

async function send(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  await act(async () => { fireEvent.keyDown(composer(), { key: 'Enter' }); });
}

it('keeps a failed turn and its files apart from the draft being typed', async () => {
  render(<MemoryRouter><ConversationHistory client={{} as PublicClientApplication} config={config}
    getAccessToken={async () => 'fixture'} /></MemoryRouter>);
  await attach('a.txt');
  await send('About A');
  await vi.waitFor(() => expect(turns).toHaveLength(1));
  fireEvent.change(composer(), { target: { value: 'About B' } });
  await attach('b.txt');
  await act(async () => { turns[0]!.fail(new Error('Jarvis could not save that message.')); });

  expect(composer().value).toBe('About B');
  expect(chips()).toContain('b.txt');
  expect(chips()).not.toContain('a.txt');
  const restore = () => screen.getByRole('button', { name: 'Restore message' }) as HTMLButtonElement;
  expect(restore().disabled).toBe(true);

  await send('About B');
  await vi.waitFor(() => expect(turns).toHaveLength(2));
  expect(turns[1]).toMatchObject({ text: 'About B', files: ['id-b.txt'] });
  await act(async () => { turns[1]!.finish({ id: '9', sessionId: '1', role: 'jarvis', text: 'Done', at: '2026-12-01T08:00:00.000Z' }); });

  fireEvent.click(restore());
  expect(composer().value).toBe('About A');
  expect(within(screen.getByRole('list', { name: 'Files to send' })).getByText('a.txt')).not.toBeNull();
  await act(async () => { fireEvent.keyDown(composer(), { key: 'Enter' }); });
  await vi.waitFor(() => expect(turns).toHaveLength(3));
  expect(turns[2]).toMatchObject({ text: 'About A', files: ['id-a.txt'] });
  expect(turns[2]!.press, 'the same words and files are the same press').toBe(turns[0]!.press);
  expect(turns[1]!.press).not.toBe(turns[0]!.press);
  expect(screen.queryByRole('button', { name: 'Restore message' })).toBeNull();

  // Auto-restored into an empty composer, then one file is removed: it was sent, so it is only detached and the
  // original message stays whole. Sending without it is a new press.
  await act(async () => { turns[2]!.fail(new Error('Jarvis could not save that message.')); });
  expect(composer().value).toBe('About A');
  fireEvent.click(screen.getByRole('button', { name: 'Remove a.txt' }));
  fireEvent.change(composer(), { target: { value: '' } });
  fireEvent.click(restore());
  expect(composer().value).toBe('About A');
  expect(chips()).toContain('a.txt');
  fireEvent.click(screen.getByRole('button', { name: 'Remove a.txt' }));
  await act(async () => { fireEvent.keyDown(composer(), { key: 'Enter' }); });
  await vi.waitFor(() => expect(turns).toHaveLength(4));
  expect(turns[3]!.files).toBeUndefined();
  expect(turns[3]!.press, 'without the file it is a new press').not.toBe(turns[2]!.press);
});
