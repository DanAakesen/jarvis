// Marker parity, backend side. `check-passage-handoff-parity.mjs` stages this file beside the backend commit that serves the
// stopped-passage marker on the shared draft and runs it with that backend's own vitest. The backend's real draft routes and
// its real marker book (`DraftHandoffs`, the SHA-256 digest) serve what Dan's two devices read; the Windows app's own draft
// hand-off module (`apps/windows/src/chat/draft-handoff.ts`, the one the Chat draft hook uses) verifies and joins it.
//
// Real: the draft routes, the marker book and its digest, the revision rule (a store that answers like the backend's), and the
// Windows module that decides whether a marker is proof. Simulated: the tool route's own recording of the marker, which the
// backend's windows-passage-tool suite covers, so the write here is the append followed by the same `record` call. The Chat
// draft hook itself is not run here (it needs a browser); `check-chat-draft-collision.cjs` runs it in hidden Chromium.
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { appendToChatDraft, registerConversationDraftRoutes } from './conversation-drafts.js';
import { DraftHandoffs, draftHandoffDigest } from './draft-handoff.js';

type Draft = { text: string; revision: number };
type Windows = {
  verifiedPassage(base: Draft | null, remote: Draft, marker: unknown): Promise<{ id: string; passage: string } | null>;
  joinPassage(local: string, base: Draft, remote: Draft, proof: { id: string; passage: string }, seen: readonly string[]): string | null;
  plainDraft(value: Draft): Draft;
};
const windows: Windows = await import(/* @vite-ignore */ new URL('../../../windows/src/chat/draft-handoff.ts', import.meta.url).href);

const owner = 'owner-marker';
const passage = 'Headcount: hiring is paused until the Q4 review. Naïve café — 日本語 “quoted”.';

async function setup(start: Draft) {
  const draft = { ...start };
  const app = Fastify();
  app.decorate('ownerObjectId', owner);
  app.decorate('draftHandoffs', new DraftHandoffs());
  app.addHook('onRequest', async request => { request.principal = { objectId: owner, tabId: 'marker', displayName: 'Marker' } as never; });
  app.decorate('conversationStore', {
    readDraft: async () => ({ ...draft }),
    writeDraft: async (_owner: string, text: string, expectedRevision: number) => {
      if (expectedRevision !== draft.revision) return { applied: false, draft: { ...draft } };
      draft.text = text; draft.revision += 1;
      return { applied: true, draft: { ...draft } };
    },
  } as never);
  registerConversationDraftRoutes(app);
  const get = async () => (await app.inject({ method: 'GET', url: '/conversation/draft' })).json();
  const put = async (text: string, expectedRevision: number) => app.inject({ method: 'PUT', url: '/conversation/draft', payload: { text, expectedRevision } });
  // What the passage tool does: append under the revision check, then name the one revision the passage made.
  const addPassage = async (stopId: string, text = passage) => {
    const base = draft.revision;
    const store = {
      readDraft: (o: string) => (app.conversationStore as any).readDraft(o),
      writeDraft: async (o: string, next: string, expected: number) => {
        const written = await (app.conversationStore as any).writeDraft(o, next, expected);
        if (written.applied) app.draftHandoffs.record(o, { id: stopId, baseRevision: expected, digest: draftHandoffDigest(text) }, written.draft.revision);
        return written;
      },
    };
    expect(await appendToChatDraft(store as never, owner, text)).toBe(true);
    expect(draft.revision).toBe(base + 1);
  };
  return { app, get, put, addPassage, draft };
}

describe('what the backend serves for a stopped passage, as the Windows draft hand-off reads it', () => {
  it('is proof for the next revision of a draft Dan last saw, on a read and on the 409 of a save that missed it', async () => {
    const { app, get, put, addPassage } = await setup({ text: 'Mail to Eva:', revision: 3 });
    const base = { text: 'Mail to Eva:', revision: 3 };
    await addPassage('stop-1');

    const read = await get();
    expect(read.handoff).toEqual({ id: 'stop-1', baseRevision: 3, digest: draftHandoffDigest(passage) });
    const proof = await windows.verifiedPassage(base, windows.plainDraft(read), read.handoff);
    expect(proof).toEqual({ id: 'stop-1', passage });
    expect(windows.joinPassage('Mail to Eva: and thanks', base, read, proof!, [])).toBe(`Mail to Eva: and thanks\n\n${passage}`);

    const conflict = await put('Mail to Eva: typed here', 3);
    expect(conflict.statusCode).toBe(409);
    const body = conflict.json();
    expect(await windows.verifiedPassage(base, windows.plainDraft(body), body.handoff)).toEqual({ id: 'stop-1', passage });
    await app.close();
  });

  it('takes a blank draft as the passage alone', async () => {
    const { app, get, addPassage } = await setup({ text: '', revision: 0 });
    await addPassage('stop-2');
    const read = await get();
    expect(read.text).toBe(passage);
    expect(await windows.verifiedPassage({ text: '', revision: 0 }, windows.plainDraft(read), read.handoff)).toEqual({ id: 'stop-2', passage });
    await app.close();
  });

  it('is no proof for a pasted paragraph, a later edit, another base, or a marker that does not match the text', async () => {
    const { app, get, put, addPassage } = await setup({ text: 'Mail to Eva:', revision: 3 });
    const base = { text: 'Mail to Eva:', revision: 3 };

    // The same words typed on the iPhone carry no marker, however they are shaped.
    const typed = await put(`Mail to Eva:\n\n${passage}`, 3);
    expect(typed.statusCode).toBe(200);
    const pasted = await get();
    expect(pasted.handoff).toBeUndefined();
    expect(await windows.verifiedPassage(base, windows.plainDraft(pasted), pasted.handoff)).toBeNull();
    await app.close();

    const next = await setup({ text: 'Mail to Eva:', revision: 3 });
    await next.addPassage('stop-3');
    const read = await next.get();
    // A marker whose digest belongs to other words, a base the backend did not build on, and text that is not base plus passage.
    expect(await windows.verifiedPassage(base, windows.plainDraft(read), { ...read.handoff, digest: draftHandoffDigest('other words') })).toBeNull();
    expect(await windows.verifiedPassage({ text: 'Mail to Eva:', revision: 2 }, windows.plainDraft(read), read.handoff)).toBeNull();
    expect(await windows.verifiedPassage({ text: 'Mail to Ewa:', revision: 3 }, windows.plainDraft(read), read.handoff)).toBeNull();
    expect(await windows.verifiedPassage(base, windows.plainDraft(read), undefined)).toBeNull();
    // Any later write, from either device, ends the marker for good.
    expect((await next.put(`${read.text} more`, read.revision)).statusCode).toBe(200);
    const later = await next.get();
    expect(later.handoff).toBeUndefined();
    expect(await windows.verifiedPassage(base, windows.plainDraft(later), later.handoff)).toBeNull();
    await next.app.close();
  });
});
