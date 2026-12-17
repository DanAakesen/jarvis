import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMaiTranscriptionClient } from './mai-transcription.js';
import { MAI_TRANSCRIBE_DEPLOYMENT, MAI_TRANSCRIPTION_SCOPE } from './realtime-protocol.js';

class MockMaiSocket extends EventEmitter {
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  closed = false;

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', 1000, Buffer.alloc(0));
  }

  terminate() {
    this.close();
  }

  receive(frame: Record<string, unknown>) {
    this.emit('message', Buffer.from(JSON.stringify(frame), 'utf8'), false);
  }
}

function pcmBase64(bytes: number): string {
  return Buffer.alloc(bytes, 1).toString('base64');
}

describe('createMaiTranscriptionClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes session.created -> session.update -> session.updated handshake via cognitive services scope and flushes pre-ready audio and commits', async () => {
    const socket = new MockMaiSocket();
    const tokenScopes: string[] = [];
    const events: string[] = [];
    const controller = new AbortController();
    let activeTurn: string | undefined = 'turn-1';

    const client = createMaiTranscriptionClient<string>({
      getToken: async (scope) => {
        tokenScopes.push(scope);
        return 'managed-identity-token';
      },
      connect: () => socket as never,
      deploymentName: MAI_TRANSCRIBE_DEPLOYMENT,
      signal: controller.signal,
      getActiveTurn: () => activeTurn,
      onDelta: (event) => events.push(`delta:${event.turn ?? 'none'}:${event.delta}|${event.finalizedText}`),
      onIntermediate: (event) =>
        events.push(`intermediate:${event.turn ?? 'none'}:${event.finalizedText}|${event.intermediate}|${event.hypothesis}`),
      onCompleted: (event) => events.push(`completed:${event.turn}:${event.transcript}`),
      onFailed: (failure) => events.push(`failed:${failure.reason}`),
    });

    // Queue audio and commit before handshake completes
    expect(client.appendAudio(pcmBase64(4800))).toBe(true);
    expect(client.commitTurn('turn-1')).toBe(true);
    // Committing without new buffered audio is suppressed cleanly
    expect(client.commitTurn('empty-turn')).toBe(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(tokenScopes).toEqual([MAI_TRANSCRIPTION_SCOPE]);
    expect(socket.sent).toEqual([]);

    socket.receive({ type: 'session.created', session: { id: 'sess_mai_1' } });
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]).toEqual({
      type: 'session.update',
      event_id: 'configure-1',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: MAI_TRANSCRIBE_DEPLOYMENT, language: null },
            turn_detection: null,
            noise_reduction: null,
          },
        },
      },
    });

    socket.receive({ type: 'session.updated', session: { id: 'sess_mai_1' } });
    expect(socket.sent.map((frame) => frame.type)).toEqual([
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    // 4800 bytes at 24 kHz mono PCM16 (48,000 bytes/sec) = 0.1s
    expect(client.streamedAudioSeconds()).toBeCloseTo(0.1, 6);
    expect(client.takeUnmeteredAudioSeconds()).toBeCloseTo(0.1, 6);
    expect(client.takeUnmeteredAudioSeconds()).toBe(0);
    activeTurn = undefined;
    client.close();
    expect(events).toEqual([]);
  });

  it('appends finalized deltas verbatim, replaces provisional intermediate suffixes without duplication, and handles id-less/independent-ID FIFO commits', async () => {
    const socket = new MockMaiSocket();
    const updates: Array<Record<string, unknown>> = [];
    const controller = new AbortController();
    const turn1 = { id: 'owner-turn-1' };
    const turn2 = { id: 'owner-turn-2' };
    let activeTurn: { id: string } | undefined = turn1;

    const client = createMaiTranscriptionClient<{ id: string }>({
      getToken: async () => 'token',
      connect: () => socket as never,
      deploymentName: MAI_TRANSCRIBE_DEPLOYMENT,
      signal: controller.signal,
      getActiveTurn: () => activeTurn,
      onDelta: (event) => updates.push({ kind: 'delta', turn: event.turn?.id, delta: event.delta, finalized: event.finalizedText }),
      onIntermediate: (event) =>
        updates.push({
          kind: 'intermediate',
          turn: event.turn?.id,
          finalized: event.finalizedText,
          intermediate: event.intermediate,
          hypothesis: event.hypothesis,
        }),
      onCompleted: (event) => updates.push({ kind: 'completed', turn: event.turn.id, transcript: event.transcript }),
    });

    await Promise.resolve();
    await Promise.resolve();
    socket.receive({ type: 'session.created' });
    socket.receive({ type: 'session.updated' });

    client.appendAudio(pcmBase64(24000));
    client.commitTurn(turn1);
    activeTurn = turn2;
    client.appendAudio(pcmBase64(24000));
    client.commitTurn(turn2);

    // MAI sends documented item_id/content_index deltas + intermediate replacements (including leading spaces and empty clear)
    // followed by id-less input_audio_buffer.committed + id-less completed (Quickstart steps 4-5).
    socket.receive({ type: 'input_audio_buffer.committed' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', content_index: 0, delta: 'Check' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'item_1', content_index: 0, intermediate: ' my cal' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'item_1', content_index: 0, intermediate: ' my calendar' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'item_1', content_index: 0, intermediate: '' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', content_index: 0, delta: ' my calendar' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'item_1', content_index: 0, intermediate: ' tomo' });
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Check my calendar tomorrow',
    });

    // Turn 2 completes with id-less committed + id-less completed (delayed across barge-in)
    socket.receive({ type: 'input_audio_buffer.committed' });
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Actually cancel that',
    });

    expect(updates).toEqual([
      { kind: 'delta', turn: 'owner-turn-1', delta: 'Check', finalized: 'Check' },
      { kind: 'intermediate', turn: 'owner-turn-1', finalized: 'Check', intermediate: ' my cal', hypothesis: 'Check my cal' },
      { kind: 'intermediate', turn: 'owner-turn-1', finalized: 'Check', intermediate: ' my calendar', hypothesis: 'Check my calendar' },
      { kind: 'intermediate', turn: 'owner-turn-1', finalized: 'Check', intermediate: '', hypothesis: 'Check' },
      { kind: 'delta', turn: 'owner-turn-1', delta: ' my calendar', finalized: 'Check my calendar' },
      { kind: 'intermediate', turn: 'owner-turn-1', finalized: 'Check my calendar', intermediate: ' tomo', hypothesis: 'Check my calendar tomo' },
      { kind: 'completed', turn: 'owner-turn-1', transcript: 'Check my calendar tomorrow' },
      { kind: 'completed', turn: 'owner-turn-2', transcript: 'Actually cancel that' },
    ]);
    expect(client.takeUnmeteredAudioSeconds()).toBeCloseTo(1.0, 6);
    client.close();
  });

  it('bounds pre-ready audio queue, fails cleanly on queue overflow and handshake timeout, and does not meter unsent audio', async () => {
    vi.useFakeTimers();

    // 1. Pre-ready queue overflow fails boundedly without metering unsent audio
    const overflowSocket = new MockMaiSocket();
    const overflowFailures: Array<{ reason: string; pendingTurns: readonly string[] }> = [];
    const overflowClient = createMaiTranscriptionClient<string>({
      getToken: async () => 'token',
      connect: () => overflowSocket as never,
      deploymentName: MAI_TRANSCRIBE_DEPLOYMENT,
      signal: new AbortController().signal,
      getActiveTurn: () => undefined,
      handshakeTimeoutMs: 500,
      onDelta: () => {},
      onCompleted: () => {},
      onFailed: (failure) => overflowFailures.push(failure),
    });
    await Promise.resolve();
    await Promise.resolve();
    for (let i = 0; i < 20; i += 1) {
      overflowClient.appendAudio(pcmBase64(48_000));
    }
    expect(overflowFailures).toEqual([{ reason: 'mai_audio_queue_overflow', pendingTurns: [] }]);
    expect(overflowSocket.closed).toBe(true);
    expect(overflowClient.isAvailable()).toBe(false);
    expect(overflowClient.takeUnmeteredAudioSeconds()).toBe(0);

    // 2. Handshake timeout fails cleanly and releases pending turns without metering unsent audio
    const timeoutSocket = new MockMaiSocket();
    const timeoutFailures: Array<{ reason: string; pendingTurns: readonly string[] }> = [];
    const timeoutClient = createMaiTranscriptionClient<string>({
      getToken: async () => 'token',
      connect: () => timeoutSocket as never,
      deploymentName: MAI_TRANSCRIBE_DEPLOYMENT,
      signal: new AbortController().signal,
      getActiveTurn: () => undefined,
      handshakeTimeoutMs: 500,
      onDelta: () => {},
      onCompleted: () => {},
      onFailed: (failure) => timeoutFailures.push(failure),
    });
    await Promise.resolve();
    await Promise.resolve();
    timeoutClient.appendAudio(pcmBase64(4800));
    timeoutClient.commitTurn('pending-turn-1');
    expect(timeoutClient.takeUnmeteredAudioSeconds()).toBe(0);

    vi.advanceTimersByTime(500);
    expect(timeoutFailures).toEqual([{ reason: 'mai_handshake_timeout', pendingTurns: ['pending-turn-1'] }]);
    expect(timeoutSocket.closed).toBe(true);
    expect(timeoutClient.isAvailable()).toBe(false);
    expect(timeoutClient.takeUnmeteredAudioSeconds()).toBe(0);
  });

  it('fails boundedly on provider error frame, releases pending turns, and ignores subsequent appends/commits', async () => {
    const socket = new MockMaiSocket();
    const failures: Array<{ reason: string; pendingTurns: readonly string[] }> = [];
    const controller = new AbortController();

    const client = createMaiTranscriptionClient<string>({
      getToken: async () => 'token',
      connect: () => socket as never,
      deploymentName: MAI_TRANSCRIBE_DEPLOYMENT,
      signal: controller.signal,
      getActiveTurn: () => undefined,
      onDelta: () => {},
      onCompleted: () => {},
      onFailed: (failure) => failures.push(failure),
    });

    await Promise.resolve();
    await Promise.resolve();
    socket.receive({ type: 'session.created' });
    socket.receive({ type: 'session.updated' });

    client.appendAudio(pcmBase64(4800));
    client.commitTurn('inflight-turn');

    socket.receive({
      type: 'error',
      error: { code: 'deployment_not_found', message: 'MAI-Transcribe-2-Streaming not deployed' },
    });
    expect(failures).toEqual([{ reason: 'mai_server_error', pendingTurns: ['inflight-turn'] }]);
    expect(client.isAvailable()).toBe(false);
    expect(socket.closed).toBe(true);

    const sentBefore = socket.sent.length;
    expect(client.appendAudio(pcmBase64(4800))).toBe(false);
    expect(client.commitTurn('turn-after-fail')).toBe(false);
    expect(socket.sent.length).toBe(sentBefore);
  });

  it('isolates per-turn buffers across rapid overlapping turns, late echoes, unknown item_ids, barge-in, and id-less overlap', async () => {
    const socket = new MockMaiSocket();
    const deltas: Array<{ turn: string | undefined; delta: string; finalizedText: string }> = [];
    const intermediates: Array<{ turn: string | undefined; hypothesis: string }> = [];
    const completions: Array<{ turn: string; transcript: string }> = [];
    let activeTurn: string | undefined = 'turn-1';

    const client = createMaiTranscriptionClient<string>({
      getToken: async () => 'token',
      connect: () => socket as never,
      deploymentName: MAI_TRANSCRIBE_DEPLOYMENT,
      signal: new AbortController().signal,
      getActiveTurn: () => activeTurn,
      onDelta: ({ turn, delta, finalizedText }) => deltas.push({ turn, delta, finalizedText }),
      onIntermediate: ({ turn, hypothesis }) => intermediates.push({ turn, hypothesis }),
      onCompleted: ({ turn, transcript }) => completions.push({ turn, transcript }),
      onFailed: () => {},
    });

    await Promise.resolve();
    await Promise.resolve();
    socket.receive({ type: 'session.created' });
    socket.receive({ type: 'session.updated' });

    // Turn 1 streams pre-commit delta and commits, then lags while Turn 2 starts streaming pre-commit.
    client.appendAudio(pcmBase64(4800));
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'mai_1', content_index: 0, delta: 'First' });
    expect(client.commitTurn('turn-1')).toBe(true);
    socket.receive({ type: 'input_audio_buffer.committed' });

    activeTurn = 'turn-2';
    client.appendAudio(pcmBase64(4800));
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'mai_2', content_index: 0, delta: 'Second' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'mai_2', content_index: 0, intermediate: ' turn' });

    // Late delta + id-less completion for Turn 1 must stay isolated to Turn 1 without polluting Turn 2.
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'mai_1', content_index: 0, delta: ' utterance.' });
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'First utterance.',
    });
    // Duplicate/late echo for already-completed mai_1 and unknown item_id must be ignored.
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'mai_1', content_index: 0, delta: ' echo' });
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'mai_1',
      transcript: 'First utterance.',
    });
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'mai_unknown_stale',
      transcript: 'Stale frame',
    });

    // Turn 2 commits and completes with only Turn 2's words (id-less committed + completed).
    expect(client.commitTurn('turn-2')).toBe(true);
    socket.receive({ type: 'input_audio_buffer.committed' });
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Second turn.',
    });

    expect(completions).toEqual([
      { turn: 'turn-1', transcript: 'First utterance.' },
      { turn: 'turn-2', transcript: 'Second turn.' },
    ]);
    expect(deltas.find(d => d.turn === 'turn-1' && d.delta === ' utterance.')?.finalizedText).toBe('First utterance.');
    expect(deltas.find(d => d.turn === 'turn-2' && d.delta === 'Second')?.finalizedText).toBe('Second');
    expect(intermediates).toEqual([{ turn: 'turn-2', hypothesis: 'Second turn' }]);

    // Pre-commit barge-in: switching activeTurn from turn-3a to turn-3b before commit resets pre-commit buffer.
    activeTurn = 'turn-3a';
    client.appendAudio(pcmBase64(4800));
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', delta: 'Aborted prefix ' });
    activeTurn = 'turn-3b';
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', delta: 'Fresh words' });
    expect(client.commitTurn('turn-3b')).toBe(true);
    socket.receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: '' });
    expect(completions.at(-1)).toEqual({ turn: 'turn-3b', transcript: 'Fresh words' });

    // Ambiguous id-less overlap: turn-4 is committed without item_id while turn-5 is active pre-commit.
    // An id-less delta cannot be safely attributed and must NOT pollute turn-5's buffer.
    activeTurn = 'turn-4';
    client.appendAudio(pcmBase64(4800));
    expect(client.commitTurn('turn-4')).toBe(true);
    activeTurn = 'turn-5';
    client.appendAudio(pcmBase64(4800));
    const deltaCountBeforeAmbiguous = deltas.length;
    socket.receive({ type: 'conversation.item.input_audio_transcription.delta', delta: 'Ambiguous id-less fragment' });
    expect(deltas).toHaveLength(deltaCountBeforeAmbiguous);
    socket.receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Turn four done.' });
    expect(client.commitTurn('turn-5')).toBe(true);
    socket.receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Turn five done.' });
    expect(completions.slice(-2)).toEqual([
      { turn: 'turn-4', transcript: 'Turn four done.' },
      { turn: 'turn-5', transcript: 'Turn five done.' },
    ]);
  });
});
