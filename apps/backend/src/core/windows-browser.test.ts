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

  it('answers look-only questions on a shared app tab from one fresh observation without acting or consulting Chrome', async () => {
    const tabId = 'web-' + randomUUID();
    const origin = { ownerId: 'owner', clientId: randomUUID(), surface: 'browser' as const, tabId };
    const grant = randomUUID();
    const pcTool = vi.fn();
    const decide = vi.fn();
    const verify = vi.fn();
    const progressCommands: Array<{ view?: { data?: { content?: string } } }> = [];
    const observe = vi.fn(async (_origin: typeof origin & { grant?: string }, op: WindowsBrowserRequest) => {
      expect(op).toEqual({ kind: 'inspect', tabId });
      expect(_origin.grant).toBe(grant);
      return {
        tabId,
        snapshotId: randomUUID(),
        title: 'Example Docs',
        url: 'https://example.org/docs',
        elements: [
          { index: 0, role: 'heading', name: 'Getting started', value: '' },
          { index: 1, role: 'paragraph', name: 'Read the overview first.', value: '' },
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

    // Implicit look-only goal (e.g. "Can you see the browser window?") finishes in 1 inspect call.
    const implicit = await windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'Can you see the browser window?' }, request, new AbortController().signal));
    expect(implicit).toMatchObject({
      status: 'completed',
      browser: 'shared app tab',
      tabId,
      steps: 1,
      observed: {
        title: 'Example Docs',
        url: 'https://example.org/docs',
        elements: [
          { index: 0, role: 'heading', name: 'Getting started', value: '' },
          { index: 1, role: 'paragraph', name: 'Read the overview first.', value: '' },
        ],
      },
    });
    expect((implicit as { result: string }).result).toContain('shared app tab');
    expect(observe).toHaveBeenCalledTimes(1);
    expect(decide).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(pcTool).not.toHaveBeenCalled();
    expect(progressCommands[0]?.view?.data?.content).toContain('Browser: shared app tab');

    // Explicit observe mode also finishes in 1 inspect call, and another tabId is refused.
    observe.mockClear();
    const explicit = await windowsTurn.run(origin, () =>
      browserDoShared.execute({ goal: 'Summarise this page', mode: 'observe' }, request, new AbortController().signal));
    expect(explicit).toMatchObject({ status: 'completed', browser: 'shared app tab', tabId, steps: 1 });
    expect(observe).toHaveBeenCalledTimes(1);
    await expect(windowsTurn.run(origin, () =>
      browserDo.execute({ goal: 'Can you see it?', tabId: 'web-' + randomUUID() }, request, new AbortController().signal)))
      .rejects.toThrow(/only covers the shared Jarvis browser tab/u);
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
