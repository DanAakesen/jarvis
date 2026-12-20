import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerPassageHandoffRoute, type PassageSource } from './passage-handoff.js';
import type { ConversationStore } from './conversation-store.js';

it('hands a passage to the owner draft only for the owner, maps each outcome to its own status and never caches', async () => {
  const app = Fastify();
  const owner = '680ff741-4f3c-4a0f-84f4-d77304ff5fbe';
  let draft = { text: 'Hi Maja,', revision: 3 };
  const readDraft = vi.fn(async () => draft);
  const writeDraft = vi.fn(async (_owner: string, text: string, revision: number) => {
    if (revision !== draft.revision) return { applied: false, draft };
    draft = { text, revision: revision + 1 };
    return { applied: true, draft };
  });
  const windowsBrowser: PassageSource = {
    resolvePassage: vi.fn(async () => ({ status: 'current' as const, text: 'Budget risk.' })),
    passageShareStands: vi.fn(() => true),
  };
  app.decorate('ownerObjectId', owner);
  app.decorate('conversationStore', { readDraft, writeDraft } as unknown as ConversationStore);
  app.decorate('workspaceCommands', { windowsBrowser } as never);
  app.addHook('onRequest', async request => {
    const identity = request.headers.authorization;
    request.principal = identity ? { objectId: identity, tenantId: 'fixture', displayName: 'Fixture' } : null;
  });
  registerPassageHandoffRoute(app);
  try {
    const url = '/conversation/draft/passage';
    const payload = { expectedRevision: 3, workspaceSessionId: 'ws-1', tabId: 'tab-1', stopId: 'stop-1' };
    for (const identity of ['', 'another-owner']) {
      expect((await app.inject({ method: 'POST', url, headers: { authorization: identity }, payload })).statusCode).toBe(403);
    }
    expect(windowsBrowser.resolvePassage).not.toHaveBeenCalled();
    const headers = { authorization: owner };
    for (const invalid of [{ ...payload, expectedRevision: -1 }, { ...payload, stopId: '' },
      { expectedRevision: 3, workspaceSessionId: 'ws-1', tabId: 'tab-1' }]) {
      expect((await app.inject({ method: 'POST', url, headers, payload: invalid })).statusCode).toBe(400);
    }

    // Only what the Windows app confirmed can reach the draft; text sent along by the caller is dropped.
    const handed = await app.inject({ method: 'POST', url, headers, payload: { ...payload, text: 'typed by the caller' } });
    expect(handed.statusCode).toBe(200);
    expect(handed.headers['cache-control']).toBe('no-store');
    expect(handed.json()).toEqual({ status: 'handed_off', draft: { text: 'Hi Maja,\n\nBudget risk.', revision: 4 } });
    expect(windowsBrowser.resolvePassage).toHaveBeenCalledWith(owner, { workspaceSessionId: 'ws-1', tabId: 'tab-1', stopId: 'stop-1' }, expect.any(AbortSignal));

    // A repeat with the old revision is a draft conflict and reads nothing.
    const repeat = await app.inject({ method: 'POST', url, headers, payload });
    expect(repeat.statusCode).toBe(409);
    expect(repeat.json()).toEqual({ status: 'conflict', draft });
    expect(windowsBrowser.resolvePassage).toHaveBeenCalledTimes(1);

    vi.mocked(windowsBrowser.passageShareStands).mockReturnValueOnce(false);
    const ended = await app.inject({ method: 'POST', url, headers, payload: { ...payload, expectedRevision: 4 } });
    expect(ended.statusCode).toBe(410);
    expect(ended.json()).toEqual({ status: 'unavailable', draft });
    expect(writeDraft).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});
