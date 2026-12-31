import { withWakeReadEvidence } from './read-evidence.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';
import { createPiAuth } from '../../auth/pi-credential.js';
import { loadConfig } from '../../config.js';
import { coreModule } from '../../core/index.js';
import type { JarvisTool } from '../../core/tool-registry.js';
import { createPiArea } from '../area.js';
import type { RemoteMcpBridge } from '../remote-mcp.js';
import { createPiRoutes } from '../routes.js';
import { createMemoryPiSituationStore, createPiSituationService, type PiSituationService } from '../situation.js';
import { createPiActivationService } from '../activation.js';
import { createPiGateway } from '../gateway.js';
import { createMemoryPiStore } from '../store.js';
import { BriefingEvidence } from '../../home/briefing-evidence.js';
import { formatWake } from './wake.js';
import { createHomeBriefing, type BriefingStore } from '../../home/briefing.js';
import { createPiTurnRegistry } from '../turns.js';
import { memoryConversations, memoryVault } from './brain.testkit.js';
import { BrainCommsRefusal, createBrainComms } from './comms.js';
import { createBrainTools } from './tools.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const secret = 'A'.repeat(43);
const ownerToken = 'owner.token.fixture';
const bearer = (value: string) => `${['Bear', 'er'].join('')} ${value}`;
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });
const live = () => new AbortController().signal;

const calls: string[] = [];
const probes: JarvisTool[] = ['list_projects', 'create_issue'].map((name) => ({
  name, description: `Probe ${name}. Keyword: probe.`,
  ...(name === 'create_issue' ? { receipt: {
    intent: () => 'create a probe issue',
    changed: (result: Record<string, unknown>) => result.ok === true ? 'I created a probe issue.' : undefined,
  } } : {}),
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  execute: async (_input, request) => { calls.push(`${name}:${String(request.headers['x-jarvis-message-id'])}:${String(request.jarvisPi)}`); return { ok: true }; },
}));

function setup(...bridges: RemoteMcpBridge[]) {
  return setupWith({}, bridges);
}

function setupWith(options: {
  deliverXFinding?: Parameters<typeof createBrainTools>[0]['deliverXFinding'];
  actionReceipts?: Parameters<typeof createBrainTools>[0]['actionReceipts'];
  pushResult?: 'sent' | 'queued' | 'refused' | 'failed' | 'no_devices' | 'disabled';
}, bridges: RemoteMcpBridge[]) {
  calls.length = 0;
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(config.auth.tenantId, secret);
  const vault = memoryVault();
  const conversations = memoryConversations();
  const pushes: unknown[] = [];
  const proactive = createMemoryProactiveStore(config.auth.ownerObjectId);
  const emptySituation = (): Awaited<ReturnType<PiSituationService['read']>> => ({
    state: null,
    revision: 1,
    hash: 'a'.repeat(64),
    policyRevision: 'b'.repeat(64),
    staleSources: [],
    missingSources: [],
    disabledSources: [],
    freshSources: [],
    asOf: null,
    updatedAt: null,
    lastActivation: null,
  });
  let currentSituation = emptySituation();
  let nextSituation: ReturnType<typeof emptySituation> | undefined;
  const situation = {
    async read() {
      const value = currentSituation;
      if (nextSituation) {
        currentSituation = nextSituation;
        nextSituation = undefined;
      }
      return value;
    },
  } as never;
  const comms = createBrainComms({
    conversations: conversations.store,
    ownerObjectId: config.auth.ownerObjectId,
    push: (m) => { pushes.push(m); return options.pushResult; },
    announce: () => {},
    now: () => new Date('2026-11-16T10:00:00Z'),
  });
  const app = buildApp(config, undefined, {
    modules: [coreModule, { id: 'probe', tools: probes, registerRoutes: async () => {} },
      { id: 'pi', tools: createBrainTools({
        registry, comms, proactive, situation,
        ...(options.deliverXFinding ? { deliverXFinding: options.deliverXFinding } : {}),
        ...(options.actionReceipts ? { actionReceipts: options.actionReceipts } : {}),
        area: createPiArea({ vault }), now: () => new Date('2026-11-16T10:00:00Z'),
      }),
        registerRoutes: createPiRoutes({ gateway: { stream: async function* () {} } as never, registry, auth, monthlyCapDkk: 250, bridges }) }],
    auth: async (token) => {
      if (token === 'agent.token.fixture') return { kind: 'jarvis-agent', objectId: '11111111-2222-4333-8444-555555555555', tenantId: config.auth.tenantId };
      if (token !== ownerToken) throw new Error('rejected');
      return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' };
    },
    toolCallStore: { record: async () => {} },
    piAuth: auth,
  });
  apps.push(app);
  let id = 0;
  async function tool(name: string, args: Record<string, unknown>, callId?: string) {
    id += 1;
    const response = await app.inject({
      method: 'POST', url: '/pi/mcp', remoteAddress: '10.0.0.9',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: bearer(`jp.${secret}`) },
      payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, ...(callId ? { _meta: { call_id: callId } } : {}) } },
    });
    const line = response.body.split('\n').find((candidate) => candidate.startsWith('data:'))!;
    const text = JSON.parse(line.slice(5)).result.content[0].text as string;
    return JSON.parse(text) as { outcome: string; confirmation?: string; result: Record<string, unknown> };
  }
  const wake = (slotKey?: string) => registry.open({
    ownerObjectId: config.auth.ownerObjectId,
    sessionId: '',
    messageId: '',
    brain: {
      runId: 'run-1',
      sent: [],
      wrote: [],
      looked: [],
      evidence: [
        {
          source: 'factory',
          ref: 'github:workflow_run:42',
          identity: 'github:workflow_run:42',
          label: 'Deploy 42',
          observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        },
        {
          source: 'mail',
          ref: 'gmail-message:9',
          identity: 'gmail-message:9',
          label: 'Work travel mail',
          observedAt: '2026-11-16T09:00:00.000Z',
          verifiedAt: '2026-11-16T09:01:00.000Z',
        },
      ],
    },
    ...(slotKey ? { activation: {
      id: 'activation-morning', type: 'scheduled' as const, source: 'timer', slotKey,
      stateRevision: 1, stateHash: null, policyRevision: 'policy', staleSources: 0, disabledSources: [],
    } } : {}),
    signal: live(),
  });
  const chat = () => registry.open({ ownerObjectId: config.auth.ownerObjectId, sessionId: '7', messageId: '41', signal: live() });
  return {
    app, registry, tool, wake, chat, vault, pushes, conversations, proactive,
    setSituationRefs(
      value: Array<Record<string, unknown>>,
      then: Array<Record<string, unknown>> = value,
    ) {
      const view = (refs: Array<Record<string, unknown>>) => ({
        ...emptySituation(),
        state: refs.length > 0 ? { refs, followUps: [] } : null,
      }) as Awaited<ReturnType<PiSituationService['read']>>;
      currentSituation = view(value);
      nextSituation = view(then);
    },
    currentMaterial: () => currentSituation.state?.refs[0]?.materialHash ?? null,
  };
}

describe('a brain wake over the Jarvis MCP server', () => {
  it.each([
    ['published', false, 1, 'ok'], ['superseded', false, 0, 'pause'], ['unavailable', false, 0, 'error'],
    ['published', true, 2, 'ok'], ['superseded', true, 1, 'pause'],
    ['published', false, 1, 'late'], ['published', true, 2, 'late'],
    ['published', false, 1, 'lost-ack'], ['published', true, 2, 'lost-ack'],
    ['unavailable', false, 0, 'cancel'], ['unavailable', true, 1, 'cancel'],
    ['skipped', false, 0, 'before'], ['skipped', true, 1, 'before'],
    ['superseded', true, 1, 'competing'],
    ['published', false, 0, 'throttled'],
  ] as const)('counts only committed Home changes through the MCP door (%s, note %s, actions %i, %s)', async (result, note, actionCount, mode) => {
    const { registry, tool, proactive, pushes } = setup();
    const owner = config.auth.ownerObjectId;
    const now = () => new Date('2026-07-14T05:30:00Z');
    const situation = createPiSituationService({ owner, proactive, now, store: createMemoryPiSituationStore(), sources: [] });
    const observedAt = now().toISOString();
    await situation.observe('calendar', { source: 'calendar', state: 'ok', reason: null, observedAt,
      facts: [{ ref: 'event:opening-42', label: 'Trail', kind: 'event', text: 'Trail opening', observedAt }] }, live());
    const ref = (await situation.read(live())).state!.refs[0]!;
    let row: Awaited<ReturnType<BriefingStore['read']>> = null;
    const store = createMemoryPiStore(now);
    const controller = new AbortController();
    const dispatched = Promise.withResolvers<AbortSignal>();
    const settle = Promise.withResolvers<void>();
    const save = vi.fn<BriefingStore['save']>(async (_, state, signal) => {
      if (mode === 'error') throw new Error('fixture write failed');
      if (mode === 'late' || mode === 'cancel' || mode === 'lost-ack') {
        dispatched.resolve(signal!);
        await settle.promise;
        if (mode === 'cancel') signal!.throwIfAborted();
      }
      if (mode === 'competing') {
        row = { state: { ...state, entries: [], assessmentId: 'other' }, revision: 'other' };
        throw new Error('competing publication');
      }
      row = { state, revision: 'r' };
      if (mode === 'lost-ack') throw new Error('lost acknowledgement');
      return true;
    });
    const briefing = createHomeBriefing({ situation, now, settings: () => proactive.settings.read(),
      instruction: async () => 'Brief sentences', budget: async () => 'ok',
      store: { read: async () => row && { ...row, mark: (await situation.read(AbortSignal.timeout(5_000))).mark }, save } });
    const recordUsage = vi.fn(async () => {});
    const logs: unknown[] = [];
    const stage = vi.fn();
    const gateway = createPiGateway({
      owner, now, registry, activations: createPiActivationService({ registry, situation }),
      projectEndpoint: 'https://fixture.invalid', agentName: 'fixture', monthlyCapDkk: 20,
      store, context: async () => 'Soul', timeZone: 'Europe/Copenhagen',
      getToken: async () => 'fixture', recordUsage, log: (event, fields) => logs.push([event, fields]),
      fetcher: async (url, init) => {
        if (init?.method === 'DELETE') {
          if (mode === 'before' && stage.mock.calls.length) controller.abort();
          return new Response(null, { status: 204 });
        }
        if (String(url).includes('/conversations')) return Response.json({ id: 'conv_1' });
        const prompt = JSON.parse(String(init?.body)).input[0].content as string;
        const turn = /\[Turn (jt-[A-Za-z0-9_-]+)/u.exec(prompt)![1]!;
        if (!registry.resolve(turn)!.brain!.rehearsal) {
          expect(prompt).toContain('stage_home_briefing');
          expect(prompt).toContain('Brief sentences');
          expect(prompt).toContain(ref.id);
          const name = 'stage_home_briefing';
          await tool('find_tools', { turn, query: name });
          const args = { turn, name, arguments: { items: [{
            refIds: [ref.id], category: 'suggestion', scope: 'personal', headline: 'A new trail opens',
            body: 'Private fixture suggestion.', highlights: ['trail'], expiresAt: '2026-07-14T12:00:00Z',
          }] } };
          if (mode === 'ok' && !note) {
            for (const body of ['See Biopsy test results before your walk.', 'Remember Bring ID before leaving.', 'Record 8cf3581e5d449bff']) {
              const copied = { ...args, arguments: { items: [{ ...args.arguments.items[0], body }] } };
              expect(await tool('call_tool', copied)).toMatchObject({ outcome: 'refused' });
            }
          }
          const answer = await tool('call_tool', args, 'stage-1');
          stage(answer.outcome);
          expect(await tool('call_tool', args, 'stage-1')).toMatchObject({ outcome: 'ok', duplicate: true });
          expect(registry.resolve(turn)!.actions.count).toBe(0);
          expect(await briefing.read(live())).toMatchObject({ state: 'empty' });
          if (note) {
            await tool('find_tools', { turn, query: 'pi_note' });
            const write = { turn, name: 'pi_note', arguments: { name: 'Observation', text: 'Synthetic note.' } };
            expect(await tool('call_tool', write, 'note-1')).toMatchObject({ outcome: 'ok' });
            expect(await tool('call_tool', write, 'note-1')).toMatchObject({ outcome: 'ok', duplicate: true });
          }
          if (mode === 'pause') await proactive.settings.patch({ paused: true });
          if (mode === 'throttled') return new Response(null, { status: 429 });
        } else expect(prompt).not.toContain('stage_home_briefing');
        const done = { type: 'response.completed', response: { status: 'completed',
          usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20 } } };
        return new Response('event: response.completed\ndata: ' + JSON.stringify(done) + '\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const changes = [{ id: crypto.randomUUID(), source: 'mail', kind: 'message.new', occurredAt: now(), receivedAt: now(),
      attempts: 1, summary: 'Inbox new: Notice', dedupeKey: 'fixture', detail: { messageId: '8cf3581e5d449bff',
        content: 'From: Scheduling | Clinic | Subject: Biopsy test results | Snippet: Bring ID' } }];
    const runId = crypto.randomUUID();
    const activationType = note ? 'event' as const : 'scheduled' as const;
    const input = { runId, changes, activationType, briefing, briefingEvidence: new BriefingEvidence(),
      body: formatWake({ runId, activationType, now: now(), timeZone: 'Europe/Copenhagen', events: changes }) };
    expect((await gateway.rehearseBrain!(input, live())).ok).toBe(true);
    expect(row).toBeNull();
    const running = gateway.runBrain({ ...input, runId: crypto.randomUUID() }, controller.signal);
    if (mode === 'late' || mode === 'cancel' || mode === 'lost-ack') {
      const write = await Promise.race([dispatched.promise, running.then(() => { throw new Error('missing save'); })]);
      if (mode === 'late') await new Promise<void>(resolve => write.addEventListener('abort', () => resolve(), { once: true }));
      else controller.abort();
      await new Promise(resolve => setImmediate(resolve));
      expect(write.aborted).toBe(true);
      expect(store.turns).toEqual([]);
      expect(recordUsage).not.toHaveBeenCalled();
      expect(logs).not.toContainEqual(['pi.home_briefing', expect.anything()]);
      settle.resolve();
    }
    expect((await running).ok).toBe(mode !== 'throttled');
    expect(stage).toHaveBeenCalledWith('ok');
    expect(save).toHaveBeenCalledTimes(mode === 'pause' || mode === 'before' ? 0 : 1);
    expect(store.turns).toMatchObject([{ actionCount,
      activationResult: mode === 'throttled' ? 'failed' : actionCount ? 'action' : 'silence' }]);
    expect(logs).toContainEqual(['pi.brain_run', expect.objectContaining({ actionCount })]);
    expect(logs).toContainEqual(['pi.home_briefing', expect.objectContaining({ outcome: result })]);
    if (result === 'published') expect((await briefing.read(live())).items).toMatchObject([{ body: 'Private fixture suggestion.' }]);
    else if (mode === 'competing') expect(row).toMatchObject({ state: { assessmentId: 'other' } });
    else expect(row).toBeNull();
    expect(pushes).toEqual([]);
    expect(recordUsage).toHaveBeenCalledTimes(mode === 'throttled' ? 0 : 1);
  }, 15_000);

  it('finds the chat tools and its own tools, and runs one without any owner message', async () => {
    const { tool, wake } = setup();
    const grant = wake();
    const found = await tool('find_tools', { turn: grant.turn, query: 'list projects, create an issue, message Dan' });
    const names = [...(found.result.tools as Array<{ name: string }>), ...(found.result.otherMatches as Array<{ name: string }>)].map(({ name }) => name);
    expect(names).toContain('list_projects');
    expect(names).toContain('message_dan');
    expect(names).toContain('create_issue');
    const run = await tool('call_tool', { turn: grant.turn, name: 'list_projects', arguments: {} });
    expect(run.outcome).toBe('ok');
    expect(calls).toEqual(['list_projects:undefined:wake']);
  });

  it('runs a write tool in a wake as the PI agent, with no owner message and no approval step', async () => {
    const { tool, wake } = setup();
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'probe create_issue' });
    const done = await tool('call_tool', { turn: grant.turn, name: 'create_issue', arguments: {} });
    expect(done.outcome).toBe('ok');
    expect(calls).toEqual(['create_issue:undefined:wake']);
  });

  it('marks a chat turn as the PI agent\'s own call and keeps its owner message', async () => {
    const { tool, chat } = setup();
    const grant = chat();
    await tool('find_tools', { turn: grant.turn, query: 'probe list_projects' });
    await tool('call_tool', { turn: grant.turn, name: 'list_projects', arguments: {} });
    expect(calls).toEqual(['list_projects:41:turn']);
  });

  it('lets the wake message Dan and keep a note, and records both on the run', async () => {
    const { tool, wake, vault, pushes, conversations } = setup();
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message note dan' });
    const sent = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The deploy failed.',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory', ref: 'github:workflow_run:42', identity: 'github:workflow_run:42',
          label: 'Deploy 42', observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        }],
      },
    });
    expect(sent.outcome).toBe('ok');
    expect(pushes).toHaveLength(1);
    expect(conversations.messages.at(-1)).toMatchObject({ role: 'jarvis', model: 'pi' });
    const noted = await tool('call_tool', { turn: grant.turn, name: 'pi_note', arguments: { name: 'Deploys', text: 'Waiting for the next green run.' } });
    expect(noted.outcome).toBe('ok');
    expect(noted.result).toEqual({ path: 'PI/Notes/Deploys.md', created: true, changed: true });
    const appended = await tool('call_tool', { turn: grant.turn, name: 'pi_note', arguments: { name: 'Deploys', text: 'Run 43 turned green.' } });
    expect(appended.outcome).toBe('ok');
    expect(appended.result).toEqual({ path: 'PI/Notes/Deploys.md', created: false, changed: true });
    expect(appended.confirmation).toBe('pi_note answered.');
    expect(vault.files.get('PI/Notes/Deploys.md')).toContain('Waiting for the next green run.');
    expect(vault.files.get('PI/Notes/Deploys.md')).toContain('Run 43 turned green.');
    expect(grant.brain!.sent.map(({ text }) => text)).toEqual(['The deploy failed.']);
    expect(grant.brain!.wrote).toEqual(['PI/Notes/Deploys.md', 'PI/Notes/Deploys.md']);
  });

  it('refuses a background message that violates disabled categories or scope before pushing', async () => {
    const { tool, wake, proactive, pushes } = setup();
    await proactive.settings.patch({ categories: { travel: false }, suggestionScope: 'personal' });
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const refused = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The work flight booking changed.',
        category: 'status',
        suggestionScope: 'work',
        evidenceSources: ['mail'],
        evidence: [{
          source: 'mail', ref: 'gmail-message:9', identity: 'gmail-message:9',
          label: 'Work travel mail', observedAt: '2026-11-16T09:00:00.000Z',
          verifiedAt: '2026-11-16T09:01:00.000Z',
        }],
      },
    });
    expect(refused).toMatchObject({ outcome: 'refused' });
    expect(grant.brain?.outreachHeld).toBe('source_policy');
    expect(grant.brain?.holdCode).toBe('policy_off');
    expect(pushes).toEqual([]);
  });

  it('refuses fabricated evidence that is not present in the wake authority', async () => {
    const { tool, wake, pushes } = setup();
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const refused = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The unrelated deploy failed.',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory',
          ref: 'github:workflow_run:999',
          identity: 'github:workflow_run:999',
          label: 'Invented deploy',
          observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        }],
      },
    });
    expect(refused).toMatchObject({
      outcome: 'refused',
      result: { refused: expect.stringContaining('does not match') },
    });
    expect(grant.brain).toMatchObject({ outreachHeld: 'missing_evidence', holdCode: 'no_match' });
    expect(pushes).toEqual([]);
  });

  it('stores canonical server evidence instead of model-authored labels', async () => {
    const { tool, wake, conversations } = setup();
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const sent = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The deploy failed.',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory',
          ref: 'github:workflow_run:42',
          identity: 'github:workflow_run:42',
          label: 'A model-written label with invented detail',
          observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        }],
      },
    });
    expect(sent.outcome).toBe('ok');
    expect([...conversations.proactiveReceipts.values()][0]?.evidence).toEqual([{
      source: 'factory',
      ref: 'github:workflow_run:42',
      identity: 'github:workflow_run:42',
      label: 'Deploy 42',
      observedAt: '2026-11-16T09:58:00.000Z',
      verifiedAt: '2026-11-16T09:59:00.000Z',
      origin: 'event',
      materialHash: null,
      underlyingSources: ['factory'],
    }]);
  });

  it('refuses wake evidence that predates a source disable epoch even after re-enable', async () => {
    const { tool, wake, proactive, pushes } = setup();
    await proactive.settings.patch({ sources: { factory: false } });
    await proactive.settings.patch({ sources: { factory: true } });
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const refused = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The old deploy event failed.',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory',
          ref: 'github:workflow_run:42',
          identity: 'github:workflow_run:42',
          label: 'Deploy 42',
          observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        }],
      },
    });
    expect(refused).toMatchObject({
      outcome: 'refused',
      result: { refused: expect.stringContaining('The factory evidence was verified before that source was last switched off') },
    });
    expect(grant.brain?.holdCode).toBe('source_off_since');
    expect(pushes).toEqual([]);
    // Only evidence the server really offered gets that explanation; a made-up tuple is still told it does not match.
    const invented = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The invented deploy event failed.',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory',
          ref: 'github:workflow_run:999',
          identity: 'github:workflow_run:999',
          label: 'Invented deploy',
          observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        }],
      },
    });
    expect(invented).toMatchObject({
      outcome: 'refused',
      result: { refused: expect.stringContaining('does not match') },
    });
    expect(pushes).toEqual([]);
  });

  it('refuses a mid-wake situation generation change at the atomic Chat receipt boundary', async () => {
    const {
      tool,
      wake,
      pushes,
      conversations,
      setSituationRefs,
      currentMaterial,
    } = setup();
    const oldRef = {
      id: 'calendar:flight',
      source: 'calendar',
      identity: 'calendar-event:flight',
      label: 'Flight',
      observedAt: '2026-11-16T09:00:00.000Z',
      verifiedAt: '2026-11-16T09:58:00.000Z',
      materialHash: 'a'.repeat(64),
    };
    const newRef = {
      ...oldRef,
      verifiedAt: '2026-11-16T09:59:00.000Z',
      materialHash: 'b'.repeat(64),
    };
    setSituationRefs([oldRef], [newRef]);
    const store = conversations.store as typeof conversations.store & {
      addProactiveMessage: NonNullable<typeof conversations.store.addProactiveMessage>;
    };
    const addProactiveMessage = store.addProactiveMessage;
    store.addProactiveMessage = async (input) => {
      const situationEvidence = input.evidence.find(({ origin }) => origin === 'situation');
      if (situationEvidence?.materialHash !== currentMaterial()) {
        throw new BrainCommsRefusal(
          'The situation evidence generation changed before delivery. Nothing was sent.',
        );
      }
      return addProactiveMessage(input);
    };
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const refused = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The old flight generation changed.',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['calendar'],
        evidence: [{
          source: 'calendar',
          ref: oldRef.id,
          identity: oldRef.identity,
          label: 'Invented label is canonicalised',
          observedAt: oldRef.observedAt,
          verifiedAt: oldRef.verifiedAt,
        }],
      },
    });
    expect(refused).toMatchObject({
      outcome: 'refused',
      result: { refused: expect.stringContaining('generation changed') },
    });
    expect(grant.brain).toMatchObject({ outreachHeld: 'delivery_error', holdCode: 'delivery_refused' });
    expect(pushes).toEqual([]);
    expect(conversations.proactiveReceipts.size).toBe(0);
  });

  it.each([
    { text: 'The deploy job failed on main.', declared: 'unknown' },
    { text: 'The home page deploy failed on main.', declared: 'work' },
  ])('accepts the declared scope for verified evidence when wording is ambiguous: "$text"', async ({ text, declared }) => {
    const { tool, wake, pushes, conversations } = setup();
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const answer = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text,
        title: 'Deploy failed',
        category: 'status',
        suggestionScope: declared,
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory', ref: 'github:workflow_run:42', identity: 'github:workflow_run:42',
          label: 'Deploy 42', observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        }],
      },
    });
    expect(answer).toMatchObject({ outcome: 'ok', result: { sent: true } });
    expect(pushes).toHaveLength(1);
    expect(conversations.addMessageInputs.at(-1)?.replyNotification?.evidence).toMatchObject({
      notificationTitle: 'Deploy failed',
    });
  });

  it.each([
    { number: 51002, says: 'The evidence behind this message changed just before delivery.' },
    { number: 51001, says: 'Another message to Dan was still being delivered.' },
  ])('tells the brain in words when the chat store throws SQL error $number, not "Tool execution failed"', async ({ number, says }) => {
    const { tool, wake, pushes, conversations } = setup();
    (conversations.store as { addProactiveMessage: unknown }).addProactiveMessage =
      async () => { throw Object.assign(new Error('SQL text that must not reach the brain'), { number }); };
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const refused = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The deploy failed.',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory', ref: 'github:workflow_run:42', identity: 'github:workflow_run:42',
          label: 'Deploy 42', observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        }],
      },
    });
    expect(refused).toMatchObject({
      outcome: 'refused',
      result: { refused: expect.stringContaining(says) },
    });
    expect(JSON.stringify(refused)).not.toContain('SQL text');
    expect(pushes).toEqual([]);
  });

  it.each([
    {
      ref: 'github:workflow_run:42',
      identity: 'github:workflow_run:999',
    },
    {
      ref: 'github:workflow_run:999',
      identity: 'github:workflow_run:42',
    },
  ])('refuses evidence that combines a known identifier with a fabricated field: $ref / $identity', async ({
    ref,
    identity,
  }) => {
    const { tool, wake, pushes } = setup();
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    const refused = await tool('call_tool', {
      turn: grant.turn,
      name: 'message_dan',
      arguments: {
        text: 'The unrelated deploy failed.',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory',
          ref,
          identity,
          label: 'Deploy 42',
          observedAt: '2026-11-16T09:58:00.000Z',
          verifiedAt: '2026-11-16T09:59:00.000Z',
        }],
      },
    });
    expect(refused).toMatchObject({
      outcome: 'refused',
      result: { refused: expect.stringContaining('does not match') },
    });
    expect(pushes).toEqual([]);
  });

  it('never lets a note leave PI\'s corner of the vault or carry a credential', async () => {
    const { tool, wake, vault } = setup();
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'note' });
    for (const name of ['../Inbox/x', 'a/b', '.hidden', 'x#y']) {
      expect((await tool('call_tool', { turn: grant.turn, name: 'pi_note', arguments: { name, text: 'x' } })).outcome).toBe('refused');
    }
    const secretNote = await tool('call_tool', { turn: grant.turn, name: 'pi_note', arguments: { name: 'Keys', text: 'token ghp_' + 'A'.repeat(36) } });
    expect(secretNote.outcome).toBe('refused');
    expect([...vault.files.keys()]).toEqual([]);
  });
});

describe('GitHub through the Jarvis door', () => {
  const ghTool = { name: 'gh_issue_write', description: 'GitHub: Create or update an issue', inputSchema: { type: 'object' }, moduleId: 'github', execute: async () => ({}) };
  const bridge = () => {
    const called: string[] = [];
    const github: RemoteMcpBridge = {
      prefix: 'gh_', label: 'GitHub', status: () => ({ state: 'ready' }), warm: () => {},
      tools: async () => [ghTool],
      call: async (name, args) => { called.push(`${name}:${JSON.stringify(args)}`); return { outcome: 'ok', result: { number: 7 } }; },
    };
    return { github, called };
  };

  it('finds a GitHub tool next to the Jarvis ones and runs it for a chat turn and a wake, with no owner message', async () => {
    const { github, called } = bridge();
    const { tool, chat, wake } = setup(github);
    for (const grant of [chat(), wake()]) {
      const found = await tool('find_tools', { turn: grant.turn, query: 'github issue write' });
      expect((found.result.tools as Array<{ name: string }>).map(({ name }) => name)).toContain('gh_issue_write');
      const done = await tool('call_tool', { turn: grant.turn, name: 'gh_issue_write', arguments: { title: 'x' } });
      expect(done).toMatchObject({ outcome: 'ok', result: { number: 7 } });
      expect(grant.results).toEqual([{ tool: 'gh_issue_write', outcome: 'ok' }]);
    }
    expect(called).toEqual(['gh_issue_write:{"title":"x"}', 'gh_issue_write:{"title":"x"}']);
  });

  it('sends no GitHub write when the claim is lost after the first check, while it is being recorded', async () => {
    const { github, called } = bridge();
    const { tool, wake } = setup(github);
    const grant = wake();
    const holdsLease = vi.fn(async () => false).mockResolvedValueOnce(true);
    Object.assign(grant.brain!, { holdsLease });
    await tool('find_tools', { turn: grant.turn, query: 'github issue write' });
    expect((await tool('call_tool', { turn: grant.turn, name: 'gh_issue_write', arguments: {} })).outcome).toBe('refused');
    expect(called).toEqual([]);
    expect(grant.brain!.actions ?? []).toEqual([]);
  });

  it('routes each remote tool to its own server by prefix', async () => {
    const calls: string[] = [];
    const make = (prefix: string, name: string): RemoteMcpBridge => ({
      prefix, label: prefix, status: () => ({ state: 'ready' }), warm: () => {},
      tools: async () => [{ name: `${prefix}${name}`, description: `${prefix} tool ${name}`, inputSchema: { type: 'object' }, moduleId: 'remote', execute: async () => ({}) }],
      call: async (called) => { calls.push(called); return { outcome: 'ok', result: { from: prefix } }; },
    });
    const { tool, wake } = setup(make('gh_', 'issue_write'), make('az_', 'group_list'));
    const grant = wake();
    await tool('find_tools', { turn: grant.turn, query: 'gh_issue_write az_group_list' });
    expect(await tool('call_tool', { turn: grant.turn, name: 'az_group_list', arguments: {} })).toMatchObject({ outcome: 'ok', result: { from: 'az_' } });
    expect(await tool('call_tool', { turn: grant.turn, name: 'gh_issue_write', arguments: {} })).toMatchObject({ result: { from: 'gh_' } });
    expect(calls).toEqual(['az_group_list', 'gh_issue_write']);
  });

  it('refuses a GitHub tool that was not looked up first, and is absent without a token', async () => {
    const { github, called } = bridge();
    const { tool, chat } = setup(github);
    const grant = chat();
    expect((await tool('call_tool', { turn: grant.turn, name: 'gh_issue_write', arguments: {} })).outcome).toBe('refused');
    expect(called).toEqual([]);
    const without = setup();
    const other = without.chat();
    const found = await without.tool('find_tools', { turn: other.turn, query: 'github issue write' });
    expect(JSON.stringify(found.result)).not.toContain('gh_issue_write');
  });
});

describe('chat and the brain stay apart', () => {
  it('hides the brain tools from a chat turn and refuses them if named anyway', async () => {
    const { tool, chat } = setup();
    const grant = chat();
    const found = await tool('find_tools', { turn: grant.turn, query: 'message note dan' });
    expect((found.result.tools as Array<{ name: string }> | undefined ?? []).map(({ name }) => name)).not.toContain('message_dan');
    grant.discovered.add('message_dan');
    expect((await tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: { text: 'hi' } })).outcome).toBe('refused');
  });

  it('refuses the brain and PI headers on the tool route for anyone but the PI agent, and brain tools outside a live wake', async () => {
    const { app } = setup();
    const response = await app.inject({
      method: 'POST', url: '/tools/list_projects', payload: {},
      headers: { authorization: bearer(ownerToken), 'content-type': 'application/json', 'x-jarvis-brain': 'run-1' },
    });
    expect(response.statusCode).toBe(403);
    const message = await app.inject({
      method: 'POST', url: '/tools/message_dan',
      payload: {
        text: 'hi',
        category: 'status',
        suggestionScope: 'unknown',
        evidenceSources: ['factory'],
        evidence: [{
          source: 'factory', ref: 'factory:test', identity: 'factory:test',
          label: 'Factory event', observedAt: '2026-11-16T10:00:00.000Z',
          verifiedAt: '2026-11-16T10:00:00.000Z',
        }],
      },
      headers: { authorization: bearer(ownerToken), 'content-type': 'application/json', 'x-jarvis-brain': 'run-1' },
    });
    expect(message.statusCode).toBe(403);
    const pi = await app.inject({
      method: 'POST', url: '/tools/list_projects', payload: {},
      headers: { authorization: bearer(ownerToken), 'content-type': 'application/json', 'x-jarvis-pi': 'wake' },
    });
    expect(pi.statusCode).toBe(403);
    // Another agent identity is not the PI door: it cannot claim a wake either.
    const other = await app.inject({
      method: 'POST', url: '/tools/list_projects', payload: {},
      headers: { authorization: bearer('agent.token.fixture'), 'content-type': 'application/json', 'x-jarvis-pi': 'wake', 'x-jarvis-brain': 'run-1' },
    });
    expect(other.statusCode).toBe(403);
  });
});

describe('07:00 morning delivery', () => {
  it('refuses message_dan so the server can deliver the final answer exactly once', async () => {
    const { tool, wake, pushes } = setup();
    const grant = wake('2026-11-16T07:00');
    grant.discovered.add('message_dan');
    const result = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: { text: 'Good morning, Dan.' },
    });
    expect(result.outcome).toBe('refused');
    expect(pushes).toHaveLength(0);
    expect(grant.brain!.sent).toHaveLength(0);
  });
});

describe('a background message about a change already told', () => {
  const change = (ref: string, materialHash: string, identity = 'github:workflow_run:42') => ({
    source: 'factory' as const, ref, identity, materialHash, label: 'Deploy', origin: 'event' as const,
    observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z',
  });
  function told() {
    const state = setup();
    let run = 0;
    const claim = (entries = [change('event-1', 'm1')]) => {
      const grant = state.wake();
      // Each wake is its own run; a tool call finds its wake by run id.
      Object.assign(grant.brain!, { runId: `run-${run += 1}`, sources: entries.map(entry => entry.ref) });
      grant.brain!.evidence = entries;
      grant.discovered.add('message_dan');
      return grant;
    };
    const say = (grant: ReturnType<typeof claim>, text: string, extra: Record<string, unknown> = {}) => state.tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text, category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: grant.brain!.sources, ...extra,
      },
    });
    const stored = () => [...state.conversations.proactiveReceipts.values()];
    return { ...state, claim, say, stored };
  }

  it('allows distinct findings even for the same cited Vault revision', async () => {
    const { claim, say, stored } = told();
    await say(claim(), 'Deploy 42 failed.');
    for (const [index, sha] of ['a', 'a', 'b', 'c'].entries()) {
      const current = claim();
      const { evidence } = withWakeReadEvidence(current.brain!, 'vault_read',
        { sha: sha.repeat(40), path: 'Incident.md', content: 'Recovery plan ' + sha },
        new Date(Date.parse('2026-11-16T10:00:00Z') + index * 1000)) as { evidence: unknown };
      await say(current, 'New evidence ' + index, index === 3 ? {} : { evidenceSources: ['factory', 'notes'], evidence: [evidence] });
      expect(stored()).toHaveLength(2 + index);
    }
  });

  it.each(['new', 'repeat', 'unversioned', 'failed'])('checks the material evidence behind the same trigger (%s)', async kind => {
    const { claim, say, stored, setSituationRefs, conversations } = told();
    await say(claim(), 'Deploy 42 failed.');
    const entry = change('cause-92', 'a'.repeat(64), 'github:issue:92');
    setSituationRefs([{ ...entry, id: entry.ref, label: 'Issue 92', materialHash: kind === 'unversioned' ? null : entry.materialHash }]);
    const { source, ref, identity, observedAt, verifiedAt } = entry;
    const details = { evidence: [{ source, ref, identity, observedAt, verifiedAt, label: 'Issue 92' }] };
    const current = claim();
    if (kind === 'failed') vi.spyOn(conversations.store, 'addProactiveMessage').mockRejectedValueOnce(new Error('down'));
    const answer = await say(current, 'Issue 92 identifies a data loss risk in Deploy 42.', details);
    if (kind === 'failed') {
      expect(current.brain!.previouslyTold?.size ?? 0).toBe(0);
      expect(current.brain!.heldEvents).toEqual({ 'event-1': 'delivery_failed' });
    } else {
      expect(answer.outcome).toBe('ok');
      if (kind === 'repeat') expect((await say(claim(), 'Issue 92 identifies a data loss risk in Deploy 42.', details)).outcome).toBe('refused');
      expect(stored()).toHaveLength(2);
    }
  });

  it('keeps one exact delivery about a claimed change', async () => {
    const { claim, say, stored, pushes } = told();
    expect((await say(claim(), 'The deploy failed.')).outcome).toBe('ok');
    const retry = claim();
    const again = await say(retry, 'The deploy failed.');
    expect(again.outcome).toBe('refused');
    expect(String(again.result.refused)).toContain('already');
    expect(stored()).toHaveLength(1);
    expect(pushes).toHaveLength(1);
    expect(retry.brain!.previouslyTold).toEqual(new Set(['event-1']));
  }, 15_000);

  it('gives the change back when a different finding about it cannot be saved', async () => {
    const { claim, say, conversations } = told();
    await say(claim(), 'The deploy failed.');
    const retry = claim();
    await say(retry, 'The deploy failed.');
    vi.spyOn(conversations.store, 'addProactiveMessage').mockRejectedValueOnce(new Error('database down'));
    const separate = await say(retry, 'Deploy 42 also blocks the release.');
    expect(separate.outcome).not.toBe('ok');
    expect(retry.brain!.previouslyTold?.size ?? 0).toBe(0);
    expect(retry.brain!.heldEvents).toEqual({ 'event-1': 'delivery_failed' });
  }, 15_000);

  it('stores an exact concurrent delivery once', async () => {
    const { claim, say, stored, pushes } = told();
    const outcomes = await Promise.all([say(claim(), 'The deploy failed.'), say(claim(), 'The deploy failed.')]);
    expect(outcomes.map(answer => answer.outcome).sort()).toEqual(['ok', 'refused']);
    expect(stored()).toHaveLength(1);
    expect(pushes).toHaveLength(1);
  }, 15_000);

  it('sends distinct findings about one event, another version or an unrelated change', async () => {
    const { claim, say, pushes } = told();
    await say(claim(), 'The deploy failed.');
    expect((await say(claim(), 'Deploy 42 also blocks the release.')).outcome).toBe('ok');
    expect((await say(claim([change('event-1', 'm2')]), 'Deploy 42 failed again.')).outcome).toBe('ok');
    expect((await say(claim([change('event-2', 'm1', 'github:workflow_run:43')]), 'Deploy 43 failed.')).outcome).toBe('ok');
    const mixed = claim([change('event-1', 'm1'), change('event-3', 'm9', 'github:workflow_run:44')]);
    expect((await say(mixed, 'Deploys 42 and 44 failed.')).outcome).toBe('ok');
    expect(pushes).toHaveLength(5);
  }, 15_000);

  it('returns the same message when a scheduled delivery is retried', async () => {
    const { wake, tool, registry, conversations, pushes } = setup();
    const review = async (text: string) => {
      const grant = wake('2026-11-16T13:00');
      grant.discovered.add('message_dan');
      const answer = await tool('call_tool', {
        turn: grant.turn, name: 'message_dan', arguments: {
          text, category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'],
          evidence: [{ source: 'factory', ref: 'github:workflow_run:42', identity: 'github:workflow_run:42',
            label: 'Deploy 42', observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z' }],
        },
      });
      // The retry keeps the scheduled run id after its first attempt ended.
      registry.close(grant.turn);
      return answer;
    };
    expect((await review('The deploy failed.')).outcome).toBe('ok');
    expect((await review('The deploy failed.')).outcome).toBe('ok');
    expect(conversations.proactiveReceipts.size).toBe(1);
    expect(pushes).toHaveLength(1);
  }, 15_000);
});

describe('background delivery after durable actions', () => {
  it('delivers through POST /tools/message_dan whatever needs holds, and records only a known value (#2412)', async () => {
    const { tool, wake, pushes } = setup();
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'factory', ref: 'event-needs-1', identity: 'github:workflow_run:42', label: 'Deploy 42',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    }];
    grant.discovered.add('message_dan');
    const args = { category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-needs-1'] };
    // The door posts to the tool route, whose schema check runs before the tool: an odd needs must not refuse the message.
    for (const [n, needs] of (['none', '', null, 'unsure'] as const).entries()) {
      const result = await tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: { ...args, text: `Invented deploy note ${n}.`, needs } });
      expect(result).toMatchObject({ outcome: 'ok', result: { sent: true } });
    }
    expect(pushes).toHaveLength(4);
    expect(grant.brain!.sent.map(message => message.needs)).toEqual([undefined, undefined, undefined, 'unsure']);
  }, 15_000);

  it('never clips the message to make room: when the changes do not fit, it stays whole and the changes are left for their own message', async () => {
    const { tool, wake, pushes, conversations } = setup();
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'factory', ref: 'event-action-1', identity: 'github:workflow_run:42', label: 'Deploy 42',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    }];
    const confirmation = (word: string) => `${word} ${'detail '.repeat(75)}`.trim();
    grant.brain!.actions = ['first', 'second', 'third'].map((word, n) => ({
      id: `action-${n + 1}`, tool: 'calendar_update_event', certainty: 'confirmed' as const, confirmation: confirmation(word),
    }));
    grant.discovered.add('message_dan');
    const text = `I changed three meetings. ${'Context. '.repeat(150)}`.trim();
    const result = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text, category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-action-1'],
      },
    });
    expect(result.outcome).toBe('ok');
    expect(result.result).toMatchObject({ sent: true, changesListed: 0, changesSentSeparately: 3 });
    // The model's own words arrive whole, with no changes appended and no cut inside a sentence.
    expect(conversations.messages.at(-1)?.text).toBe(text);
    expect(grant.brain!.sent.at(-1)?.actionIds).toBeUndefined();
    expect(grant.brain!.actions.map(action => action.id)).toEqual(['action-1', 'action-2', 'action-3']);
    expect(pushes).toHaveLength(1);
  }, 15_000);

  it('covers every identical generic confirmation by its own identity, not by matching its text', async () => {
    const { tool, wake, conversations } = setup();
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'factory', ref: 'event-action-1', identity: 'github:workflow_run:42', label: 'Deploy 42',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    }];
    const generic = 'I made a change for you, but sensitive details were withheld.';
    grant.brain!.actions = ['action-1', 'action-2', 'action-3'].map(id => ({
      id, tool: 'calendar_update_event', certainty: 'confirmed' as const, confirmation: generic,
    }));
    grant.discovered.add('message_dan');
    const result = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: `I made a change for you, but sensitive details were withheld.`, category: 'status', suggestionScope: 'unknown',
        evidenceSources: ['factory'], eventIds: ['event-action-1'],
      },
    });
    expect(result.result).toMatchObject({ sent: true, changesListed: 3, changesSentSeparately: 0 });
    expect(grant.brain!.sent.at(-1)?.actionIds).toEqual(['action-1', 'action-2', 'action-3']);
    const lines = (conversations.messages.at(-1)?.text ?? '').split('\n').filter(line => line.startsWith('• '));
    expect(lines).toEqual([`• ${generic}`, `• ${generic}`, `• ${generic}`]);
  }, 15_000);

  it.each([
    ['unconfirmed', 'I created both issues.'],
    ['failed', 'Both issues have been created.'],
    ['unconfirmed', 'Begge sager er oprettet.'],
  ] as const)('reports mixed action outcomes from receipts (%s, %s)', async (certainty, claim) => {
    const { tool, wake, conversations } = setup();
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'factory', ref: 'event-action-1', identity: 'github:workflow_run:42', label: 'Deploy 42',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    }, {
      source: 'calendar', ref: 'appointment', identity: 'meeting-9', label: 'Dentist moved to 12:00',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    }];
    grant.brain!.actions = [
      { id: 'action-1', tool: 'create_issue', certainty: 'confirmed', confirmation: 'I created issue A.' },
      { id: 'action-2', tool: 'create_issue', certainty, confirmation: 'I could not confirm issue B.' },
    ];
    grant.discovered.add('message_dan');
    const send = (text: string, appointment = false) => tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text, title: text, category: 'status', suggestionScope: 'unknown',
        evidenceSources: [appointment ? 'calendar' : 'factory'], eventIds: [appointment ? 'appointment' : 'event-action-1'],
      },
    });
    expect((await send(claim + ' The deployment finished.')).outcome).toBe('ok');
    const message = conversations.messages.at(-1)?.text;
    expect(message).toContain('I created issue A.');
    expect(message).toContain('I could not confirm issue B.');
    expect(message).toContain('Deploy 42');
    expect(message).not.toContain(claim);
    expect(JSON.stringify(conversations.addMessageInputs.at(-1)?.replyNotification)).not.toContain(claim);
    expect((await send('Begge sager er oprettet. The appointment is now at noon.', true)).outcome).toBe('ok');
    expect(conversations.messages.at(-1)?.text).toBe('Dentist moved to 12:00');
    expect(grant.brain!.sent[1]).toMatchObject({ eventRefs: ['appointment'] });
    expect(grant.brain!.sent[1]).not.toHaveProperty('actionIds');
    const notification = JSON.stringify(conversations.addMessageInputs.at(-1)?.replyNotification);
    expect(notification).not.toContain('Begge');
    expect(notification).not.toContain('Dentist');
  });

  it.each(['missing', 'oversize'] as const)('leaves a %s finding out of both the message and durable coverage', async mode => {
    const { tool, wake, conversations } = setup();
    const grant = wake();
    const run = grant.brain!;
    const delivery = vi.fn(async () => {});
    run.work = {
      delivery, observe: async (_tool, _args, _asked, execute) => execute(),
      prepare: async () => {}, finish: async () => {}, together: () => false, recovered: new Map(),
    };
    const source = {
      source: 'calendar', observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    } as const;
    run.evidence = [
      { ...source, ref: 'a', identity: 'calendar:1', label: 'Meeting moved' },
      { ...source, ref: 'b', identity: 'calendar:2', label: mode === 'missing' ? '' : 'D'.repeat(1_500) },
    ];
    run.actions = [
      { id: 'action-1', tool: 'create_issue', certainty: 'confirmed', confirmation: 'I created issue A.' },
      { id: 'action-2', tool: 'create_issue', certainty: 'unconfirmed', confirmation: 'I could not confirm issue B.' },
    ];
    grant.discovered.add('message_dan');
    const result = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'Both issues are open. Your appointments changed.', category: 'status', suggestionScope: 'unknown',
        evidenceSources: ['calendar'], eventIds: ['a', 'b'],
      },
    });
    expect(result.outcome).toBe('ok');
    expect(run.sent).toMatchObject([{ eventRefs: ['a'], actionIds: ['action-1', 'action-2'] }]);
    expect(delivery).toHaveBeenCalledExactlyOnceWith(run.runId, expect.any(String), ['a']);
    expect(run.pendingFindings).toEqual(new Set(['b']));
    expect(conversations.messages.at(-1)?.text).toContain('Meeting moved');
    expect(conversations.messages.at(-1)?.text).not.toContain('DDD');
  });

  it('appends the changes after the policy checks, so they cannot change the category or cause a refusal, and keeps them off the lock screen', async () => {
    const { tool, wake, conversations } = setup();
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'factory', ref: 'event-action-1', identity: 'github:workflow_run:42', label: 'Deploy 42',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    }];
    // Words that would make the whole text a travel message if the changes were part of what is checked.
    grant.brain!.actions = [{ id: 'action-1', tool: 'calendar_create_events', certainty: 'confirmed', confirmation: 'I added the flight and the hotel booking to your calendar.' }];
    grant.discovered.add('message_dan');
    const result = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'The deploy finished.', category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-action-1'],
      },
    });
    expect(result.outcome).toBe('ok');
    expect(conversations.messages.at(-1)?.text).toContain('I added the flight and the hotel booking to your calendar.');
    const notification = conversations.addMessageInputs.at(-1)?.replyNotification;
    expect(notification?.evidence).toMatchObject({ category: 'status', relatedCategories: [], actionReceiptIds: ['action-1'] });
    expect(notification?.evidence).toMatchObject({ notificationBody: 'The deploy finished.' });
    expect(JSON.stringify(notification?.evidence)).not.toContain('flight');
  }, 15_000);

  it('does not pass the changes into the Inbox finding of a watched post, and leaves them pending for their own message', async () => {
    const deliverXFinding = vi.fn(async (_evidence: unknown, title: string, text: string) =>
      ({ id: 'a'.repeat(32), path: 'Inbox/Desktop handoffs.md', title, text, inboxOnly: false }));
    const { tool, wake, proactive } = setupWith({ deliverXFinding }, []);
    await proactive.settings.patch({ sources: { x: true } });
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'x', ref: 'post:100', identity: 'post:100', label: 'Watched post',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event', xDelivery: 'push',
    }];
    grant.brain!.actions = [{ id: 'action-1', tool: 'calendar_create_events', certainty: 'confirmed', confirmation: 'I added a lunch to your calendar.' }];
    grant.discovered.add('message_dan');
    const result = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'Desktop handoffs are available.', title: 'Desktop handoffs', category: 'news', suggestionScope: 'personal',
        evidenceSources: ['x'], eventIds: ['post:100'],
      },
    });
    expect(result.outcome, JSON.stringify(result)).toBe('ok');
    expect(deliverXFinding).toHaveBeenCalledTimes(1);
    expect(deliverXFinding).toHaveBeenCalledWith(expect.anything(), 'Desktop handoffs', 'Desktop handoffs are available.', expect.anything());
    expect(grant.brain!.sent.at(-1)?.actionIds).toBeUndefined();
    expect(grant.brain!.actions.map(action => action.id)).toEqual(['action-1']);
    expect(result.result).not.toHaveProperty('changesListed');
  }, 15_000);

  it('reports the real push state and flags an unbacked action claim in message_dan', async () => {
    let hasPriorReceipt = false;
    const { tool, wake, conversations } = setupWith({
      pushResult: 'refused',
      actionReceipts: {
        discard: async () => {},
        hasRecentSucceeded: async () => hasPriorReceipt,
      },
    }, []);
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'factory', ref: 'event-claim-1', identity: 'github:workflow_run:42', label: 'Deploy 42',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    }];
    grant.discovered.add('message_dan');
    const unbacked = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'I updated the calendar for the deploy window.',
        category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-claim-1'],
      },
    });
    expect(unbacked.outcome).toBe('ok');
    expect(unbacked.result).toMatchObject({
      sent: true,
      push: 'refused',
      pushed: false,
      pushNote: expect.stringContaining('approval notification was already delivered'),
      unconfirmedActionClaim: true,
    });
    expect(String((unbacked.result as { pushNote?: string }).pushNote)).toContain('Do not resend');
    expect(conversations.messages.at(-1)?.text).toContain('Note: no confirmed action receipt backs the change claimed above.');

    // A Danish wake message gets the Danish note; a near-limit message is never clipped to make room for the note.
    const danish = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'Jeg har opdateret din kalender for udrulningen.',
        category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-claim-1'],
      },
    });
    expect(danish.outcome).toBe('ok');
    expect(conversations.messages.at(-1)?.text).toContain('Bemærk: ingen bekræftet kvittering understøtter den ændring, der nævnes ovenfor.');

    const nearLimit = `I updated the calendar for the deploy window. ${'a'.repeat(1_430)}`;
    const unclipped = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: nearLimit,
        category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-claim-1'],
      },
    });
    expect(unclipped.outcome).toBe('ok');
    expect(unclipped.result).toMatchObject({ unconfirmedActionClaim: true });
    expect(conversations.messages.at(-1)?.text).toBe(nearLimit);

    // Once a confirmed receipt exists on the wake, a similar claim is not flagged.
    grant.brain!.actions = [{
      id: 'action-backed', tool: 'calendar_update_event', certainty: 'confirmed',
      confirmation: 'I updated the deploy window on your calendar.',
    }];
    const backed = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'I updated the calendar for the next deploy window.',
        category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-claim-1'],
      },
    });
    expect(backed.outcome).toBe('ok');
    expect(backed.result).not.toHaveProperty('unconfirmedActionClaim');

    // A confirmed receipt delivered by an earlier wake within 24 hours also backs a later wake's message_dan.
    grant.brain!.actions = [];
    hasPriorReceipt = true;
    const backedByPrior = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: "I've added your appointment and the travel time.",
        category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-claim-1'],
      },
    });
    expect(backedByPrior.outcome).toBe('ok');
    expect(backedByPrior.result).not.toHaveProperty('unconfirmedActionClaim');
    expect(conversations.messages.at(-1)?.text).toBe("I've added your appointment and the travel time.");
  }, 15_000);

  it('sends nothing from message_dan when the claim is lost while it prepares the message', async () => {
    let lost = false;
    const { tool, wake, pushes, conversations } = setupWith({
      actionReceipts: { discard: async () => {}, hasRecentSucceeded: async () => { lost = true; return false; } },
    }, []);
    const grant = wake();
    Object.assign(grant.brain!, { holdsLease: async () => !lost });
    grant.discovered.add('message_dan');
    const result = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'I updated the calendar for the deploy window.', category: 'status', suggestionScope: 'unknown',
        evidenceSources: ['factory'], evidence: [{ source: 'factory', ref: 'github:workflow_run:42', identity: 'github:workflow_run:42',
          label: 'Deploy 42', observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z' }],
      },
    });
    expect(result).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('no longer holds its work') } });
    expect(pushes).toEqual([]);
    expect(conversations.addMessageInputs).toEqual([]);
  }, 15_000);

  it('writes no watch finding once the claim is gone, and sends nothing when it is lost during that write', async () => {
    let lost = false;
    const deliverXFinding = vi.fn(async () => {
      lost = true;
      return { id: 'a'.repeat(32), path: 'Inbox/Watch finding.md', title: 'Desktop handoffs', text: 'Desktop handoffs are available.', inboxOnly: false };
    });
    const { tool, wake, pushes, conversations, proactive } = setupWith({ deliverXFinding }, []);
    await proactive.settings.patch({ sources: { x: true } });
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'x', ref: 'post:100', identity: 'post:100', label: 'Watched post',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event', xDelivery: 'push',
    }];
    Object.assign(grant.brain!, { holdsLease: async () => !lost });
    grant.discovered.add('message_dan');
    const message = () => tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'Desktop handoffs are available.', category: 'news', suggestionScope: 'personal', evidenceSources: ['x'], eventIds: ['post:100'],
      },
    });
    await expect(message()).resolves.toMatchObject({ outcome: 'refused' });
    expect(deliverXFinding).toHaveBeenCalledTimes(1);

    Object.assign(grant.brain!, { holdsLease: vi.fn(async () => false).mockResolvedValueOnce(true) });
    deliverXFinding.mockClear();
    await expect(message()).resolves.toMatchObject({ outcome: 'refused' });
    expect(deliverXFinding).not.toHaveBeenCalled();
    expect(pushes).toEqual([]);
    expect(conversations.addMessageInputs).toEqual([]);
  }, 15_000);

  it.each(['queued', 'failed'] as const)('tells the model not to resend message_dan when push state is %s', async (pushResult) => {
    const { tool, wake } = setupWith({ pushResult }, []);
    const grant = wake();
    grant.brain!.evidence = [{
      source: 'factory', ref: 'event-push-1', identity: 'github:workflow_run:43', label: 'Deploy 43',
      observedAt: '2026-11-16T09:58:00.000Z', verifiedAt: '2026-11-16T09:59:00.000Z', origin: 'event',
    }];
    grant.discovered.add('message_dan');
    const answer = await tool('call_tool', {
      turn: grant.turn, name: 'message_dan', arguments: {
        text: 'Deploy 43 finished cleanly.',
        category: 'status', suggestionScope: 'unknown', evidenceSources: ['factory'], eventIds: ['event-push-1'],
      },
    });
    expect(answer.outcome).toBe('ok');
    expect(answer.result).toMatchObject({
      sent: true,
      push: pushResult,
      pushed: false,
      pushNote: expect.stringContaining('Do not resend'),
    });
  }, 15_000);
});
