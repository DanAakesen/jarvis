import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { createInboxStore } from '../inbox/store.js';
import { memoryVault } from '../pi/brain/brain.testkit.js';
import { createProactiveInboxView, registerProactiveInboxRoutes } from './inbox-view.js';
import { createMemoryProactiveStore, type FindingInput } from './store.js';

const owner = '11111111-1111-4111-8111-111111111111';
const signal = new AbortController().signal;
const noteId = '1111aaaa';

const finding = (dedupeKey: string, title: string, body: string): FindingInput => ({
  dedupeKey, title, body, category: 'news', ownerRequested: true, urgency: 'normal', dueAt: null, evidence: [], runId: null,
});

async function setup() {
  const inbox = createInboxStore({ vault: memoryVault() });
  const { items } = createMemoryProactiveStore();
  const note = (await inbox.create({ id: noteId, title: 'Padel night', note: 'Ask who is in' }, signal)).item;
  const nudge = await items.upsertFinding(finding(`inbox:${noteId}`, 'Padel night', 'The court opens Friday.'));
  const flight = await items.upsertFinding(finding('flight', 'Flight check-in', 'Check-in is open.'));
  const view = createProactiveInboxView({ items, inbox });
  return { inbox, items, note, nudge, flight, view };
}

describe('proactive inbox view', () => {
  it('shows a capture and its linked finding once, reachable by either id', async () => {
    const { view, nudge, flight } = await setup();
    const { cards } = await view.list('open', 50, signal);
    expect(cards.map(({ id }) => id).sort()).toEqual([`capture:${noteId}`, `finding:${flight.id}`].sort());
    const capture = cards.find(({ capture }) => capture)!;
    expect(capture).toMatchObject({ reason: 'The court opens Friday.', findingIds: [nudge.id], state: 'open' });
    expect(JSON.stringify(cards)).not.toContain('<!--');
    expect(await view.get(nudge.id, signal)).toEqual(capture);
    expect(await view.get(`capture:${noteId}`, signal)).toEqual(capture);
    // Each card's raw subject.id opens that card.
    for (const card of cards) expect(await view.get(card.subject.id, signal)).toEqual(card);
  });

  it('keeps the attached item when a newer finding arrives and reports a changed one as stale', async () => {
    const { view, items, inbox, note, flight } = await setup();
    const { cards } = await view.list('open', 50, signal);
    const flightRef = cards.find(({ finding }) => finding?.id === flight.id)!.subject;
    const captureRef = cards.find(({ capture }) => capture)!.subject;
    await items.upsertFinding(finding('newer', 'Newer alert', 'Something else.'));

    expect(await view.resolveSubject(flightRef, signal)).toMatchObject({ data: { title: 'Flight check-in' }, finding: { itemId: flight.id } });
    expect(await view.resolveSubject(captureRef, signal)).toMatchObject({ captureId: noteId, data: { title: 'Padel night' } });

    await items.upsertFinding(finding('flight', 'Flight check-in', 'The flight moved.'));
    expect(await view.resolveSubject(flightRef, signal)).toBe('stale');
    await inbox.close(note.path, 'done', signal);
    expect(await view.resolveSubject(captureRef, signal)).toBe('stale');
  });

  it('moves closed captures and dismissed findings to history without a second entry for the nudge', async () => {
    const { view, items, inbox, note, flight } = await setup();
    await inbox.close(note.path, 'done', signal);
    await items.applyFeedback(flight.id, 'dismiss');
    expect((await view.list('open', 50, signal)).cards).toEqual([]);
    const history = (await view.list('history', 50, signal)).cards;
    expect(history.map(({ id, state }) => [id, state]).sort()).toEqual(
      [[`capture:${noteId}`, 'closed'], [`finding:${flight.id}`, 'dismissed']].sort());
  });

  it('serves only the owner and refuses unknown items and queries', async () => {
    const { view } = await setup();
    const app = Fastify();
    app.addHook('preHandler', async (request) => {
      request.principal = { objectId: request.headers['x-test-owner'] as string } as never;
    });
    registerProactiveInboxRoutes(app, view, owner);
    const get = (url: string, caller = owner) => app.inject({ url, headers: { 'x-test-owner': caller } });
    try {
      const list = (await get('/proactive/inbox')).json();
      expect(list).toMatchObject({ chatSubject: true, truncated: false });
      expect(list.cards).toHaveLength(2);
      expect((await get(`/proactive/inbox/${list.cards[0].subject.id}`)).json()).toEqual({ card: list.cards[0], chatSubject: true });
      expect((await get('/proactive/inbox', '22222222-2222-4222-8222-222222222222')).statusCode).toBe(403);
      expect((await get('/proactive/inbox?limit=0')).statusCode).toBe(400);
      expect((await get('/proactive/inbox?state=open')).statusCode).toBe(400);
      expect((await get('/proactive/inbox/capture:ffffffff')).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
