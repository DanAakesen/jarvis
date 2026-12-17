import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { conversationModule } from '../core/conversation.js';
import type { ConversationStore } from '../core/conversation-store.js';
import { coreModule } from '../core/index.js';
import type { ConversationSummary, ConversationSummaryStore } from '../database/conversation-summary-store.js';
import { createLogger } from '../logging.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const OWNER = config.auth.ownerObjectId;
const OTHER = '99999999-9999-4999-8999-999999999999';
const OWNER_TOKEN = 'owner.jwt.sig';
const OTHER_TOKEN = 'other.jwt.sig';
const OWNER_HEADERS = { authorization: `Bearer ${OWNER_TOKEN}` };
const OTHER_HEADERS = { authorization: `Bearer ${OTHER_TOKEN}` };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function makeApp(options: {
  summaryStore?: ConversationSummaryStore | null;
  latestMessage?: { id: string; at: Date } | null;
}) {
  const getHistory = vi.fn(async () => ({
    messages: options.latestMessage
      ? [{
        id: options.latestMessage.id,
        sessionId: 'chat-1',
        channel: 'chat' as const,
        language: 'en' as const,
        role: 'dan' as const,
        text: 'Latest message',
        model: null,
        at: options.latestMessage.at,
        interrupted: false,
        voiceMinutes: null,
        toolCalls: [],
        attachments: [],
      }]
      : [],
    hasMore: false,
    nextCursor: null,
  }));
  const conversationStore = {
    getHistory,
  } as unknown as ConversationStore;
  const app = buildApp(
    config,
    createLogger({ ...config, logLevel: 'silent' } as typeof config),
    {
      auth: async (token) => (token === OWNER_TOKEN
        ? { objectId: OWNER, tenantId: config.auth.tenantId, displayName: 'Dan' }
        : token === OTHER_TOKEN
          ? { objectId: OTHER, tenantId: config.auth.tenantId, displayName: 'Other' }
          : null),
      modules: [coreModule, conversationModule],
      conversationStore,
      ...(options.summaryStore !== undefined ? { conversationSummaryStore: options.summaryStore ?? undefined } : {}),
    },
  );
  cleanups.push(() => app.close());
  return { app, getHistory };
}

function makeSummary(throughMessageId: string): ConversationSummary {
  return {
    version: 3,
    fromMessageId: '1',
    throughMessageId,
    messageCount: 18,
    summary: 'Compact summary of recent threads.',
    openItems: 'Follow up on calendar defaults.',
    model: 'gpt-5-mini',
    createdAt: '2026-04-15T08:00:00.000Z',
  };
}

describe('GET /conversation/summary freshness lookup failure', () => {
  it('never calls a stored summary current when the latest message could not be read', async () => {
    const summaryStore: ConversationSummaryStore = {
      latest: vi.fn(async () => makeSummary('10')),
      usedSince: vi.fn(async () => 0),
      create: vi.fn(),
    };
    const { app, getHistory } = makeApp({ summaryStore, latestMessage: null });
    getHistory.mockRejectedValueOnce(new Error('history down'));
    await app.ready();
    const response = await app.inject({ method: 'GET', url: '/conversation/summary', headers: OWNER_HEADERS });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ state: 'unverified', freshnessVerified: false, latestMessageId: null });
  });
});

describe('GET /conversation/summary (Item 6 read-only memory summary)', () => {
  it('distinguishes empty, current, outdated, and unavailable states, enforces 403/no-store, and never triggers generation', async () => {
    const createSummary = vi.fn();
    let currentSummary: ConversationSummary | null = null;
    const summaryStore: ConversationSummaryStore = {
      latest: vi.fn(async () => currentSummary),
      usedSince: vi.fn(async () => 1),
      create: createSummary,
    };

    // Empty state
    const emptyCase = makeApp({ summaryStore, latestMessage: { id: '10', at: new Date('2026-04-15T08:00:00.000Z') } });
    await emptyCase.app.ready();
    const forbidden = await emptyCase.app.inject({
      method: 'GET',
      url: '/conversation/summary',
      headers: OTHER_HEADERS,
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.headers['cache-control']).toBe('private, no-store');

    const emptyRes = await emptyCase.app.inject({
      method: 'GET',
      url: '/conversation/summary',
      headers: OWNER_HEADERS,
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.headers['cache-control']).toBe('private, no-store');
    expect(emptyRes.json()).toMatchObject({
      summary: null,
      state: 'empty',
      updatedAt: null,
      latestMessageId: '10',
      freshnessVerified: true,
      readOnly: true,
      budget: { usedLast24h: 1 },
    });
    expect(createSummary).not.toHaveBeenCalled();

    // Current state (throughMessageId === latestMessage.id)
    currentSummary = makeSummary('10');
    const currentRes = await emptyCase.app.inject({
      method: 'GET',
      url: '/conversation/summary',
      headers: OWNER_HEADERS,
    });
    expect(currentRes.statusCode).toBe(200);
    expect(currentRes.json()).toMatchObject({
      state: 'current',
      updatedAt: '2026-04-15T08:00:00.000Z',
      latestMessageId: '10',
      freshnessVerified: true,
      readOnly: true,
    });
    expect(createSummary).not.toHaveBeenCalled();

    // Outdated state (latestMessage.id > throughMessageId)
    const outdatedCase = makeApp({
      summaryStore,
      latestMessage: { id: '25', at: new Date('2026-04-15T09:15:00.000Z') },
    });
    await outdatedCase.app.ready();
    const outdatedRes = await outdatedCase.app.inject({
      method: 'GET',
      url: '/conversation/summary',
      headers: OWNER_HEADERS,
    });
    expect(outdatedRes.statusCode).toBe(200);
    expect(outdatedRes.json()).toMatchObject({
      state: 'outdated',
      updatedAt: '2026-04-15T08:00:00.000Z',
      latestMessageId: '25',
      freshnessVerified: true,
      readOnly: true,
    });
    expect(createSummary).not.toHaveBeenCalled();

    // Unavailable state (no summary store -> 503 with state: 'unavailable')
    const unavailableCase = makeApp({ summaryStore: null });
    await unavailableCase.app.ready();
    const unavailableRes = await unavailableCase.app.inject({
      method: 'GET',
      url: '/conversation/summary',
      headers: OWNER_HEADERS,
    });
    expect(unavailableRes.statusCode).toBe(503);
    expect(unavailableRes.json()).toMatchObject({
      state: 'unavailable',
      error: 'Conversation summary is unavailable',
    });
  });
});
