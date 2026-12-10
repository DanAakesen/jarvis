import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createBrowserAgent, createBrowserAgentModule } from './browser-agent.js';
import { WindowsBrowserChannel, type WindowsBrowserFrame, type WindowsBrowserRequest } from './windows-browser.js';
import { windowsTurn } from './windows-origin.js';

describe('Windows pane operations', () => {
  it('accepts one exact owner/session/tab acknowledgement and cancels abandoned operations', async () => {
    const channel = new WindowsBrowserChannel();
    const sessionId = randomUUID();
    let frame: WindowsBrowserFrame | undefined;
    const cancellations: string[] = [];
    channel.connect('owner', sessionId, command => {
      if (command.kind === 'cancel') cancellations.push(command.id);
      else frame = command;
      return true;
    });
    const target = { kind: 'inspect', tabId: 'web-' + randomUUID() } as const;
    const abort = new AbortController();
    const first = channel.request('owner', sessionId, target, abort.signal);
    const id = frame!.id;
    for (const [owner,session,tab] of [['other',sessionId,target.tabId],['owner',randomUUID(),target.tabId],['owner',sessionId,randomUUID()]]) {
      expect(channel.receipt(owner!,session!,id,tab!,true,{})).toBe(false);
    }
    expect(channel.receipt('owner',sessionId,id,target.tabId,true,{title:'Forecast'})).toBe(true);
    await expect(first).resolves.toEqual({title:'Forecast'});
    expect(channel.receipt('owner',sessionId,id,target.tabId,true,{})).toBe(false);
    const next = channel.request('owner',sessionId,target,abort.signal);
    abort.abort();
    await expect(next).rejects.toThrow();
    expect(cancellations).toEqual([frame!.id]);
  });

  it('runs the same Decision and verification loop on the original tab and never consults PC Chrome', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId:'owner', clientId:randomUUID(), surface:'browser' as const, tabId };
    const grant = randomUUID();
    let followed = false;
    const pcTool = vi.fn();
    const observe = vi.fn(async (_origin: typeof origin & {grant?:string}, op: WindowsBrowserRequest) => {
      expect(op.tabId).toBe(tabId);
      expect(_origin.grant).toBe(grant);
      if (op.kind === 'inspect') return { tabId, snapshotId:randomUUID(), title:followed?'Forecast':'Home',
        url:'https://example.org/' + (followed?'forecast':'home'), elements:[{index:0,role:'link',name:'Forecast',value:''}] };
      if (op.kind === 'act') { followed=true; return {acted:true,action:op.input.action}; }
      throw Error('Unexpected navigation');
    });
    const request = { principal:{objectId:'owner'}, server:{ownerObjectId:'owner',workspaceCommands:{
      requestWindowsBrowser:observe, execute:async()=>undefined},jarvisTools:{get:pcTool}},
      requireSharedScreenContext:true, sharedScreenContext:{screenDescription:'The weather tab',windowsTab:{id:tabId,grant}},
      log:{info:vi.fn(),warn:vi.fn()} } as unknown as FastifyRequest;
    const verify = vi.fn(async () => followed);
    const agent = createBrowserAgent({decide:async()=>followed?{operation:'done',confidence:1}:{operation:'click',targetIndex:0,confidence:1}},
      {generateText:async()=>null,verifyCompletion:verify});
    const task = {goal:'Open forecast',screenDescription:'The weather tab'};
    await expect(windowsTurn.run(origin,()=>agent.runSharedTask(task,request,new AbortController().signal))).resolves.toMatchObject({status:'completed',tabId});
    expect(verify.mock.calls).toHaveLength(1);
    expect(observe.mock.calls.filter(([,op])=>op.kind==='act')).toHaveLength(1);
    expect(pcTool).not.toHaveBeenCalled();
    request.sharedScreenContext={screenDescription:'The weather tab',windowsTab:{id:'web-'+randomUUID(),grant}};
    await expect(windowsTurn.run(origin,()=>agent.runSharedTask(task,request,new AbortController().signal))).rejects.toThrow(/share/i);
  });

  it('sends a site request from the desktop app to Dan’s Chrome, and to the panel only when asked', async () => {
    const origin = { ownerId:'owner', clientId:randomUUID(), surface:'desktop' as const };
    const panel = vi.fn(async () => { throw Error('panel'); });
    const chrome = vi.fn(async () => { throw Error('chrome'); });
    const request = { principal:{objectId:'owner'}, server:{ownerObjectId:'owner',workspaceCommands:{requestWindowsBrowser:panel,execute:async()=>undefined},
      jarvisTools:{get:()=>({execute:chrome})},settingsStore:undefined}, log:{info:vi.fn(),warn:vi.fn()} } as unknown as FastifyRequest;
    const agent = createBrowserAgent({decide:async()=>({operation:'done',confidence:1})},{generateText:async()=>null,verifyCompletion:async()=>true});
    const browserDo = createBrowserAgentModule(agent).tools.find(tool=>tool.name==='browser_do')!;
    const ask = (input: Record<string, unknown>) => windowsTurn.run(origin,()=>browserDo.execute(input,request,new AbortController().signal) as Promise<unknown>);
    await expect(ask({goal:'Go to google',url:'https://www.google.com/'})).rejects.toThrow('chrome');
    expect(chrome.mock.calls[0]?.[0]).toEqual({target:'url',value:'https://www.google.com/'});
    expect(panel).not.toHaveBeenCalled();
    await expect(ask({goal:'Show the article',url:'https://example.org/article',surface:'panel'})).rejects.toThrow();
    expect(panel).toHaveBeenCalledTimes(1);
    await expect(browserDo.execute({goal:'Show the article',surface:'panel'},request,new AbortController().signal)).rejects.toThrow(/only available from the Jarvis app/u);
  });

  it('observes a shared app tab in one step only on explicit mode "observe", redacts sensitive controls and credential URL params without false positives, and keeps no-mode on the act path', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const grant = randomUUID();
    const pcTool = vi.fn();
    const decide = vi.fn(async () => ({ operation: 'done' as const, confidence: 1 }));
    const verify = vi.fn(async () => true);
    const progressCommands: Array<{ view?: { data?: { content?: string } } }> = [];
    let empty = false;
    const observe = vi.fn(async (_origin: typeof origin & { grant?: string }, op: WindowsBrowserRequest) => {
      expect(op).toEqual({ kind: 'inspect', tabId });
      expect(_origin.grant).toBe(grant);
      return {
        tabId,
        snapshotId: randomUUID(),
        title: 'Hotpot Tokenization Guide 2026',
        url: 'https://example.org/docs?q=hotpot&token=secret123&apiKey=k9&sig=abc&page=2#section=top&code=482913&auth_token=xyz',
        elements: empty ? [] : [
          { index: 0, role: 'heading', name: 'Getting started 482913', value: '' },
          // True positives: sensitive field names (word/segment boundaries: camelCase, snake_case, kebab-case, spaces)
          { index: 1, role: 'textbox', name: 'userPassword', value: 'hunter2' },
          { index: 2, role: 'textbox', name: 'api_token', value: 'tok_live_123' },
          { index: 3, role: 'textbox', name: 'client-secret', value: 'shh' },
          { index: 4, role: 'textbox', name: 'One-time verification code', value: '482913' },
          { index: 5, role: 'textbox', name: 'OTP', value: '482913' },
          // True positive: code control value redacted; contiguous Luhn card number redacted
          { index: 6, role: 'textbox', name: 'Login PIN', value: '482913' },
          { index: 7, role: 'textbox', name: 'Billing note', value: 'Card 4532-0151-1283-0366' },
          // False positives that MUST be preserved: substring words, non-code numbers, scattered digits
          { index: 8, role: 'textbox', name: 'Hotpot order', value: '2026' },
          { index: 9, role: 'textbox', name: 'Footprint', value: '1234' },
          { index: 10, role: 'textbox', name: 'Secretary', value: '14999' },
          { index: 11, role: 'textbox', name: 'Tokenization', value: 'Ref 4532 item 0151 batch 1283 lot 0366' },
          { index: 12, role: 'textbox', name: 'Postal code', value: '2100' },
        ],
      };
    });
    const request = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: {
          requestWindowsBrowser: observe,
          execute: async (_owner: string, command: { view?: { data?: { content?: string } } }) => {
            progressCommands.push(command);
          },
        },
        jarvisTools: { get: pcTool },
        settingsStore: undefined,
      },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'The docs tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide }, { generateText: async () => null, verifyCompletion: verify });
    const tools = createBrowserAgentModule(agent).tools;
    const browserDoShared = tools.find((tool) => tool.name === 'browser_do_shared')!;
    const browserDo = tools.find((tool) => tool.name === 'browser_do')!;

    // Explicit observe finishes in 1 inspect call, carries acted:false, redacts sensitive controls & URL params, and never calls decide/Chrome.
    const observed = await windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'Can you see the browser window?', mode: 'observe' }, request, new AbortController().signal));
    expect(observed).toMatchObject({
      status: 'completed',
      acted: false,
      browser: 'shared app tab',
      tabId,
      steps: 1,
      observed: {
        title: 'Hotpot Tokenization Guide 2026',
        url: 'https://example.org/docs?q=hotpot&page=2#section=top',
        elements: [
          { index: 0, role: 'heading', name: 'Getting started 482913', value: '' },
          { index: 6, role: 'textbox', name: 'Login PIN', value: '[redacted]' },
          { index: 7, role: 'textbox', name: 'Billing note', value: 'Card [redacted]' },
          { index: 8, role: 'textbox', name: 'Hotpot order', value: '2026' },
          { index: 9, role: 'textbox', name: 'Footprint', value: '1234' },
          { index: 10, role: 'textbox', name: 'Secretary', value: '14999' },
          { index: 11, role: 'textbox', name: 'Tokenization', value: 'Ref 4532 item 0151 batch 1283 lot 0366' },
          { index: 12, role: 'textbox', name: 'Postal code', value: '2100' },
        ],
      },
    });
    expect((observed as { result: string }).result).toContain('Nothing was clicked or changed; to take an action, call again with mode "act".');
    expect(observe).toHaveBeenCalledTimes(1);
    expect(decide).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(pcTool).not.toHaveBeenCalled();
    expect(progressCommands[0]?.view?.data?.content).toContain('Browser: shared app tab');

    // Empty snapshot reports empty/loading instead of bare completed.
    empty = true;
    const emptyResult = await windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'What is on this page?', mode: 'observe' }, request, new AbortController().signal));
    expect(emptyResult).toMatchObject({ status: 'completed', acted: false, steps: 1 });
    expect((emptyResult as { result: string }).result).toMatch(/empty or was still loading/u);

    // Omitting mode stays on the act path (calls Decision), even for look-like phrasing.
    empty = false;
    observe.mockClear();
    const actResult = await windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'Read the terms and accept them' }, request, new AbortController().signal));
    expect(actResult).toMatchObject({ status: 'completed', browser: 'shared app tab', tabId });
    expect((actResult as { acted?: boolean }).acted).toBeUndefined();
    expect(decide).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);

    // Another tabId is refused.
    await expect(windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Can you see it?', mode: 'observe', tabId: 'web-' + randomUUID() }, request, new AbortController().signal)))
      .rejects.toThrow(/only covers the shared Jarvis browser tab/u);
  });

  it('returns not_completed with the last observation if an act run on a shared app tab hits the step limit with zero actions', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const grant = randomUUID();
    const observe = vi.fn(async (_origin: typeof origin & { grant?: string }, op: WindowsBrowserRequest) => {
      if (op.kind === 'inspect') {
        return {
          tabId,
          snapshotId: randomUUID(),
          title: 'Status Page',
          url: 'https://example.org/status?session=secret-sess&view=all',
          elements: [{ index: 0, role: 'heading', name: 'All systems operational', value: '' }],
        };
      }
      return { acted: true, action: op.input.action };
    });
    const request = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: { requestWindowsBrowser: observe, execute: async () => undefined },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'The status tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;

    // Decision always returns done, verify always returns false -> 2 steps with zero actions taken.
    const noActAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'done', confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => false },
      { maxSteps: 2 },
    );
    const noActResult = await windowsTurn.run(origin, () =>
      noActAgent.runSharedTask({ goal: 'Click submit', screenDescription: 'The status tab' }, request, new AbortController().signal));
    expect(noActResult).toMatchObject({
      status: 'not_completed',
      acted: false,
      browser: 'shared app tab',
      tabId,
      steps: 2,
      observed: { title: 'Status Page', url: 'https://example.org/status?view=all' },
    });
    expect(noActResult.result).toContain('was NOT performed and could not be completed');
    expect(noActResult.result).not.toContain('call again with mode "act"');

    // When an action WAS taken, hitting the step limit still throws the refusal.
    const actedAgent = createBrowserAgent(
      { decide: async () => ({ operation: 'click', targetIndex: 0, confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => false },
      { maxSteps: 2 },
    );
    await expect(windowsTurn.run(origin, () =>
      actedAgent.runSharedTask({ goal: 'Click the link', screenDescription: 'The status tab' }, request, new AbortController().signal)))
      .rejects.toThrow(/stopped after 2 steps without verified completion/u);
  });

  it('refuses url on the shared path, preserves Voice routing, and navigates the originating tab on unshared browser turns', async () => {
    const tabId = 'web-' + randomUUID();
    const typedOrigin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const grant = randomUUID();
    const chrome = vi.fn(async () => { throw Error('chrome'); });
    const panel = vi.fn(async (_origin: unknown, op: WindowsBrowserRequest) => {
      if (op.kind === 'open') {
        expect(op).toEqual({ kind: 'open', tabId, url: 'https://example.org/article', create: false });
        return { tabId };
      }
      if (op.kind === 'inspect') {
        return { tabId, snapshotId: randomUUID(), title: 'Article', url: 'https://example.org/article', elements: [] };
      }
      throw Error('Unexpected op');
    });
    const sharedRequest = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: { requestWindowsBrowser: panel, execute: async () => undefined },
        jarvisTools: { get: () => ({ execute: chrome }) },
        settingsStore: undefined,
      },
      requireSharedScreenContext: true,
      sharedScreenContext: { screenDescription: 'The docs tab', windowsTab: { id: tabId, grant } },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide: async () => ({ operation: 'done', confidence: 1 }) }, { generateText: async () => null, verifyCompletion: async () => true });
    const tools = createBrowserAgentModule(agent).tools;
    const browserDo = tools.find((tool) => tool.name === 'browser_do')!;
    const browserDoShared = tools.find((tool) => tool.name === 'browser_do_shared')!;

    // Item 6: passing url on the shared path is refused instead of silently dropped.
    await expect(windowsTurn.run(typedOrigin, () =>
      browserDo.execute({ goal: 'Go to example', url: 'https://example.org/' }, sharedRequest, new AbortController().signal)))
      .rejects.toThrow(/cannot navigate to a new URL/u);
    await expect(windowsTurn.run(typedOrigin, () =>
      browserDoShared.execute({ goal: 'Go to example', url: 'https://example.org/' }, sharedRequest, new AbortController().signal)))
      .rejects.toThrow(/cannot navigate to a new URL/u);
    // Explicit surface:"chrome" on a typed shared tab still routes to Chrome.
    await expect(windowsTurn.run(typedOrigin, () =>
      browserDo.execute({ goal: 'Go to example', surface: 'chrome', url: 'https://example.org/' }, sharedRequest, new AbortController().signal)))
      .rejects.toThrow('chrome');
    expect(chrome).toHaveBeenCalledTimes(1);

    // Item 5: on a Voice shared-tab turn (origin.grant bound), surface:"chrome" does not bypass the shared path.
    const voiceOrigin = { ...typedOrigin, grant };
    chrome.mockClear();
    await expect(windowsTurn.run(voiceOrigin, () =>
      browserDo.execute({ goal: 'Go to example', surface: 'chrome', url: 'https://example.org/' }, sharedRequest, new AbortController().signal)))
      .rejects.toThrow(/cannot navigate to a new URL/u);
    expect(chrome).not.toHaveBeenCalled();

    // Item 4: on an unshared Windows browser turn, surface:"panel" with url navigates origin.tabId (create: false).
    const unsharedRequest = {
      ...sharedRequest,
      requireSharedScreenContext: false,
      sharedScreenContext: undefined,
    } as unknown as FastifyRequest;
    const opened = await windowsTurn.run(typedOrigin, () =>
      browserDo.execute({ goal: 'Show the article', surface: 'panel', url: 'https://example.org/article' }, unsharedRequest, new AbortController().signal));
    expect(opened).toMatchObject({ status: 'completed', browser: 'Jarvis app panel tab', tabId });
  });

  it('refuses reading an unshared panel tab when no share grant is bound to the turn', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const observe = vi.fn();
    const request = {
      principal: { objectId: 'owner' },
      server: {
        ownerObjectId: 'owner',
        workspaceCommands: { requestWindowsBrowser: observe, execute: async () => undefined },
        jarvisTools: { get: vi.fn() },
        settingsStore: undefined,
      },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as FastifyRequest;
    const agent = createBrowserAgent({ decide: vi.fn() }, { generateText: async () => null, verifyCompletion: vi.fn() });
    const tools = createBrowserAgentModule(agent).tools;
    const browserDo = tools.find((tool) => tool.name === 'browser_do')!;
    const browserDoShared = tools.find((tool) => tool.name === 'browser_do_shared')!;

    await expect(windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'What is on this page?', surface: 'panel', mode: 'observe' }, request, new AbortController().signal)))
      .rejects.toThrow(/not shared with this turn/u);
    await expect(windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Click the link', surface: 'panel' }, request, new AbortController().signal)))
      .rejects.toThrow(/not shared with this turn/u);
    await expect(windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'Can you see it?' }, request, new AbortController().signal)))
      .rejects.toThrow(/share a Chrome tab or Jarvis browser tab/u);
    expect(observe).not.toHaveBeenCalled();
  });
});
