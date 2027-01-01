import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { draftMessageTool } from './messages.js';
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
    const run = (input: unknown = args) => phoneTurn.run(origin, () => withConfirmationTurn('23', () =>
      draftMessageTool.execute(input, { jarvisPi: 'turn', server: { ownerObjectId: ownerId, workspaceCommands: broker } } as FastifyRequest,
        AbortSignal.timeout(5000))));
    return { calls, run, ready, phone, respond(next: typeof response) { response = next; } };
  }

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
