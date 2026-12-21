import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import {
  appendPassageToChatDraft, appendToChatDraft, holdsPassage, noStoredDraft, registerConversationDraftRoutes, sendDraft,
} from './conversation-drafts.js';
import type { ConversationStore } from './conversation-store.js';

it('appends a passage to the shared draft without sending, overwriting or duplicating', async () => {
  const owner = 'owner';
  const draft = { text: 'To: Bo Bruun\n\nCould you confirm?', revision: 3 };
  const writeDraft = vi.fn(async (_owner: string, text: string, expectedRevision: number) => {
    if (expectedRevision !== draft.revision) return { applied: false, draft: { ...draft } };
    Object.assign(draft, { text, revision: expectedRevision + 1 });
    return { applied: true, draft: { ...draft } };
  });
  const store = { readDraft: vi.fn(async () => ({ ...draft })), writeDraft };
  expect(await appendToChatDraft(store, owner, 'Item 120.')).toBe(true);
  expect(draft).toEqual({ text: 'To: Bo Bruun\n\nCould you confirm?\n\nItem 120.', revision: 4 });
  // Already there: nothing is written again.
  expect(await appendToChatDraft(store, owner, 'Item 120.')).toBe(true);
  expect(writeDraft).toHaveBeenCalledTimes(1);
  // A change from another device between the read and the write is kept, and the passage still lands.
  store.readDraft.mockImplementationOnce(async () => {
    const seen = { ...draft };
    Object.assign(draft, { text: `${draft.text}\n\nSent from the phone.`, revision: draft.revision + 1 });
    return seen;
  });
  expect(await appendToChatDraft(store, owner, 'Item 121.')).toBe(true);
  expect(draft.text).toBe('To: Bo Bruun\n\nCould you confirm?\n\nItem 120.\n\nSent from the phone.\n\nItem 121.');
  // An empty draft takes the passage alone.
  Object.assign(draft, { text: ' \n', revision: 9 });
  expect(await appendToChatDraft(store, owner, 'Item 122.')).toBe(true);
  expect(draft.text).toBe('Item 122.');
});

it('leaves the shared draft alone when the passage is not permitted, does not fit, keeps moving, or there is no store', async () => {
  const draft = { text: 'x'.repeat(19_990), revision: 3 };
  const writeDraft = vi.fn(async () => ({ applied: true, draft }));
  const store = { readDraft: vi.fn(async () => ({ ...draft })), writeDraft };
  expect(await appendToChatDraft(store, 'owner', 'Item 120.')).toBe(false);
  expect(await appendToChatDraft(store, 'owner', '')).toBe(false);
  expect(await appendToChatDraft({ ...store, readDraft: async () => ({ text: '', revision: 1 }) }, 'owner', 'Item 120.', () => false)).toBe(false);
  expect(await appendToChatDraft(undefined, 'owner', 'Item 120.')).toBe(false);
  expect(writeDraft).not.toHaveBeenCalled();
  // A draft that changes on every attempt ends the handoff as not delivered, after a few tries.
  let revision = 0;
  const moving = {
    readDraft: async () => ({ text: '', revision }),
    writeDraft: vi.fn(async () => ({ applied: false, draft: { text: '', revision: ++revision } })),
  };
  expect(await appendToChatDraft(moving, 'owner', 'Item 120.')).toBe(false);
  expect(moving.writeDraft).toHaveBeenCalledTimes(3);
});

it('delivers into the exact draft revision it was asked for and never merges into a draft that moved on', async () => {
  const draft = { text: 'To: Bo Bruun\n\nCould you confirm?', revision: 3 };
  const writeDraft = vi.fn(async (_owner: string, text: string, expectedRevision: number) => {
    if (expectedRevision !== draft.revision) return { applied: false, draft: { ...draft } };
    Object.assign(draft, { text, revision: expectedRevision + 1 });
    return { applied: true, draft: { ...draft } };
  });
  const store = { readDraft: vi.fn(async () => ({ ...draft })), writeDraft };
  // Typed or sent on another device since the expected revision: the draft is left as it is.
  expect(await appendToChatDraft(store, 'owner', 'Item 120.', () => true, 2)).toBe(false);
  Object.assign(draft, { text: '', revision: 4 });
  expect(await appendToChatDraft(store, 'owner', 'Item 120.', () => true, 3)).toBe(false);
  expect(writeDraft).not.toHaveBeenCalled();
  expect(draft).toEqual({ text: '', revision: 4 });
  // The race between the read and the write is not retried either.
  store.readDraft.mockImplementationOnce(async () => {
    const seen = { ...draft };
    Object.assign(draft, { text: 'Typed meanwhile', revision: 5 });
    return seen;
  });
  expect(await appendToChatDraft(store, 'owner', 'Item 120.', () => true, 4)).toBe(false);
  expect(writeDraft).toHaveBeenCalledTimes(1);
  expect(draft).toEqual({ text: 'Typed meanwhile', revision: 5 });
  // The exact revision takes it once, and a repeat finds it already there.
  expect(await appendToChatDraft(store, 'owner', 'Item 120.', () => true, 5)).toBe(true);
  expect(await appendToChatDraft(store, 'owner', 'Item 120.', () => true, 6)).toBe(true);
  expect(draft).toEqual({ text: 'Typed meanwhile\n\nItem 120.', revision: 6 });
  expect(writeDraft).toHaveBeenCalledTimes(2);
  // An identical append that lost the write to this one finds the text already there and adds nothing.
  store.readDraft.mockImplementationOnce(async () => ({ text: 'Typed meanwhile', revision: 5 }));
  expect(await appendToChatDraft(store, 'owner', 'Item 120.', () => true, 5)).toBe(true);
  expect(writeDraft).toHaveBeenCalledTimes(3);
  expect(draft).toEqual({ text: 'Typed meanwhile\n\nItem 120.', revision: 6 });
});

it('takes only a whole block for the passage, never words inside other words or longer blocks', () => {
  expect(holdsPassage('start', 'art')).toBe(false);
  expect(holdsPassage('Item 1200. And more', 'Item 120.')).toBe(false);
  expect(holdsPassage('Note: Item 120. (copied)', 'Item 120.')).toBe(false);
  expect(holdsPassage('Item 120.', 'Item 120.')).toBe(true);
  expect(holdsPassage('A\n\nItem 120.\n', 'Item 120.')).toBe(true);
  expect(holdsPassage('Item 120.\n\nA', 'Item 120.')).toBe(true);
  expect(holdsPassage('A\n\nItem 120.\n\nB', 'Item 120.')).toBe(true);
  expect(holdsPassage('anything', ' ')).toBe(false);
});

it('claims an append only for the write it made, and reports words already there as present', async () => {
  const draft = { text: 'To: Bo\n\nstart', revision: 3 };
  const writeDraft = vi.fn(async (_owner: string, text: string, expected: number, options?: { exact?: boolean }) => {
    if (expected !== draft.revision) return { applied: !options?.exact && expected < draft.revision && text === draft.text, draft: { ...draft } };
    Object.assign(draft, { text, revision: expected + 1 });
    return { applied: true, draft: { ...draft } };
  });
  const store = { readDraft: vi.fn(async () => ({ ...draft })), writeDraft };
  // 'art' occurs in 'start' only inside a word: it is added, and the write is exact so no other writer's revision can be claimed.
  expect(await appendPassageToChatDraft(store, 'o', 'art', () => true, 3)).toEqual({
    outcome: 'added', draft: { text: 'To: Bo\n\nstart\n\nart', revision: 4 }, start: 'To: Bo\n\nstart'.length + 2,
  });
  expect(writeDraft).toHaveBeenLastCalledWith('o', 'To: Bo\n\nstart\n\nart', 3, { exact: true });
  // The same words saved by another device between this read and write are theirs: present, never added, nothing claimed.
  store.readDraft.mockImplementationOnce(async () => ({ text: 'To: Bo\n\nstart', revision: 3 }));
  expect(await appendPassageToChatDraft(store, 'o', 'art', () => true, 3)).toEqual({ outcome: 'present', draft: { text: 'To: Bo\n\nstart\n\nart', revision: 4 } });
  // An empty or blank draft takes the passage alone, from the start of the text.
  Object.assign(draft, { text: ' \n', revision: 9 });
  expect(await appendPassageToChatDraft(store, 'o', 'art')).toEqual({ outcome: 'added', draft: { text: 'art', revision: 10 }, start: 0 });
});

it('does not take a draft sent in between for the passage, whatever its words contain', async () => {
  // The pinned revision was sent: the cleared draft that follows holds other words that merely contain the passage.
  const sentThenTyped = { text: 'start', revision: 5 };
  const writeDraft = vi.fn();
  const store = { readDraft: async () => sentThenTyped, writeDraft };
  expect(await appendPassageToChatDraft(store, 'o', 'art', () => true, 4)).toEqual({ outcome: 'refused' });
  expect(await appendToChatDraft(store, 'o', 'art', () => true, 4)).toBe(false);
  expect(writeDraft).not.toHaveBeenCalled();
});

it('keeps the passage alone when a send of the revision before it commits, only on proof, and records the sent revision', () => {
  const added = { text: 'A\n\nP', revision: 2, sentRevision: null, sentMessageId: null };
  const proof = vi.fn((_draft: { text: string; revision: number }, sent: number) => (sent === 1 ? 'P' : undefined));
  expect(sendDraft(added, 1, '9', proof)).toEqual({ next: { text: 'P', revision: 3, sentRevision: 1, sentMessageId: '9' } });
  expect(proof).toHaveBeenCalledWith({ text: 'A\n\nP', revision: 2, sentRevision: null, sentMessageId: null }, 1);
  // Without proof the draft stays whole, as for any older revision.
  expect(sendDraft(added, 1, '9')).toEqual({ next: { text: 'A\n\nP', revision: 2, sentRevision: 1, sentMessageId: '9' } });
  expect(sendDraft(added, 1, '9', () => undefined)).toEqual({ next: { text: 'A\n\nP', revision: 2, sentRevision: 1, sentMessageId: '9' } });
  // Only the revision directly before is asked about; a send of the draft itself clears it as before; a repeat is refused.
  const further = { ...added, revision: 3 };
  expect(sendDraft(further, 1, '9', proof)).toEqual({ next: { text: 'A\n\nP', revision: 3, sentRevision: 1, sentMessageId: '9' } });
  expect(sendDraft(added, 2, '9', proof)).toEqual({ next: { text: '', revision: 3, sentRevision: 2, sentMessageId: '9' } });
  expect(sendDraft({ ...noStoredDraft, text: 'P', revision: 3, sentRevision: 1, sentMessageId: '9' }, 1, '10', proof)).toEqual({
    refused: { sentRevision: 1, messageId: '9' },
  });
});

it('serves private draft text only to its owner and returns the winning revision on conflict', async () => {
  const app = Fastify();
  const owner = '680ff741-4f3c-4a0f-84f4-d77304ff5fbe';
  const current = { text: ' phone edit\n', revision: 3 };
  const readDraft = vi.fn(async () => current);
  const writeDraft = vi.fn(async () => ({ applied: false, draft: current }));
  app.decorate('ownerObjectId', owner);
  app.decorate('conversationStore', { readDraft, writeDraft } as unknown as ConversationStore);
  app.addHook('onRequest', async request => {
    const identity = request.headers.authorization;
    request.principal = identity ? { objectId: identity, tenantId: 'fixture', displayName: 'Fixture' } : null;
  });
  registerConversationDraftRoutes(app);
  try {
    const url = '/conversation/draft';
    const payload = { expectedRevision: 2, text: '' };
    for (const identity of ['', 'another-owner']) {
      const headers = { authorization: identity };
      expect((await app.inject({ method: 'GET', url, headers })).statusCode).toBe(403);
      expect((await app.inject({ method: 'PUT', url, headers, payload })).statusCode).toBe(403);
    }
    expect(readDraft).not.toHaveBeenCalled();
    expect(writeDraft).not.toHaveBeenCalled();
    const headers = { authorization: owner };
    const response = await app.inject({ method: 'GET', url, headers });
    expect(response.json()).toEqual(current);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(readDraft).toHaveBeenCalledWith(owner);
    const put = (body: object) => app.inject({ method: 'PUT', url, headers, payload: body });
    for (const invalid of [{ text: '' }, { ...payload, expectedRevision: null }, { ...payload, text: null },
      { ...payload, expectedRevision: -1 }, { ...payload, text: 'x'.repeat(20_001) }]) {
      expect((await put(invalid)).statusCode).toBe(400);
    }
    const stale = await put(payload);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual(current);
    expect(writeDraft).toHaveBeenCalledWith(owner, '', 2);
    writeDraft.mockResolvedValueOnce({ applied: true, draft: { text: '', revision: 4 } });
    const cleared = await put({ expectedRevision: 3, text: '' });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ text: '', revision: 4 });
  } finally { await app.close(); }
});
