import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { draftMessageTool, messageDraftAudit, registerMessageDraftReceipt, releaseMessageDraftReceipts } from './messages.js';
import { withConfirmationTurn } from './owner-interactions.js';
import { phoneTurn } from './phone-origin.js';
import { WorkspaceCommandBroker } from './workspace-commands.js';

describe('Messages draft dispatch', () => {
  const ownerId = 'c0dceda1-b5c5-498a-9567-96f1c48b37d6';
  const args = { recipient: 'Alex', body: 'Ten minutes.' };
  function fixture() {
    const broker = new WorkspaceCommandBroker();
    const origin = { ownerId, ownerSessionId: 'phone', messages: { sessionId: '7', grantId: 'call' } };
    const calls: string[] = [];
    let response: 'ok' | 'reject-frame' | 'disconnect' | 'refuse' = 'ok';
    const phone = broker.connect(ownerId, (event, data) => {
      if (event !== 'workspace-command') return true;
      if (response === 'reject-frame') return false;
      const { command } = data as { command: { commandId: string } };
      calls.push(command.commandId);
      if (response === 'disconnect') queueMicrotask(() => phone.close());
      else queueMicrotask(() => broker.acknowledge(ownerId, phone.sessionId, command.commandId, response === 'ok',
        response === 'refuse' ? 'Preview already open.' : undefined, response === 'refuse' ? 'refused' : undefined,
        undefined, undefined, undefined, origin.ownerSessionId));
      return true;
    }, false, undefined, undefined, origin.ownerSessionId);
    broker.updateSnapshot(ownerId, phone.sessionId, { windows: [], contextPanelOpen: false, device: { kind: 'phone' } });
    const ready = () => broker.updateSnapshot(ownerId, phone.sessionId, {
      windows: [], contextPanelOpen: false, device: { kind: 'phone', messageDraft: true },
    });
    const request = () => ({ jarvisPi: 'turn', server: { ownerObjectId: ownerId, workspaceCommands: broker } }) as FastifyRequest;
    const run = (input: unknown = args, from = request()) => phoneTurn.run(origin, () => withConfirmationTurn('23', () =>
      draftMessageTool.execute(input, from, AbortSignal.timeout(5000))));
    return { calls, request, run, ready, phone, respond(next: typeof response) { response = next; } };
  }

  // The receipt route over a store with the SQL guard: only this binding's row, still prepared or already this outcome.
  async function receiptRoute() {
    let row: { draftBinding?: string; messageDraft: string } | undefined;
    let reached = () => {};
    const settle = vi.fn(async (messageId: string, draftBinding: string, outcome: string) => {
      if (messageId !== '23' || row?.draftBinding !== draftBinding || !['prepared', outcome].includes(row.messageDraft)) return false;
      row.messageDraft = outcome;
      return true;
    });
    const app = Fastify();
    app.decorate('ownerObjectId', ownerId);
    app.decorate('nowEventHub', { publish: () => {} } as never);
    // The route reads this just before it looks for a held row, and runs on to its wait without yielding.
    app.decorate('toolCallStore', { get settleMessageDraft() { reached(); return settle; } } as never);
    app.decorateRequest('principal', null);
    app.decorateRequest('ownerSession', null);
    app.addHook('preHandler', async request => {
      request.principal = { objectId: ownerId } as never;
      request.ownerSession = { id: request.headers['x-login'] } as never;
    });
    registerMessageDraftReceipt(app);
    await app.ready();
    const send = (commandId: string, outcome: string, login = 'phone', messageId = '23') => {
      const arrived = Promise.withResolvers<void>();
      reached = arrived.resolve;
      const status = app.inject({ method: 'POST', url: '/now/workspace/messages/receipt', headers: { 'x-login': login },
        payload: { commandId, messageId, outcome } }).then(response => response.statusCode);
      return { status, arrived: arrived.promise };
    };
    return { settle, send, store(audit: { draftBinding?: string; messageDraft: string }) { row = { ...audit }; return row; } };
  }

  it('holds an early receipt until its row is stored, and only the first outcome from that phone and command wins', async () => {
    const f = fixture();
    const route = await receiptRoute();
    f.ready();
    try {
      const from = f.request();
      await f.run(args, from);
      const commandId = f.calls[0]!;
      const early = route.send(commandId, 'cancelled');
      await early.arrived;
      const duplicate = route.send(commandId, 'cancelled');
      await duplicate.arrived;
      // Answered at once, without the row: another outcome, phone, command or message.
      expect(await route.send(commandId, 'submitted').status).toBe(409);
      expect(await route.send(commandId, 'cancelled', 'other-phone').status).toBe(409);
      expect(await route.send(randomUUID(), 'cancelled').status).toBe(409);
      expect(await route.send(commandId, 'cancelled', 'phone', '24').status).toBe(409);
      const audit = messageDraftAudit(from, 'ok')!;
      expect(route.settle).not.toHaveBeenCalledWith('23', audit.draftBinding, expect.anything());
      const row = route.store(audit);
      releaseMessageDraftReceipts(from);
      expect([await early.status, await duplicate.status]).toEqual([204, 204]);
      expect(await route.send(commandId, 'submitted').status).toBe(409);
      expect(await route.send(commandId, 'cancelled').status).toBe(204);
      expect(row.messageDraft).toBe('cancelled');
    } finally { f.phone.close(); }
  });

  it('answers a receipt as unmatched when no row will carry its command', async () => {
    const f = fixture();
    const route = await receiptRoute();
    f.ready();
    try {
      f.respond('refuse');
      await expect(f.run()).rejects.toMatchObject({ dispatchState: 'sent_refused' });
      expect(await route.send(f.calls[0]!, 'cancelled').status).toBe(409);
      // The handoff worked, but its row was never stored.
      f.respond('ok');
      const from = f.request();
      await f.run({ ...args, body: 'Fifteen minutes.' }, from);
      const early = route.send(f.calls[1]!, 'cancelled');
      await early.arrived;
      releaseMessageDraftReceipts(from);
      expect(await early.status).toBe(409);
    } finally { f.phone.close(); }
  });

  it('stops holding a receipt when the row never finishes', async () => {
    const f = fixture();
    const route = await receiptRoute();
    f.ready();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await f.run();
      const early = route.send(f.calls[0]!, 'cancelled');
      await early.arrived;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(await early.status).toBe(409);
    } finally { vi.useRealTimers(); f.phone.close(); }
  });

  it('can retry after an old phone, missing preview and a rejected frame, with one successful dispatch', async () => {
    const f = fixture();
    try {
      await expect(f.run()).rejects.toThrow(/Update the app/u);
      f.ready();
      await expect(f.run({ action: 'approve', revision: 'current' })).rejects.toThrow(/No current Messages preview/u);
      await expect(f.run({ action: 'approve', revision: 'current' })).rejects.toThrow(/No current Messages preview/u);
      f.respond('reject-frame');
      await expect(f.run()).rejects.toMatchObject({ dispatchState: 'not_sent' });
      f.respond('ok');
      await expect(f.run()).resolves.toMatchObject({ status: 'pending_on_iphone' });
      await expect(f.run()).rejects.toThrow(/already/u);
      expect(f.calls).toHaveLength(1);
    } finally { f.phone.close(); }
  });

  it('distinguishes an edit and a second recipient from a replay, leaving the phone in control', async () => {
    const f = fixture();
    f.ready();
    try {
      const first = f.run();
      await expect(f.run()).rejects.toThrow(/already/u);
      await first;
      f.respond('refuse');
      await expect(f.run({ ...args, body: 'Fifteen minutes.' })).rejects.toMatchObject({ dispatchState: 'sent_refused' });
      f.respond('ok');
      await expect(f.run({ ...args, recipient: 'Taylor' })).resolves.toMatchObject({ status: 'pending_on_iphone' });
      await expect(f.run()).rejects.toThrow(/already/u);
      expect(new Set(f.calls).size).toBe(3);
    } finally { f.phone.close(); }
  });

  it('never retries a handoff whose acknowledgement was lost', async () => {
    const f = fixture();
    f.ready();
    f.respond('disconnect');
    await expect(f.run()).rejects.toMatchObject({ outcomeUnknown: true });
    await expect(f.run()).rejects.toThrow(/already/u);
    expect(f.calls).toHaveLength(1);
  });
});
