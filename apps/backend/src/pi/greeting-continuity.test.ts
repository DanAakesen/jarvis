import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import type { ConversationHistoryMessage } from '../core/conversation-store.js';
import type { NowFeedSnapshot } from '../database/now-feed-store.js';
import type { PiSituationView } from './situation.js';
import {
  buildVoiceStartupGreeting,
  createOwnerGreetingContinuity,
  isAloudSafeText,
  selectBriefingItems,
} from './greeting-continuity.js';

function makeSituation(overrides: Partial<PiSituationView> = {}): PiSituationView {
  return {
    asOf: '2026-04-15T07:30:00Z',
    source: 'stored',
    revision: 3,
    freshSources: ['calendar', 'todos', 'mail'],
    staleSources: [],
    disabledSources: [],
    watchWarning: undefined,
    state: {
      summary: 'Design review at 10:00 and release prep',
      facts: [
        {
          id: 'cal-1',
          source: 'calendar',
          text: 'Design review at 10:00',
          observedAt: '2026-04-15T07:00:00Z',
          stale: false,
        },
        {
          id: 'mail-1',
          source: 'mail',
          text: 'Private clinic blood test invoice from doctor',
          observedAt: '2026-04-15T07:10:00Z',
          stale: false,
        },
      ],
      followUps: [
        {
          id: 'fu-1',
          text: 'Decide on Q3 API design',
          dueAt: '2026-04-15',
        },
      ],
      sources: {},
    },
    ...overrides,
  };
}

function makeNowFeed(overrides: Partial<NowFeedSnapshot> = {}): NowFeedSnapshot {
  return {
    asOf: '2026-04-15T07:30:00Z',
    running: [
      {
        id: 'run-1',
        title: 'Finish voice continuity PR',
        project: 'jarvis',
        activity: 'running',
        startedAt: '2026-04-15T07:00:00Z',
      },
    ],
    items: [],
    ...overrides,
  };
}

describe('owner shared greeting and continuity', () => {
  it('filters sensitive sources and text from spoken voice startup greetings while keeping safe agenda and work items', () => {
    const { items, freshness } = selectBriefingItems({
      situation: makeSituation(),
      nowFeed: makeNowFeed(),
      vaultContext: '[Vault priorities — p0.md]\n- Research local NPU options for desktop\n- Personal medical checkup',
    });

    expect(freshness).toBe('fresh');
    const aloud = items.filter((item) => item.aloudSafe);
    expect(aloud.some((item) => item.text.includes('Design review at 10:00'))).toBe(true);
    expect(aloud.some((item) => item.text.includes('Finish voice continuity PR'))).toBe(true);
    expect(aloud.some((item) => item.text.includes('Research local NPU options'))).toBe(true);
    expect(aloud.some((item) => item.text.toLowerCase().includes('blood test'))).toBe(false);
    expect(aloud.some((item) => item.text.toLowerCase().includes('medical'))).toBe(false);
    expect(isAloudSafeText('CPR 123456-7890')).toBe(false);
    expect(isAloudSafeText('Review PR #2579 at 14:00')).toBe(true);
  });

  it('builds a concise informed voice greeting with one useful suggestion and neutral fallback in English and Danish', () => {
    const { items } = selectBriefingItems({
      situation: makeSituation(),
      nowFeed: makeNowFeed(),
      vaultContext: '- Evaluate Foundry Realtime latency',
    });

    const en = buildVoiceStartupGreeting({
      items,
      freshness: 'fresh',
      language: 'en',
      now: new Date('2026-04-15T06:30:00Z'), // 08:30 Copenhagen
      timeZone: 'Europe/Copenhagen',
    });
    expect(en.spokenItems.length).toBeGreaterThan(0);
    expect(en.text).toMatch(/^Good morning Dan\./u);
    expect(en.text.split('?').length - 1).toBe(1);

    const da = buildVoiceStartupGreeting({
      items,
      freshness: 'fresh',
      language: 'da',
      now: new Date('2026-04-15T13:30:00Z'), // 15:30 Copenhagen
      timeZone: 'Europe/Copenhagen',
    });
    expect(da.spokenItems.length).toBeGreaterThan(0);
    expect(da.text).toMatch(/^Hej Dan\./u);
    expect(da.text.split('?').length - 1).toBe(1);

    const fallbackEn = buildVoiceStartupGreeting({
      items: [],
      freshness: 'missing',
      language: 'en',
      now: new Date('2026-04-15T17:30:00Z'), // 19:30 Copenhagen
      timeZone: 'Europe/Copenhagen',
    });
    expect(fallbackEn.spokenItems).toHaveLength(0);
    expect(fallbackEn.text).toBe("Good evening Dan, what's on your mind?");

    const fallbackDa = buildVoiceStartupGreeting({
      items: [],
      freshness: 'stale',
      language: 'da',
      now: new Date('2026-04-15T07:00:00Z'), // 09:00 Copenhagen
      timeZone: 'Europe/Copenhagen',
    });
    expect(fallbackDa.spokenItems).toHaveLength(0);
    expect(fallbackDa.text).toBe('Godmorgen Dan, hvad har du på hjertet?');
  });

  it('avoids repeating recently greeted items across Chat and Voice surfaces', async () => {
    let nowMs = Date.parse('2026-04-15T07:30:00Z');
    const situation = makeSituation({
      state: {
        summary: '',
        facts: [
          {
            id: 'cal-1',
            source: 'calendar',
            text: 'Design review at 10:00',
            observedAt: '2026-04-15T07:00:00Z',
            stale: false,
          },
        ],
        followUps: [],
        sources: {},
      },
    });
    const continuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date(nowMs),
      situation: { read: async () => situation },
    });

    const controller = new AbortController();
    const first = await continuity.prepareVoiceStartupGreeting({
      sessionId: 'voice-1',
      language: 'en',
      signal: controller.signal,
    });
    expect(first.spokenItemCount).toBe(1);
    expect(first.text).toContain('Design review at 10:00');
    first.markDelivered('voice-1');

    // Immediately opening Chat sees the item marked as already greeted on voice and avoids repeating it.
    nowMs += 60_000;
    const localState = await continuity.readLocalState(controller.signal);
    const chatTurn = continuity.buildPiTurnNotes({
      channel: 'chat',
      sessionId: 'chat-1',
      messageId: 'm-chat-1',
      situation,
      localState,
    });
    const greetingNote = chatTurn.notes.find((note) => note.includes('[Shared greeting & fresh briefing context'));
    expect(greetingNote).toBeDefined();
    expect(greetingNote).toContain('Cross-surface dedup: Jarvis already greeted Dan on voice');
    expect(greetingNote).not.toContain('Design review at 10:00');

    // A second Voice open right after avoids repeating the same item.
    const second = await continuity.prepareVoiceStartupGreeting({
      sessionId: 'voice-2',
      language: 'en',
      signal: controller.signal,
    });
    expect(second.spokenItemCount).toBe(0);
  });

  it('carries preceding direct Voice speech and recent tool outcomes into PI continuity notes for indirect replies without altering raw owner text', async () => {
    const nowMs = Date.parse('2026-04-15T07:30:00Z');
    const history: ConversationHistoryMessage[] = [
      {
        id: 'm1',
        sessionId: 'chat-1',
        role: 'dan',
        text: 'Check my calendar for today',
        at: new Date('2026-04-15T07:20:00Z'),
        channel: 'chat',
        model: null,
        toolCalls: [],
      },
      {
        id: 'm2',
        sessionId: 'chat-1',
        role: 'jarvis',
        text: 'You have Design review at 10:00.',
        at: new Date('2026-04-15T07:20:05Z'),
        channel: 'chat',
        model: 'jarvis-pi',
        toolCalls: [{ id: 'tc-1', tool: 'calendar_events', outcome: 'succeeded', startedAt: new Date('2026-04-15T07:20:01Z') }],
      },
    ];
    const situation = makeSituation();
    const continuity = createOwnerGreetingContinuity({
      timeZone: 'Europe/Copenhagen',
      now: () => new Date(nowMs),
      situation: { read: async () => situation },
      conversationStore: {
        getHistory: async () => ({ messages: history, hasMore: false }),
      },
    });

    // Simulate GPT-Live speaking an agenda question directly before SQL quiet flush completes.
    continuity.recordDirectVoiceSpeech(
      'voice-1',
      'Good morning, Dan. What do you want to focus on today?',
      { isGreeting: true },
    );

    const localState = await continuity.readLocalState(new AbortController().signal);
    const turn = continuity.buildPiTurnNotes({
      channel: 'voice',
      sessionId: 'voice-1',
      messageId: 'm-voice-1',
      situation,
      localState,
    });

    const continuityNote = turn.notes.find((note) => note.includes('[Conversation continuity across Chat and Voice'));
    expect(continuityNote).toBeDefined();
    expect(turn.hasPrecedingJarvisTurn).toBe(true);
    expect(continuityNote).toContain('Good morning, Dan. What do you want to focus on today?');
    expect(continuityNote).toContain('calendar_events:succeeded');
    expect(turn.notes.join('\n')).toContain('Design review at 10:00');
  });

  it('keeps JARVIS_VOICE_STARTUP_GREETING off by default and validates boolean strings', () => {
    const base = { STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' };
    expect(loadConfig(base).voiceStartupGreetingEnabled).toBe(false);
    expect(loadConfig({ ...base, JARVIS_VOICE_STARTUP_GREETING: 'true' }).voiceStartupGreetingEnabled).toBe(true);
    expect(loadConfig({ ...base, JARVIS_VOICE_STARTUP_GREETING: 'false' }).voiceStartupGreetingEnabled).toBe(false);
    expect(() => loadConfig({ ...base, JARVIS_VOICE_STARTUP_GREETING: 'yes' })).toThrow('JARVIS_VOICE_STARTUP_GREETING');
  });
});
