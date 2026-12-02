import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createBrowserAgent } from './browser-agent.js';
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
    request.sharedScreenContext=undefined;
    await expect(windowsTurn.run(origin,()=>agent.runSharedTask(task,request,new AbortController().signal))).rejects.toThrow(/share/i);
  });
});
