import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMaiTranscriptionClient, type MaiTranscriptionFailure } from './mai-transcription.js';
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
    // Minimal payload per Microsoft's Python sample: no event_id, language or noise_reduction.
    expect(socket.sent[0]).toEqual({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: MAI_TRANSCRIBE_DEPLOYMENT },
            turn_detection: null,
          },
        },
      },
    });
    expect(JSON.stringify(socket.sent[0])).toBe(
      '{"type":"session.update","session":{"type":"transcription","audio":{"input":'
      + '{"format":{"type":"audio/pcm","rate":24000},"transcription":{"model":"MAI-Transcribe-2-Streaming"},'
      + '"turn_detection":null}}}}',
    );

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
    expect(overflowFailures).toEqual([expect.objectContaining({ reason: 'mai_audio_queue_overflow', pendingTurns: [] })]);
    expect(overflowFailures[0]?.diagnostics).toMatchObject({ audioSent: false, appendsSent: 0, retryable: false });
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
    // Nothing was sent upstream, so one bounded reconnect is allowed before the failure is final.
    expect(timeoutFailures).toEqual([]);
    expect(timeoutClient.isAvailable()).toBe(true);
    await vi.advanceTimersByTimeAsync(250 + 500);
    expect(timeoutFailures).toEqual([expect.objectContaining({ reason: 'mai_handshake_timeout', pendingTurns: ['pending-turn-1'] })]);
    expect(timeoutFailures[0]?.diagnostics).toMatchObject({ attempts: 2, audioSent: false, retryable: true });
    expect(timeoutSocket.closed).toBe(true);
    expect(timeoutClient.isAvailable()).toBe(false);
    expect(timeoutClient.takeUnmeteredAudioSeconds()).toBe(0);
  });

  it('reports an HTTP handshake rejection with its numeric status and never retries authorization or deployment faults', async () => {
    const failures: MaiTranscriptionFailure<string>[] = [];
    let connects = 0;
    const client = createMaiTranscriptionClient<string>({
      getToken: async () => 'secret-token-value',
      connect: () => {
        connects += 1;
        const socket = new MockMaiSocket();
        queueMicrotask(() => socket.emit('error', new Error('Unexpected server response: 404')));
        return socket as never;
      },
      signal: new AbortController().signal,
      getActiveTurn: () => undefined,
      onDelta: () => {},
      onCompleted: () => {},
      onFailed: (failure) => failures.push(failure),
    });
    client.appendAudio(pcmBase64(480));
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    expect(connects).toBe(1);
    expect(failures[0]).toMatchObject({
      reason: 'mai_handshake_rejected',
      pendingTurns: [],
      diagnostics: { stage: 'connect', httpStatus: 404, retryable: false, attempts: 1, audioSent: false, sessionCreated: false },
    });
    expect(JSON.stringify(failures)).not.toContain('secret-token-value');
  });

  it('retries a transient pre-audio failure once, then streams the queued audio for the first time on the new session', async () => {
    const sockets: MockMaiSocket[] = [];
    const failures: MaiTranscriptionFailure<string>[] = [];
    const completions: string[] = [];
    const client = createMaiTranscriptionClient<string>({
      getToken: async () => 'token',
      connect: () => {
        const socket = new MockMaiSocket();
        sockets.push(socket);
        if (sockets.length === 1) queueMicrotask(() => socket.emit('error', new Error('Unexpected server response: 503')));
        return socket as never;
      },
      signal: new AbortController().signal,
      getActiveTurn: () => 'turn-1',
      recoveryDelayMs: 1,
      onDelta: () => {},
      onCompleted: (event) => completions.push(event.transcript),
      onFailed: (failure) => failures.push(failure),
    });
    expect(client.appendAudio(pcmBase64(4800))).toBe(true);
    expect(client.commitTurn('turn-1')).toBe(true);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(sockets[0]?.sent.some(frame => String(frame.type).startsWith('input_audio_buffer'))).toBe(false);
    sockets[1]!.receive({ type: 'session.created' });
    sockets[1]!.receive({ type: 'session.updated' });
    expect(sockets[1]!.sent.filter(frame => frame.type === 'input_audio_buffer.append')).toHaveLength(1);
    expect(sockets[1]!.sent.filter(frame => frame.type === 'input_audio_buffer.commit')).toHaveLength(1);
    sockets[1]!.receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hello Jarvis' });
    expect(completions).toEqual(['Hello Jarvis']);
    expect(failures).toEqual([]);
    expect(client.diagnostics()).toMatchObject({ attempts: 2, appendsSent: 1, commitsSent: 1, finalsReceived: 1 });
    client.close();
  });

  it('never retries or replays after audio was sent upstream and reports the close code and counts', async () => {
    const sockets: MockMaiSocket[] = [];
    const failures: MaiTranscriptionFailure<string>[] = [];
    const client = createMaiTranscriptionClient<string>({
      getToken: async () => 'token',
      connect: () => {
        const socket = new MockMaiSocket();
        sockets.push(socket);
        return socket as never;
      },
      signal: new AbortController().signal,
      getActiveTurn: () => 'turn-1',
      recoveryDelayMs: 1,
      onDelta: () => {},
      onCompleted: () => {},
      onFailed: (failure) => failures.push(failure),
    });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.receive({ type: 'session.created' });
    sockets[0]!.receive({ type: 'session.updated' });
    client.appendAudio(pcmBase64(480));
    client.commitTurn('turn-1');
    sockets[0]!.emit('close', 1011, Buffer.from('provider text must not be exported'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      reason: 'mai_socket_closed',
      pendingTurns: ['turn-1'],
      diagnostics: {
        stage: 'ready', closeCode: 1011, appendsSent: 1, commitsSent: 1, finalsReceived: 0, audioSent: true,
        sessionCreated: true, sessionUpdated: true, retryable: true,
      },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sockets).toHaveLength(1);
    expect(JSON.stringify(failures)).not.toContain('provider text');
  });

  it('separates a token failure from a connect failure and retries the token once', async () => {
    const failures: MaiTranscriptionFailure<string>[] = [];
    let tokenCalls = 0;
    createMaiTranscriptionClient<string>({
      getToken: async () => {
        tokenCalls += 1;
        throw new Error('AADSTS70011 secret detail');
      },
      connect: () => { throw new Error('should not connect'); },
      signal: new AbortController().signal,
      getActiveTurn: () => undefined,
      recoveryDelayMs: 1,
      onDelta: () => {},
      onCompleted: () => {},
      onFailed: (failure) => failures.push(failure),
    });
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    expect(tokenCalls).toBe(2);
    expect(failures[0]).toMatchObject({ reason: 'mai_token_unavailable', diagnostics: { stage: 'token', attempts: 2 } });
    expect(JSON.stringify(failures)).not.toContain('AADSTS');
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
    expect(failures).toEqual([expect.objectContaining({ reason: 'mai_server_error', pendingTurns: ['inflight-turn'] })]);
    expect(failures[0]?.diagnostics).toMatchObject({
      stage: 'ready', appendsSent: 1, commitsSent: 1, retryable: false, audioSent: true,
    });
    expect(failures[0]?.diagnostics.providerError).toEqual({ errorCode: 'deployment_not_found' });
    expect(JSON.stringify(failures)).not.toContain('not deployed');
    expect(client.isAvailable()).toBe(false);
    expect(socket.closed).toBe(true);

    const sentBefore = socket.sent.length;
    expect(client.appendAudio(pcmBase64(4800))).toBe(false);
    expect(client.commitTurn('turn-after-fail')).toBe(false);
    expect(socket.sent.length).toBe(sentBefore);
  });

  it.each([
    {
      name: 'nested error with a rejected optional field',
      frame: {
        type: 'error', event_id: 'evt_private_1',
        error: {
          type: 'invalid_request_error', code: 'unknown_parameter', param: 'session.audio.input.noise_reduction',
          status: 400, message: 'raw provider text with Dan words', event_id: 'configure-1',
        },
      },
      expected: {
        errorType: 'invalid_request_error', errorCode: 'unknown_parameter',
        param: 'session.audio.input.noise_reduction', status: '400',
      },
    },
    {
      name: 'deployment not found',
      frame: { type: 'error', error: { type: 'invalid_request_error', code: 'deployment_not_found', status_code: '404' } },
      expected: { errorType: 'invalid_request_error', errorCode: 'deployment_not_found', status: '404' },
    },
    {
      name: 'flat server error frame',
      frame: { type: 'error', code: 'internal_error', param: 'session.audio.input.format.rate', status: 500 },
      expected: { errorCode: 'internal_error', param: 'session.audio.input.format.rate', status: '500' },
    },
    {
      name: 'values outside the fixed lists collapse to other',
      frame: {
        type: 'error',
        error: { type: 'Free text from provider', code: 'item_abc123', param: 'session.secret[3]', status: 418 },
      },
      expected: { errorType: 'other', errorCode: 'other', param: 'other', status: 'other' },
    },
    { name: 'error without any class fields', frame: { type: 'error', error: { message: 'only text' } }, expected: undefined },
  ])('classifies a configure-stage MAI error without logging provider text: $name', async ({ frame, expected }) => {
    const socket = new MockMaiSocket();
    const failures: MaiTranscriptionFailure<string>[] = [];
    const controller = new AbortController();
    createMaiTranscriptionClient<string>({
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
    socket.receive(frame);

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      reason: 'mai_server_error',
      diagnostics: {
        stage: 'configure', attempts: 1, sessionCreated: true, sessionUpdated: false, audioSent: false, retryable: false,
      },
    });
    expect(failures[0]!.diagnostics.providerError).toEqual(expected);
    expect(JSON.stringify(failures)).not.toMatch(/raw provider|Dan words|evt_private|configure-1|abc123|secret|Free text/);
    // No blind retry: exactly one session.update was sent and the socket was closed.
    expect(socket.sent.filter((sent) => sent.type === 'session.update')).toHaveLength(1);
    expect(socket.closed).toBe(true);
  });

  it('classifies a transcription.failed frame the same way and fails with its own cause', async () => {
    const socket = new MockMaiSocket();
    const failures: MaiTranscriptionFailure<string>[] = [];
    createMaiTranscriptionClient<string>({
      getToken: async () => 'token',
      connect: () => socket as never,
      deploymentName: MAI_TRANSCRIBE_DEPLOYMENT,
      signal: new AbortController().signal,
      getActiveTurn: () => undefined,
      onDelta: () => {},
      onCompleted: () => {},
      onFailed: (failure) => failures.push(failure),
    });
    await Promise.resolve();
    await Promise.resolve();
    socket.receive({ type: 'session.created' });
    socket.receive({ type: 'session.updated' });
    socket.receive({
      type: 'conversation.item.input_audio_transcription.failed',
      error: { type: 'server_error', code: 'service_unavailable', message: 'secret words' },
    });
    expect(failures[0]).toMatchObject({
      reason: 'mai_transcription_failed',
      diagnostics: { stage: 'ready', providerError: { errorType: 'server_error', errorCode: 'service_unavailable' } },
    });
    expect(JSON.stringify(failures)).not.toContain('secret words');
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
