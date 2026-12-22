import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import {
  appendPassageToChatDraft, appendToChatDraft, holdsPassage, noStoredDraft, registerConversationDraftRoutes, sendDraft,
} from './conversation-drafts.js';
import type { ConversationStore } from './conversation-store.js';
import { draftHandoffDigest } from './draft-handoff.js';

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
  // With a handoff the stop, the passage digest and where it starts go into the very write that makes the revision.
  draft.revision = 4;
  expect(await appendPassageToChatDraft(store, 'o', 'new words', () => true, 4, { id: 'stop-7' })).toMatchObject({ outcome: 'added', draft: { revision: 5 } });
  expect(writeDraft).toHaveBeenLastCalledWith('o', 'To: Bo\n\nstart\n\nart\n\nnew words', 4, {
    exact: true, handoff: { id: 'stop-7', digest: draftHandoffDigest('new words'), start: 'To: Bo\n\nstart\n\nart'.length + 2 },
  });
  Object.assign(draft, { text: 'To: Bo\n\nstart\n\nart', revision: 4 });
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
  // What the proof vouches for is the policy's decision: an older revision it does not vouch for stays whole, and a send of the draft
  // itself clears it as before; a repeat is refused.
  const further = { ...added, revision: 3 };
  expect(sendDraft(further, 1, '9', () => undefined)).toEqual({ next: { text: 'A\n\nP', revision: 3, sentRevision: 1, sentMessageId: '9' } });
  expect(sendDraft(added, 2, '9', proof)).toEqual({ next: { text: '', revision: 3, sentRevision: 2, sentMessageId: '9' } });
  expect(sendDraft({ ...noStoredDraft, text: 'P', revision: 3, sentRevision: 1, sentMessageId: '9' }, 1, '10', proof)).toEqual({
    refused: { sentRevision: 1, messageId: '9' },
  });
  // An older revision names the message that holds the newer sent revision, not a copy of its own.
  expect(sendDraft({ ...noStoredDraft, text: '', revision: 4, sentRevision: 3, sentMessageId: '9' }, 1, '10')).toEqual({
    refused: { sentRevision: 3, sentMessageId: '9' },
  });
});

it('refuses the intermediate composite once the revision it was built from was sent, by identity alone', () => {
  const composite = { text: 'A\n\nP', revision: 2, sentRevision: null, sentMessageId: null, handoffRevision: 2 };
  const proof = (_draft: unknown, sent: number) => (sent === 1 ? 'P' : undefined);
  // A at 1 is sent after the passage made revision 2: P stays at 3 and revision 2 is superseded.
  const cut = sendDraft(composite, 1, '9', proof);
  expect(cut).toEqual({ next: { text: 'P', revision: 3, sentRevision: 1, sentMessageId: '9', supersededRevision: 2 } });
  const afterCut = { ...(cut as { next: NonNullable<typeof composite> }).next, handoffRevision: 2 };
  // The stale composite is refused with the message that holds A and the revision the draft is at now. Nothing is recorded.
  expect(sendDraft(afterCut, 2, '10', proof)).toEqual({ refused: { sentRevision: 1, sentMessageId: '9', currentRevision: 3 } });
  // The current draft, a new message and any other older revision are not held back, and no text is compared.
  expect(sendDraft(afterCut, 3, '10', proof)).toMatchObject({ next: { text: '', revision: 4, sentRevision: 3, sentMessageId: '10' } });
  expect(sendDraft(afterCut, 0, '10', proof)).toEqual({ next: null });
  // Dan edited on top of the composite before A was sent: the composite is still superseded, and his edit is kept untouched because the
  // policy vouches for nothing once the provenance is no longer of the current revision.
  const edited = { ...composite, text: 'A\n\nP\n\nB', revision: 3 };
  const kept = sendDraft(edited, 1, '9', () => undefined);
  expect(kept).toEqual({ next: { text: 'A\n\nP\n\nB', revision: 3, sentRevision: 1, sentMessageId: '9', supersededRevision: 2 } });
  expect(sendDraft({ ...edited, sentRevision: 1, sentMessageId: '9', supersededRevision: 2 }, 2, '10', proof)).toEqual({
    refused: { sentRevision: 1, sentMessageId: '9', currentRevision: 3 },
  });
  // A passage that was not the revision after the sent one supersedes nothing, and an ordinary edit never does.
  expect(sendDraft({ ...edited, handoffRevision: 5 }, 1, '9', () => undefined)).toEqual({ next: { text: 'A\n\nP\n\nB', revision: 3, sentRevision: 1, sentMessageId: '9' } });
  expect(sendDraft({ text: 'A\n\nP', revision: 2, sentRevision: null, sentMessageId: null }, 1, '9')).toEqual({
    next: { text: 'A\n\nP', revision: 2, sentRevision: 1, sentMessageId: '9' },
  });
  // The opposite order: sending the composite first clears the draft, and a send of A is then at or before the sent revision.
  const first = sendDraft(composite, 2, '9', proof) as { next: typeof composite };
  expect(first.next).toMatchObject({ text: '', revision: 3, sentRevision: 2 });
  expect(sendDraft({ ...first.next, handoffRevision: 2 }, 1, '10', proof)).toEqual({ refused: { sentRevision: 2, sentMessageId: '9' } });
});

it('refuses every intermediate composite of an unbroken run of passages once the revision before the first was sent', () => {
  // A at 1, then P and Q added one after another: the row at revision 3 holds A, P and Q, and its run began after revision 1.
  const run = { text: 'A\n\nP\n\nQ', revision: 3, sentRevision: null, sentMessageId: null, handoffRevision: 3, handoffBase: 1 };
  const proof = (_draft: unknown, sent: number) => (sent === 1 ? 'P\n\nQ' : sent === 2 ? 'Q' : undefined);
  const cut = sendDraft(run, 1, '9', proof) as { next: typeof run };
  expect(cut.next).toEqual({ text: 'P\n\nQ', revision: 4, sentRevision: 1, sentMessageId: '9', supersededRevision: 3 });
  const after = { ...cut.next, handoffRevision: 3, handoffBase: 1 };
  // A with P (2) and A with P and Q (3) are both held back with the message that holds A; the current draft and a new message are not.
  for (const stale of [2, 3]) {
    expect(sendDraft(after, stale, '10', proof)).toEqual({ refused: { sentRevision: 1, sentMessageId: '9', currentRevision: 4 } });
  }
  expect(sendDraft(after, 4, '10', proof)).toMatchObject({ next: { text: '', revision: 5, sentRevision: 4, sentMessageId: '10' } });
  expect(sendDraft(after, 0, '10', proof)).toEqual({ next: null });
  // The opposite order: A with P goes first and leaves Q. A is then older than what was sent, and A with P and Q is still superseded.
  const composite = sendDraft(run, 2, '9', proof) as { next: typeof run };
  expect(composite.next).toEqual({ text: 'Q', revision: 4, sentRevision: 2, sentMessageId: '9', supersededRevision: 3 });
  const rest = { ...composite.next, handoffRevision: 3, handoffBase: 1 };
  expect(sendDraft(rest, 1, '10', proof)).toEqual({ refused: { sentRevision: 2, sentMessageId: '9' } });
  expect(sendDraft(rest, 3, '10', proof)).toEqual({ refused: { sentRevision: 2, sentMessageId: '9', currentRevision: 4 } });
  // A revision before the run, or after it, supersedes nothing.
  expect(sendDraft({ ...run, handoffBase: 2 }, 1, '9', () => undefined)).toEqual({
    next: { text: 'A\n\nP\n\nQ', revision: 3, sentRevision: 1, sentMessageId: '9' },
  });
});

it('refuses the composites of a chain before Dan\'s own edit, and only those, next to the chain after it', () => {
  // A at 1, P at 2, Dan's edit B at 3, Q at 4: the chain before the edit covers 1 to 2, the one after it 3 to 4.
  const draft = {
    text: 'B\n\nQ', revision: 4, sentRevision: null, sentMessageId: null,
    handoffRevision: 4, handoffBase: 3, earlierHandoffs: [{ base: 1, last: 2 }],
  };
  const proof = (_draft: unknown, sent: number) => (sent === 3 ? 'Q' : undefined);
  // A is accepted late: the draft stays whole, and A with P (2) is superseded even though the latest run does not reach back to it.
  const late = sendDraft(draft, 1, '9', proof) as { next: typeof draft };
  expect(late.next).toEqual({ text: 'B\n\nQ', revision: 4, sentRevision: 1, sentMessageId: '9', supersededRevision: 2 });
  const after = { ...late.next, handoffRevision: 4, handoffBase: 3, earlierHandoffs: [{ base: 1, last: 2 }] };
  expect(sendDraft(after, 2, '10', proof)).toEqual({ refused: { sentRevision: 1, sentMessageId: '9', currentRevision: 4 } });
  // Dan's edit (3) and the draft (4) are not held back, and the edit still cuts what was added after it.
  expect(sendDraft(after, 4, '10', proof)).toMatchObject({ next: { text: '', revision: 5, sentRevision: 4 } });
  expect(sendDraft(after, 3, '10', proof)).toEqual({
    next: { text: 'Q', revision: 5, sentRevision: 3, sentMessageId: '10', supersededRevision: 4 },
  });
});

it('moves a composite it cannot cut to a new revision, keeping its whole text, so an in-flight request for the old one is refused', () => {
  // The send of A at 1 is accepted, and the draft is the composite at 2, but nothing vouches for where P starts.
  const draft = { text: 'A\n\nP', revision: 2, sentRevision: null, sentMessageId: null, handoffRevision: 2, handoffBase: 1 };
  const bumped = sendDraft(draft, 1, '9', () => undefined) as { next: typeof draft };
  expect(bumped.next).toEqual({ text: 'A\n\nP', revision: 3, sentRevision: 1, sentMessageId: '9', supersededRevision: 2 });
  // The composite that was in flight is now an older, superseded revision: refused, never sent as a second copy of A.
  const after = { ...bumped.next, handoffRevision: 2, handoffBase: 1 };
  expect(sendDraft(after, 2, '10', () => undefined)).toEqual({ refused: { sentRevision: 1, sentMessageId: '9', currentRevision: 3 } });
  // The whole text is still what the draft sends, at the revision it is at now.
  expect(sendDraft(after, 3, '10', () => undefined)).toMatchObject({ next: { text: '', revision: 4, sentRevision: 3 } });
  // The same for a chain of several passages: the draft is the last revision of the chain whichever revision inside it was sent.
  const middle = { text: 'A\n\nP\n\nQ', revision: 3, sentRevision: null, sentMessageId: null, handoffRevision: 3, handoffBase: 1 };
  expect(sendDraft(middle, 1, '9', () => undefined)).toEqual({
    next: { text: 'A\n\nP\n\nQ', revision: 4, sentRevision: 1, sentMessageId: '9', supersededRevision: 3 },
  });
  // A draft that already moved past the chain's last revision keeps its revision, and a sent revision outside every chain changes nothing.
  expect(sendDraft({ ...draft, revision: 3 }, 1, '9', () => undefined)).toEqual({
    next: { text: 'A\n\nP', revision: 3, sentRevision: 1, sentMessageId: '9', supersededRevision: 2 },
  });
  expect(sendDraft({ ...draft, handoffBase: 2 }, 1, '9', () => undefined)).toEqual({
    next: { text: 'A\n\nP', revision: 2, sentRevision: 1, sentMessageId: '9' },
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
