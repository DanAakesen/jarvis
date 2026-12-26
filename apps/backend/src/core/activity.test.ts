import { isJarvisActivityEvent } from '@jarvis/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import type { BackendModule } from '../modules.js';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createToolCallStore } from '../database/tool-call-store.js';
import { workItems } from './work-presentation.js';
import { withWorkEvidence } from '../database/conversation-store.js';
import { stageVerifiedCalendarEvents } from './native-results.js';
import { type WorkEvidence } from './tool-calls.js';
import { coreModule } from './index.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';

const config = { ...loadConfig({}), logLevel: 'silent' as const };
const agentToken = 'header.agent.signature';
const activities: ReturnType<typeof buildApp>[] = [];

afterEach(async () => {
  await Promise.all(activities.splice(0).map((app) => app.close()));
});

describe('Jarvis tool activity events', () => {
  it('only names returned items and keeps a bounded title valid across UTF-16 boundaries', () => {
    const title = 'a'.repeat(99);
    expect(workItems('mail_search', {
      messages: [title + '\u{1f4ec}', '(No title)', undefined, 'Two', 'Three', 'Four'].map(subject => ({ subject })),
    })).toEqual({ itemNames: [title, 'Two', 'Three'], incomplete: true });
    expect(workItems('health_query', { source: 'metrics', items: [{ metric_name: 'Steps' }, { workout_type: 'Indoor walk' }] }))
      .toEqual({ itemNames: ['Steps', 'Indoor walk'] });
    expect(workItems('health_query', { source: 'metrics', items: [{}] })).toEqual({});
  });

  it('only a failed receipt insert fails the caller, even if the message cannot take the presentation', async () => {
    const call = { messageId: '4', tool: 'calendar_create_event', arguments: {}, result: {}, outcome: 'ok' as const };
    const queries: string[] = [];
    const pool = { request: () => ({
      input() { return this; },
      async query(sql: string) {
        queries.push(sql);
        if (queries.length > 1) throw new Error('simulated storage failure');
        return { recordset: [{ id: '39' }] };
      },
    }) };
    const store = createToolCallStore(pool as unknown as Parameters<typeof createToolCallStore>[0]);
    await expect(store.record(call, { activityId: 'a', startedAt: 1, endedAt: 2 })).resolves.toBeUndefined();
    expect(queries).toHaveLength(2);
    expect(queries[1]).toContain('64000');
    await expect(store.record(call)).rejects.toThrow('simulated storage failure');
  });

  it.each(['chat', 'voice'])('keeps %s item names on the precise receipt with no connected PC', async source => {
    const work: Record<string, WorkEvidence> = {};
    const audit: unknown[] = [];
    const tools: BackendModule = {
      id: 'item-test',
      tools: ['mail_search', 'calendar_create_event'].map(name => ({
        name, sensitive: true, description: 'Simulated result.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        execute: async () => {
          if (name === 'mail_search') return {
            messages: [{ subject: 'Viewing', body: 'private text' }, { subject: 'Your verification code 123456' }],
            truncated: true,
          };
          stageVerifiedCalendarEvents([{
            identity: { calendarId: 'primary', eventId: 'event-1', readOnly: false }, item: { title: 'Viewing on Thursday' },
          }], { title: 'Calendar events', totalDisplayed: 1 });
          return { status: 'completed', eventId: 'event-1', summary: 'private summary' };
        },
      })),
      registerRoutes: async () => {},
    };
    const app = buildApp(config, undefined, {
      modules: [coreModule, tools],
      auth: async () => ({ kind: 'jarvis-agent', objectId: 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef', tenantId: config.auth.tenantId }),
      toolCallStore: { record: async (call, evidence) => {
        audit.push(call);
        if (evidence) work['work_' + audit.length] = evidence;
      } },
    });
    activities.push(app);
    const events: unknown[] = [];
    app.jarvisActivityHub.subscribe(event => events.push(event));
    for (const tool of tools.tools!) {
      const response = await app.inject({
        method: 'POST', url: '/tools/' + tool.name,
        headers: { authorization: 'Bearer ' + agentToken, 'x-jarvis-message-id': '101',
          ...(source === 'voice' ? { 'x-jarvis-voice-item-id': 'sample' } : {}) },
        payload: { query: 'private input' },
      });
      expect(response.statusCode).toBe(200);
    }
    const calls = tools.tools!.map(({ name }, i) => ({ id: String(i + 1), tool: name, outcome: 'ok' as const, taskId: null }));
    const history = withWorkEvidence(calls, JSON.stringify(work));
    expect(events.every(isJarvisActivityEvent)).toBe(true);
    expect(history[0]).toMatchObject({ itemNames: ['Viewing'], incomplete: true });
    expect(history[1]).toMatchObject({ itemNames: ['Viewing on Thursday'] });
    for (const [index, call] of history.entries()) {
      expect(events[2 * index]).toMatchObject({ activityId: call.activityId, messageId: '101', source });
      expect(events[2 * index + 1]).toMatchObject({ activityId: call.activityId, messageId: '101', source, itemNames: call.itemNames });
    }
    expect(history[0]?.activityId).not.toBe(history[1]?.activityId);
    expect(withWorkEvidence(calls, '{}')).toEqual(calls);
    expect(JSON.stringify(audit)).not.toMatch(/Viewing|private|123456/u);
    expect(JSON.stringify([events, work])).not.toMatch(/private|123456/u);
    expect(isJarvisActivityEvent({ ...events[1] as object, messageId: undefined })).toBe(false);
  });

  it.each([
    ['ok', async () => ({ secret: 'private result' })],
    ['ok', async () => ({ status: 'partial', items: [{ status: 'unverified' }] })],
    ['refused', async () => { throw new ToolRefusal('private refusal detail'); }],
    ['error', async () => { throw new ToolFailure('private failure detail'); }],
    ['error', async () => { throw new ToolFailure('private failure detail', { outcomeUnknown: true }); }, true],
  ] as const)('publishes only the recorded %s outcome', async (outcome, execute, unknown = false) => {
    const recorded: { outcome: string }[] = [];
    const tools: BackendModule = {
      id: 'activity-test',
      tools: [{
        name: 'activity_test',
        execution: { defaultEffect: 'read' },
        description: 'Test an activity outcome.',
        inputSchema: {
          type: 'object',
          properties: { note: { type: 'string' } },
          required: ['note'],
          additionalProperties: false,
        },
        sensitive: true,
        execute,
      }],
      registerRoutes: async () => {},
    };
    const app = buildApp(config, undefined, {
      modules: [coreModule, tools],
      auth: async () => ({
        kind: 'jarvis-agent',
        objectId: 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef',
        tenantId: config.auth.tenantId,
      }),
      toolCallStore: { record: async (call) => { recorded.push(call); } },
    });
    activities.push(app);
    const events: unknown[] = [];
    app.jarvisActivityHub.subscribe((event) => events.push(event));

    const response = await app.inject({
      method: 'POST',
      url: '/tools/activity_test',
      headers: {
        authorization: ['Bearer', agentToken].join(' '),
        'x-jarvis-message-id': '101',
      },
      payload: { note: 'private argument' },
    });

    expect(response.statusCode).toBe(200);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.outcome).toBe(outcome);
    const details = unknown ? { outcomeUnknown: true } : {};
    expect(recorded[0]).toMatchObject({ result: { redacted: true, ...details } });
    expect(events.every(isJarvisActivityEvent)).toBe(true);
    expect((events[1] as { outcomeUnknown?: true }).outcomeUnknown).toBe(unknown ? true : undefined);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'tool-call-started',
      source: 'chat',
      toolName: 'activity_test',
      messageId: '101',
    });
    expect(events[1]).toMatchObject({
      type: 'tool-call-finished',
      source: 'chat',
      toolName: 'activity_test',
      outcome,
      messageId: '101',
    });
    expect((events[0] as { activityId: string }).activityId)
      .toBe((events[1] as { activityId: string }).activityId);
    expect(JSON.stringify(events)).not.toMatch(/private|argument|secret|result|transcript/iu);
    expect(events.every((event) => Object.keys(event as object).every((key) =>
      ['type', 'activityId', 'source', 'toolName', 'outcome', 'messageId', ...Object.keys(details)].includes(key)))).toBe(true);
  });

  it('adds status opened_unverified additively on tool-call-finished and tool_calls audit for unverified browser_do opens', async () => {
    const recorded: Array<{ outcome: string; result: unknown }> = [];
    const tools: BackendModule = {
      id: 'browser-activity-test',
      tools: [{
        name: 'browser_do',
        description: 'Fake browser_do for activity status check.',
        inputSchema: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'], additionalProperties: false },
        sensitive: true,
        execute: async () => ({
          status: 'unverified',
          verification: 'unavailable',
          browser: 'internal browser',
          result: 'Opened https://example.org/ in the internal browser, but the completion verification service was unavailable.',
        }),
      }],
      registerRoutes: async () => {},
    };
    const app = buildApp(config, undefined, {
      modules: [coreModule, tools],
      auth: async () => ({
        kind: 'jarvis-agent',
        objectId: 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef',
        tenantId: config.auth.tenantId,
      }),
      toolCallStore: { record: async (call) => { recorded.push(call); } },
    });
    activities.push(app);
    const events: unknown[] = [];
    app.jarvisActivityHub.subscribe((event) => events.push(event));

    const response = await app.inject({
      method: 'POST',
      url: '/tools/browser_do',
      headers: {
        authorization: ['Bearer', agentToken].join(' '),
        'x-jarvis-message-id': '102',
      },
      payload: { goal: 'Open example and check banner' },
    });

    expect(response.statusCode).toBe(200);
    expect(recorded).toEqual([expect.objectContaining({
      outcome: 'ok',
      result: { redacted: true, status: 'opened_unverified' },
    })]);
    expect(events[1]).toMatchObject({
      type: 'tool-call-finished',
      source: 'chat',
      toolName: 'browser_do',
      outcome: 'ok',
      status: 'opened_unverified',
      messageId: '102',
    });
    expect(isJarvisActivityEvent(events[1])).toBe(true);
    expect(isJarvisActivityEvent({ ...(events[1] as object), status: 'unexpected' })).toBe(false);
    expect(JSON.stringify(events)).not.toContain('example.org');
  });

  it('shows a pc_open that was not seen to work as unverified, not succeeded', async () => {
    const results = [{ launched: true, verified: false }, { launched: true, inFront: false, app: 'Spotify' }, { opened: true }];
    const recorded: Array<{ outcome: string; result: unknown }> = [];
    let next = 0;
    const tools: BackendModule = {
      id: 'pc-activity-test',
      tools: [{
        name: 'pc_open',
        description: 'Fake pc_open for activity status check.',
        inputSchema: { type: 'object', additionalProperties: false },
        sensitive: true,
        execute: async () => results[next++],
      }],
      registerRoutes: async () => {},
    };
    const app = buildApp(config, undefined, {
      modules: [coreModule, tools],
      auth: async () => ({
        kind: 'jarvis-agent',
        objectId: 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef',
        tenantId: config.auth.tenantId,
      }),
      toolCallStore: { record: async (call) => { recorded.push(call); } },
    });
    activities.push(app);

    for (const messageId of ['103', '104', '105']) {
      await app.inject({
        method: 'POST',
        url: '/tools/pc_open',
        headers: { authorization: ['Bearer', agentToken].join(' '), 'x-jarvis-message-id': messageId },
        payload: {},
      });
    }

    expect(recorded.map((call) => call.result)).toEqual([
      { redacted: true, status: 'opened_unverified' },
      { redacted: true, status: 'opened_unverified' },
      { redacted: true },
    ]);
  });
});
