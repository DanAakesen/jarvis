import { defaultTiboResetWatch, type XWatch } from '@jarvis/contracts';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsPage } from './SettingsPage';
import { ThemePreferenceProvider } from './theme-preference';

const baseSettings = {
  identity: { description: '' }, appearance: { theme: 'system' }, jarvis: { model: 'test', reasoning: 'low' },
  personality: { tone: 'direct', responseStyle: 'concise', customInstructions: '' },
  voice: { minimizeWindowsOnVoiceStart: false }, codex: { model: 'test', reasoning: 'low' }, copilot: { model: 'test' },
  global: { maxParallelTasks: 1, screenShareDailyFrameCap: 10 },
  newProjects: { owner: '', visibility: 'private', templatesRepository: '', defaultAgent: 'codex',
    policy: 'deliver_pr', maxParallelTasks: 1, defaultBranch: 'main' },
};
const options = {
  themes: ['system'], jarvisModels: ['test'], reasoningEfforts: ['low'], personalityTones: ['direct'],
  personalityResponseStyles: ['concise'], codexModels: ['test'], codexReasoningEfforts: ['low'], copilotModels: ['test'],
  projectVisibilities: ['private'], projectAgents: ['codex'], projectPolicies: ['deliver_pr'],
};
const phoneUpdate: XWatch = { ...defaultTiboResetWatch, delivery: 'inbox' };
const serverWatch: XWatch = { id: 'server', handle: null, interest: 'News from the other device', delivery: 'inbox', enabled: true };

function openSettings({ conflict = false, legacy = false, usageFailed = false } = {}) {
  let stored: readonly XWatch[] = [defaultTiboResetWatch];
  const patches: { settings: { xWatchlist: { watches: XWatch[] } }; expectedXWatches: XWatch[] }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === '/settings/x-usage') {
      if (usageFailed) return new Response(null, { status: 500 });
      return Response.json({ month: '2026-12', watches: [{ id: defaultTiboResetWatch.id, postReads: 3, estimatedUsd: 0.015 }] });
    }
    if (path !== '/settings') return Response.json({ recipes: [] });
    if (init?.method === 'PATCH') {
      const patch = JSON.parse(String(init.body));
      patches.push(patch);
      if (conflict && patches.length === 1) { stored = [phoneUpdate, serverWatch]; return new Response(null, { status: 409 }); }
      stored = patch.settings.xWatchlist.watches;
    }
    return Response.json({ settings: { ...baseSettings, ...(legacy ? {} : { xWatchlist: { watches: stored } }) }, options, credentials: [] });
  }));
  const token = async () => 'fixture';
  render(<ThemePreferenceProvider enabled={false} backendUrl={null} getAccessToken={token}>
    <SettingsPage backendUrl="https://settings.example.test" getAccessToken={token} />
  </ThemePreferenceProvider>);
  return patches;
}
afterEach(() => vi.unstubAllGlobals());

it('creates person and topic watches through the global settings endpoint and preserves independent settings drafts', async () => {
  const patches = openSettings();
  expect(await screen.findByText(/\$0\.015 Â· 3 post reads/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Identity and role description'), { target: { value: 'Unsaved identity' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add person or topic' }));
  expect((screen.getByLabelText('How should Jarvis tell me?') as HTMLSelectElement).value).toBe('inbox');
  fireEvent.change(screen.getByLabelText('X handle'), { target: { value: '@Example' } });
  fireEvent.change(screen.getByLabelText('What should Jarvis look for?'), { target: { value: '  Product releases ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save entry' }));
  await screen.findByText('@example');
  const person = { id: expect.stringMatching(/^[\da-f-]{36}$/u), handle: 'example', interest: 'Product releases', delivery: 'inbox', enabled: true };
  expect(patches[0]).toEqual({ expectedXWatches: [defaultTiboResetWatch], settings: { xWatchlist: { watches: [defaultTiboResetWatch, person] } } });
  expect((screen.getByLabelText('Identity and role description') as HTMLTextAreaElement).value).toBe('Unsaved identity');
  fireEvent.click(screen.getByRole('button', { name: 'Add person or topic' }));
  fireEvent.change(screen.getByLabelText('Entry type'), { target: { value: 'topic' } });
  expect(screen.queryByLabelText('X handle')).toBeNull();
  fireEvent.change(screen.getByLabelText('What should Jarvis look for?'), { target: { value: 'Space launches' } });
  fireEvent.change(screen.getByLabelText('How should Jarvis tell me?'), { target: { value: 'push' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save entry' }));
  await screen.findByText('Space launches');
  expect(patches[1]?.settings.xWatchlist.watches.at(-1)).toMatchObject({ handle: null, delivery: 'push', interest: 'Space launches' });
});

it('retries the edited interest while preserving the phone’s new delivery choice and additional entry', async () => {
  const patches = openSettings({ conflict: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit @thsottiaux' }));
  fireEvent.change(screen.getByLabelText('What should Jarvis look for?'), { target: { value: 'New limits' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save entry' }));
  await screen.findByText(/list changed on another device/);
  expect((screen.getByLabelText('What should Jarvis look for?') as HTMLInputElement).value).toBe('New limits');
  expect(screen.getByText(serverWatch.interest)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save entry' }));
  await screen.findByText('Saved.');
  expect(patches[1]).toEqual({ expectedXWatches: [phoneUpdate, serverWatch], settings: { xWatchlist: {
    watches: [{ ...phoneUpdate, interest: 'New limits' }, serverWatch],
  } } });
  fireEvent.click(screen.getByRole('button', { name: 'Pause @thsottiaux' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Resume @thsottiaux' }));
  await screen.findByText('Resumed.');
  fireEvent.click(screen.getByRole('button', { name: 'Remove @thsottiaux' }));
  await waitFor(() => expect(screen.queryByText('@thsottiaux')).toBeNull());
  expect(patches.at(-1)?.settings.xWatchlist.watches).toEqual([serverWatch]);
});

it('keeps watches usable when usage is unavailable', async () => {
  openSettings({ usageFailed: true });
  expect(await screen.findByRole('button', { name: 'Retry usage' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Edit @thsottiaux' })).toBeTruthy();
});

it('shows availability explicitly on older backends', async () => {
  openSettings({ legacy: true });
  expect(await screen.findByText('People and topics on X are unavailable on this backend.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Add person or topic' })).toBeNull();
});
