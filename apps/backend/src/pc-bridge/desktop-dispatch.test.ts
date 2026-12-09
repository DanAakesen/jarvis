import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ToolRefusal } from '../core/tool-registry.js';
import { windowsTurn } from '../core/windows-origin.js';
import { parseWindowsPcCapabilities, pcOffline, WindowsPcChannel, type WindowsPcAnswer, type WindowsPcCapability, type WindowsPcFrame } from '../core/windows-pc.js';
import { createPcBridgeModule } from './bridge.js';

const owner = '11111111-2222-4333-8444-555555555555';
const logger = { info: () => undefined };
const live = () => new AbortController().signal;
const all: WindowsPcCapability[] = ['apps', 'media', 'clipboard', 'windows', 'chrome'];

class PcSocket extends EventEmitter {
  readyState = 1;
  readonly sent: { command: string }[] = [];
  send(data: string, callback?: (error?: Error) => void): void {
    this.sent.push(JSON.parse(data) as { command: string });
    callback?.();
  }
  close(): void { this.readyState = 3; }
}

function setup(options: { desktop?: readonly WindowsPcCapability[]; bridge?: boolean } = {}) {
  const module = createPcBridgeModule();
  const socket = new PcSocket();
  if (options.bridge) module.connection.attach(socket as never);
  const channel = new WindowsPcChannel();
  const clientId = randomUUID();
  const frames: WindowsPcFrame[] = [];
  const sessionId = randomUUID();
  if (options.desktop) channel.connect(owner, sessionId, clientId, options.desktop, (frame) => { if ('command' in frame) frames.push(frame); return true; });
  const request = {
    log: logger, agentPrincipal: null, principal: { objectId: owner },
    server: { ownerObjectId: owner, workspaceCommands: { windowsPc: channel } },
  } as unknown as FastifyRequest;
  const run = (name: string, input: unknown) =>
    module.tools.find((tool) => tool.name === name)!.execute(input, request, live()) as Promise<unknown>;
  const answer = async (result: WindowsPcAnswer) => {
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(channel.receipt(owner, sessionId, frames[0]!.id, result)).toBe(true);
  };
  return { module, socket, channel, clientId, frames, run, answer };
}

describe('PC tools with the Windows app', () => {
  it('go to the app when it has declared the capability, and leave the bridge alone', async () => {
    const { socket, frames, run, answer } = setup({ desktop: all, bridge: true });
    const done = run('pc_media', { action: 'mute' });
    await answer({ result: { controlled: true, action: 'mute' } });
    await expect(done).resolves.toEqual({ controlled: true, action: 'mute' });
    expect(frames[0]).toMatchObject({ command: 'media', arguments: { action: 'mute' } });
    expect(frames[0]!.expiresAt).toBeGreaterThan(Date.now());
    expect(socket.sent).toEqual([]);
  });

  it('use the bridge when the app has not declared the capability', async () => {
    const { module, socket, frames, run } = setup({ desktop: ['wake'], bridge: true });
    const done = run('pc_media', { action: 'mute' });
    await vi.waitFor(() => expect(socket.sent.map((sent) => sent.command)).toEqual(['media']));
    expect(frames).toEqual([]);
    await module.connection.close();
    await done.catch(() => undefined);
  });

  it('give one refusal, the same for every tool, when neither the app nor the bridge is connected', async () => {
    const { run } = setup();
    for (const [name, input] of [['pc_media', { action: 'mute' }], ['pc_open', { target: 'url', value: 'https://example.org/' }],
      ['pc_close', { app: 'Spotify' }], ['pc_browser_tabs', {}], ['pc_active_window', {}]] as const) {
      const error = await run(name, input).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(ToolRefusal);
      expect((error as Error).message).toBe(pcOffline);
    }
  });

  it('never swap the app a turn came from for another PC', async () => {
    const { module, socket, run } = setup({ desktop: all, bridge: true });
    const other = windowsTurn.run({ clientId: randomUUID(), ownerId: owner, surface: 'desktop' }, () => run('pc_media', { action: 'mute' }));
    await vi.waitFor(() => expect(socket.sent.map((sent) => sent.command)).toEqual(['media']));
    await module.connection.close();
    await other.catch(() => undefined);
  });

  it('keep the safety rules of the bridge: unsafe input never reaches the app', async () => {
    const { frames, run } = setup({ desktop: all });
    for (const input of [
      { target: 'url', value: 'file:///C:/Windows/system32' },
      { target: 'url', value: 'https://mail.google.com/mail/u/0/' },
      { target: 'app', value: 'Microsoft Edge' },
      { target: 'file', value: '..\\..\\Windows\\win.ini' },
    ]) await expect(run('pc_open', input)).rejects.toBeInstanceOf(ToolRefusal);
    expect(frames).toEqual([]);
  });

  it('map the refusal codes the app answers with, naming the app', async () => {
    const { run, answer } = setup({ desktop: all });
    const done = run('pc_media', { action: 'mute' });
    await answer({ error: 'paused' });
    await expect(done).rejects.toThrow(/paused in the Jarvis app on the PC/u);
  });

  it('read a capability header and ignore what it does not know', () => {
    expect(parseWindowsPcCapabilities('apps, media,future,wake')).toEqual(['apps', 'media', 'wake']);
    expect(parseWindowsPcCapabilities(undefined)).toEqual([]);
    expect(parseWindowsPcCapabilities('apps,'.repeat(100))).toEqual([]);
  });
});
