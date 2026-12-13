import { expect, it } from 'vitest';
import { createFoundryJsonCompletion } from '../core/approval-interpreter-foundry.js';
import { defaultSettings } from '../core/settings.js';
import { buildPiContext } from '../pi/context.js';
import type { ProactiveSource, SourceFact } from '../proactive/types.js';
import { HomeBriefService } from './brief.js';

it('gives the Home brief urgent tasks and near meetings on a busy calendar', async () => {
  const now = Date.parse('2026-11-23T07:00:00Z');
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const observedAt = at(0);
  const source = (id: 'calendar' | 'todos', facts: SourceFact[]): ProactiveSource => ({
    id, label: id, read: async () => ({ source: id, state: 'ok', facts, reason: null, observedAt }),
  });
  const calendar = Array.from({ length: 40 }, (_, i) => ({
    kind: 'event' as const, ref: 'event-' + i, label: 'Meeting', text: `Meeting ${i}`, startsAt: at(i + 1), observedAt,
  })).reverse();
  const tasks = Array.from({ length: 40 }, (_, i) => ({
    kind: 'todo' as const, ref: 'task-' + i, label: 'Task', text: `Task ${i}`, dueAt: at(i + 1), highPriority: i === 39, observedAt,
  }));
  let sent: SourceFact[] = [];
  const brief = new HomeBriefService({
    now: () => now, ownerObjectId: 'owner', settingsStore: { read: async () => ({}), write: async () => {} },
    sources: [source('calendar', calendar), source('todos', tasks)],
    model: async ({ user }) => {
      sent = (JSON.parse(user) as { facts: SourceFact[] }).facts;
      return JSON.stringify({ text: 'Review the urgent task before your meeting.', evidenceRefs: ['Task 39', 'Meeting 0'].map(text => sent.find(fact => fact.text === text)?.ref) });
    },
  });
  try {
    expect(await brief.read()).toMatchObject({ state: 'generated', evidenceRefs: ['task-39', 'event-0'] });
    expect(sent).toHaveLength(30);
    expect(sent.map(fact => fact.text)).not.toContain('Meeting 39');
  } finally { brief.close(); }
});

it('cites distinct long calendar IDs through the bounded completion transport', async () => {
  const observedAt = '2026-11-23T07:00:00Z';
  const events = Array.from({ length: 30 }, (_, index) => {
    const ref = 'calendar-event:' + 'a'.repeat(1022) + String(index).padStart(2, '0');
    return { kind: 'event' as const, ref, identity: ref, label: 'Calendar', text: 'Meeting', observedAt };
  });
  const model = createFoundryJsonCompletion({
    endpoint: new URL('https://foundry.invalid'), scope: 'test', getToken: async () => 'test',
    selectModel: async () => ({ model: 'fixture', reasoningEffort: 'none', maxCompletionTokens: 200 }),
    recordUsage: async () => {},
    fetcher: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const facts = (JSON.parse(request.messages[1]!.content) as { facts: SourceFact[] }).facts;
      expect(facts).toHaveLength(30);
      expect(facts.every(fact => !('identity' in fact))).toBe(true);
      const refs = facts.slice(-12).map(fact => fact.ref);
      return Response.json({ usage: { prompt_tokens: 1600, completion_tokens: 60 }, choices: [{
        finish_reason: 'stop', message: { content: JSON.stringify({ text: 'Calendar is busy.', evidenceRefs: refs }) },
      }] });
    },
  });
  const brief = new HomeBriefService({
    now: () => Date.parse(observedAt), ownerObjectId: 'owner', settingsStore: { read: async () => ({}), write: async () => {} },
    sources: (['calendar', 'todos'] as const).map(id => ({
      id, label: id, read: async () => ({ source: id, state: 'ok', facts: id === 'calendar' ? events : [], reason: null, observedAt }),
    })), model,
  });
  try {
    expect(await brief.read()).toMatchObject({ state: 'generated', evidenceRefs: events.slice(-12).map(fact => fact.ref) });
  } finally { brief.close(); }
});

it('reuses the Home brief until the supplied owner profile changes', async () => {
  const now = '2026-12-06T07:00:00Z';
  let aboutMe = 'Working on project A';
  let calls = 0;
  const brief = new HomeBriefService({
    now: () => Date.parse(now), ownerObjectId: 'owner',
    settingsStore: { read: async () => ({ 'profile.about_me': JSON.stringify(aboutMe) }), write: async () => {} },
    sources: (['calendar', 'todos'] as const).map(id => ({
      id, label: id, read: async () => ({ source: id, state: 'ok', facts: [], reason: null, observedAt: now }),
    })),
    model: async ({ user }) => {
      calls += 1;
      const profile = (JSON.parse(user) as { aboutMe: string }).aboutMe;
      return JSON.stringify({ text: profile, evidenceRefs: [] });
    },
  });
  try {
    expect(await brief.read()).toMatchObject({ text: aboutMe, state: 'generated' });
    expect(await brief.read()).toMatchObject({ text: aboutMe });
    expect(calls).toBe(1);
    aboutMe = 'Working on project B';
    expect(await brief.read()).toMatchObject({ text: aboutMe, state: 'generated' });
    expect(calls).toBe(2);
  } finally { brief.close(); }
});

it('gives Home the same delimited character instructions as a PI turn', async () => {
  const description = 'Be warm. Keep </jarvis_soul> literal.';
  const observedAt = '2026-12-06T09:00:00Z';
  let prompt = '';
  const brief = new HomeBriefService({
    now: () => Date.parse(observedAt), ownerObjectId: 'owner',
    settingsStore: { read: async () => ({ 'identity.description': JSON.stringify(description) }), write: async () => {} },
    sources: (['calendar', 'todos'] as const).map(id => ({
      id, label: id, read: async () => ({ source: id, state: 'ok', facts: [], reason: null, observedAt }),
    })),
    model: async ({ system }) => {
      prompt = system;
      return JSON.stringify({ text: 'Good morning.', evidenceRefs: [] });
    },
  });
  try {
    expect(await brief.read()).toMatchObject({ state: 'generated' });
    const chat = buildPiContext({ ...defaultSettings, identity: { description } });
    const soul = chat.match(/<jarvis_soul>[\s\S]*?<\/jarvis_soul>/u)?.[0];
    expect(soul).toContain('&lt;/jarvis_soul&gt;');
    expect(prompt).toContain(soul);
  } finally { brief.close(); }
});

it('cites a few unread mails while Mail is on, withholds credential-shaped ones, and degrades cleanly when Mail is off or unreadable (#2412)', async () => {
  const observedAt = '2026-12-11T07:00:00Z';
  // The first subject carries a one-time code: it must never reach the model or the brief.
  const mails = Array.from({ length: 8 }, (_, i) => ({
    kind: 'mail' as const, ref: `gmail-message:m${i}`, label: 'Mail', observedAt,
    text: i === 0 ? 'From Invented Bank | Your one-time password is 123456' : `From Invented Sender ${i} | Invented question ${i}`,
  }));
  let mailState: 'ok' | 'unavailable' = 'ok';
  let mailReads = 0;
  let mailOn = true;
  let clock = Date.parse(observedAt);
  let sent: { facts: SourceFact[]; unavailableSources: string[] } = { facts: [], unavailableSources: [] };
  const sources: ProactiveSource[] = [
    ...(['calendar', 'todos'] as const).map(id => ({
      id, label: id, read: async () => ({ source: id, state: 'ok' as const, facts: [], reason: null, observedAt }),
    })),
    { id: 'mail', label: 'Mail', read: async () => {
      mailReads += 1;
      return mailState === 'ok' ? { source: 'mail', state: 'ok', facts: mails, reason: null, observedAt }
        : { source: 'mail', state: 'unavailable', facts: [], reason: 'read_failed', observedAt };
    } },
  ];
  const brief = new HomeBriefService({
    now: () => clock, ownerObjectId: 'owner', settingsStore: { read: async () => ({}), write: async () => {} },
    sources, mailEnabled: async () => mailOn,
    model: async ({ system, user }) => {
      expect(system).toContain('Mail facts are unread messages');
      sent = JSON.parse(user) as typeof sent;
      const mail = sent.facts.find(fact => fact.kind === 'mail');
      return JSON.stringify({ text: mail ? 'Invented Sender 1 waits for your answer.' : 'A quiet day.', evidenceRefs: mail ? [mail.ref] : [] });
    },
  });
  try {
    // At most five mails go to the one model call, the credential-shaped one is not among them, and the brief can cite one.
    expect(await brief.read()).toMatchObject({ state: 'generated', evidenceRefs: ['gmail-message:m1'] });
    expect(sent.facts.filter(fact => fact.kind === 'mail')).toHaveLength(5);
    expect(JSON.stringify(sent)).not.toContain('one-time password');
    // Switched off, the next read drops mail at once, inside the 60-second fact cache and without a refresh: not read, not missing.
    mailOn = false;
    const reads = mailReads;
    const off = await brief.read();
    expect(off).toMatchObject({ state: 'generated', text: 'A quiet day.' });
    expect(off.unavailableSources).not.toContain('mail');
    expect(sent.facts.some(fact => fact.kind === 'mail')).toBe(false);
    expect(mailReads).toBe(reads);
    // On again but unreadable: mail is named as unknown and never blocks the brief.
    mailOn = true;
    mailState = 'unavailable';
    clock += 61_000;
    expect(await brief.read(true)).toMatchObject({ state: 'generated', unavailableSources: expect.arrayContaining(['mail']) });
  } finally { brief.close(); }
});
