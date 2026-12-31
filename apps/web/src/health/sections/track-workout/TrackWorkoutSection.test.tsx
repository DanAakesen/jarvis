// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { healthQuerySources } from '@jarvis/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import TrackWorkoutSection from './TrackWorkoutSection';

const entry = {
  id: '11111111-1111-4111-8111-111111111111', exerciseName: 'Bench', weightKg: 60, reps: 5, sets: 3,
  performedAt: '2026-12-01T08:00:00.000Z', deletedAt: null, updatedAt: '2026-12-01T08:00:00.000Z', revision: 1,
};
const pages = vi.hoisted(() => ({
  status: 'ready', items: [] as unknown[], error: null, hasMore: false, loadingMore: false, capped: false,
  reload: () => {}, loadMore: () => {},
}));
vi.mock('../../ui/useHealthPages', () => ({ useHealthPages: () => pages }));
afterEach(() => vi.unstubAllGlobals());

const getAccessToken = async () => 'fixture';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function open() {
  pages.items = [entry];
  return render(<TrackWorkoutSection backendUrl="https://api.example.test" getAccessToken={getAccessToken}
    sources={[healthQuerySources.lifts]} refreshVersion={0} period={{ startDate: '2026-12-01', endDate: '2026-12-01' }}
    onPeriodChange={() => {}} />);
}

function held() {
  const requests: Array<{ method: string; body: string; signal: AbortSignal; reply: (response: Response) => Promise<void> }> = [];
  vi.stubGlobal('fetch', vi.fn((_input: unknown, init: RequestInit) => new Promise<Response>((resolve) => {
    requests.push({
      method: init.method!, body: String(init.body ?? ''), signal: init.signal!,
      reply: (response) => act(async () => { resolve(response); await new Promise((done) => setTimeout(done, 0)); }),
    });
  })));
  return requests;
}

const logForm = () => within(screen.getByRole('region', { name: 'Log a lift' }));
const input = (label: string) => logForm().getByLabelText(label) as HTMLInputElement;
const save = () => logForm().getByRole('button', { name: 'Save lift' }) as HTMLButtonElement;

function fillSquat() {
  for (const [label, value] of [['Exercise', 'Squat'], ['Weight (kg)', '100'], ['Reps', '5'], ['Sets', '3']] as const) {
    fireEvent.change(input(label), { target: { value } });
  }
}

it('keeps a pending save through navigation and retries the same draft with the same key', async () => {
  const requests = held();
  const first = open();
  fillSquat();
  fireEvent.click(save());
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  first.unmount();
  expect(requests[0]!.signal.aborted).toBe(false);

  open();
  expect(input('Exercise').value).toBe('Squat');
  expect(save().disabled).toBe(true);
  await requests[0]!.reply(json({ error: 'The save outcome is unknown.' }, 500));
  fireEvent.click(logForm().getByRole('button', { name: 'Retry' }));
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]!.body).toBe(requests[0]!.body);
  await requests[1]!.reply(json({ entry, replayed: true }));
  expect(logForm().getByText('Lift saved.')).not.toBeNull();
});

it('lets a create and a history edit finish independently', async () => {
  const requests = held();
  open();
  fillSquat();
  fireEvent.click(save());
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]!.signal.aborted).toBe(false);

  await requests[1]!.reply(json({ entry }));
  await requests[0]!.reply(json({ entry, replayed: false }));
  expect(save().disabled).toBe(false);
  expect((screen.getByRole('button', { name: 'Edit' }) as HTMLButtonElement).disabled).toBe(false);
});

it('offers Retry only for the failed action still in front of Dan', async () => {
  const requests = held();
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  await requests[0]!.reply(json({ error: 'Delete failed.' }, 500));
  expect(screen.getByRole('button', { name: 'Retry' })).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const editor = screen.getByRole('button', { name: 'Save changes' }).closest('form')!;
  fireEvent.change(within(editor).getByLabelText('Exercise'), { target: { value: '   ' } });
  fireEvent.submit(editor);
  expect(screen.getByText('Check the exercise name, weight, reps and sets.')).not.toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(requests).toHaveLength(1);
});
