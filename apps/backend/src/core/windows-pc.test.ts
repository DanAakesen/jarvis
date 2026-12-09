import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { ToolFailure } from './tool-registry.js';
import { registerWindowsPcRoutes, WindowsPcChannel, type WindowsPcFrame } from './windows-pc.js';

const owner = '11111111-2222-4333-8444-555555555555';

async function server(caller = owner) {
  const channel = new WindowsPcChannel();
  const published: unknown[] = [];
  const app = Fastify();
  app.decorate('ownerObjectId', owner);
  app.decorate('workspaceCommands', { windowsPc: channel });
  app.decorate('jarvisActivityHub', { publish: (event: unknown) => published.push(event) });
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: caller }; });
  registerWindowsPcRoutes(app as never);
  await app.ready();
  const sessionId = randomUUID();
  const frames: WindowsPcFrame[] = [];
  const cancelled: string[] = [];
  const connect = (capabilities: Parameters<WindowsPcChannel['connect']>[3]) => channel.connect(
    owner, sessionId, randomUUID(), capabilities, (frame) => { if ('command' in frame) frames.push(frame); else cancelled.push(frame.id); return true; });
  return { app, channel, published, sessionId, frames, cancelled, connect };
}

describe('the Windows app channel for PC commands', () => {
  it('takes one receipt from the owner for a pending command, over HTTP', async () => {
    const { app, channel, sessionId, frames, connect } = await server();
    connect(['media']);
    const pending = channel.request(owner, sessionId, 'media', { action: 'mute' }, new AbortController().signal);
    const url = `/now/windows/pc/${frames[0]!.id}/receipt`;
    const post = (payload: object) => app.inject({ method: 'POST', url, payload });
    expect((await post({ sessionId, result: { controlled: true }, error: 'failed' })).statusCode).toBe(400);
    expect((await post({ sessionId: randomUUID(), result: { controlled: true } })).statusCode).toBe(409);
    expect((await post({ sessionId, result: { controlled: true, action: 'mute' } })).statusCode).toBe(204);
    await expect(pending).resolves.toEqual({ result: { controlled: true, action: 'mute' } });
    expect((await post({ sessionId, result: {} })).statusCode).toBe(409);
    await app.close();
  });

  it('refuses a receipt from anyone but the owner', async () => {
    const { app, sessionId } = await server('99999999-2222-4333-8444-555555555555');
    const reply = await app.inject({ method: 'POST', url: `/now/windows/pc/${randomUUID()}/receipt`, payload: { sessionId, error: 'failed' } });
    expect(reply.statusCode).toBe(403);
    await app.close();
  });

  it('fails a pending command that may have happened when the app disconnects, and cancels an abandoned one', async () => {
    const { channel, sessionId, frames, cancelled, connect } = await server();
    const detach = connect(['media']);
    const lost = channel.request(owner, sessionId, 'media', {}, new AbortController().signal);
    detach();
    const error = await lost.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ToolFailure);
    expect((error as ToolFailure).outcomeUnknown).toBe(true);

    connect(['media']);
    const abort = new AbortController();
    const abandoned = channel.request(owner, sessionId, 'media', {}, abort.signal);
    abort.abort();
    await expect(abandoned).rejects.toThrow();
    expect(cancelled).toEqual([frames[1]!.id]);
  });

  it('publishes a wake only from an app that declared it, with a valid time, at most once a second', async () => {
    const { app, published, sessionId, connect } = await server();
    const wake = (at: string) => app.inject({ method: 'POST', url: '/now/windows/wake', payload: { sessionId, at } });
    expect((await wake('2026-01-02T03:04:05.000Z')).statusCode).toBe(409);
    connect(['wake']);
    expect((await wake('yesterday')).statusCode).toBe(400);
    expect((await wake('2026-01-02T03:04:05.000Z')).statusCode).toBe(204);
    expect((await wake('2026-01-02T03:04:06.000Z')).statusCode).toBe(429);
    expect(published).toEqual([{ type: 'voice.wake', at: '2026-01-02T03:04:05.000Z' }]);
    await app.close();
  });
});
