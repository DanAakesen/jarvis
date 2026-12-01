import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerConversationDraftRoutes } from './conversation-drafts.js';
import type { ConversationStore } from './conversation-store.js';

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
