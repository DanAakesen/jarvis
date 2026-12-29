// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clientFailureCopy, failureCopy, isChatBlock, isNativeResults } from '@jarvis/contracts';

vi.mock('./backend-request', () => ({ backendFetch: vi.fn(), awaitWithSignal: vi.fn() }));

import { backendFetch } from './backend-request';
import { ChatTurnError, sendChatTurn, steerChatTurn } from './conversation-history';

const config = { tenantId: 't', webClientId: 'c', apiScope: 's', backendUrl: 'https://backend.example' };
const session = { id: '7' };
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const user = frame('user', { id: '42', sessionId: '7', role: 'dan', text: 'hi', model: null, at: '2026-11-21T10:00:00.000Z' });
const reply = frame('done', { id: '43', sessionId: '7', role: 'jarvis', text: 'Hello', model: 'pi', at: '2026-11-21T10:00:01.000Z' });

function stream(...frames: string[]): Response {
  return new Response(new ReadableStream({
    start(controller) { for (const text of frames) controller.enqueue(new TextEncoder().encode(text)); controller.close(); },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

async function send(...frames: string[]) {
  vi.mocked(backendFetch).mockResolvedValueOnce(stream(...frames));
  return sendChatTurn(async () => 'token', config, session, 'hi', () => {}, () => {});
}

const saved = (id: string, role: 'dan' | 'jarvis', extra: object = {}) => ({
  id, sessionId: '7', channel: 'chat', language: 'en', role, text: 'saved', model: null,
  at: '2026-11-21T10:00:00.000Z', toolCalls: [], ...extra,
});
const history = (messages: object[], nextCursor: string | null) => Response.json({ messages, nextCursor });

beforeEach(() => { vi.mocked(backendFetch).mockReset(); });

/** Bytes arrive in odd-sized pieces, so multibyte characters are split between chunks. */
function chunked(bytes: Uint8Array): Response {
  let at = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) controller.close();
      else controller.enqueue(bytes.slice(at, at += 4093));
    },
  }));
}

/** Eight window tables and eight full schedules, each at what the shared contracts accept, in multibyte text. */
function largestReply() {
  const id = (index: number) => `00000000-0000-4000-8000-00000000000${index}`;
  const blocks = Array.from({ length: 8 }, (_, index) => ({
    version: 1, id: id(index), type: 'view' as const, windowId: `week${index}`, title: 'Træningsuge', summary: 'Ugens træning',
    source: { label: 'Jarvis', issuedAt: '2026-12-28T10:00:00Z' },
    data: { view: { version: 1, title: 'Træningsuge', renderer: 'table', source: { id: 'now', status: 'complete' },
      data: { columns: ['Note'], rows: Array.from({ length: 128 }, () => ['Løbetur ved søen – roligt tempo. '.repeat(52)]) } } },
  }));
  const nativeResults = blocks.map((block) => ({
    version: 1, blockId: block.id, kind: 'calendar-schedule', timeZone: 'Europe/Copenhagen', complete: true,
    range: { start: '2026-12-28T00:00:00.000Z', end: '2027-01-04T00:00:00.000Z' },
    events: Array.from({ length: 50 }, (_, event) => ({
      eventId: String(event).padStart(1024, '€'), calendarId: '€'.repeat(512), readOnly: false, title: '€'.repeat(200),
      location: '€'.repeat(200), allDay: false, start: '2026-12-28T08:00:00.000Z', end: '2026-12-28T09:00:00.000Z',
    })),
  }));
  const validBlocks = blocks.filter((block) => isChatBlock(block));
  expect(validBlocks).toHaveLength(8);
  expect(isNativeResults(nativeResults, validBlocks)).toBe(true);
  // Migration 0175: NVARCHAR stores two bytes per UTF-16 unit, up to 8 MiB.
  expect(JSON.stringify({ blocks, nativeResults }).length * 2).toBeLessThanOrEqual(8 * 1024 * 1024);

  const part = 'Her er ugen – roligt tempo og god søvn. '.repeat(200);
  const text = part.repeat(40);
  const wire = new TextEncoder().encode(user + frame('delta', { text: part }).repeat(40) + frame('done', {
    id: '43', sessionId: '7', role: 'jarvis', text, model: 'pi', at: '2026-11-21T10:00:01.000Z', blocks, nativeResults,
  }));
  // Past the former 4 MiB stream cap.
  expect(wire.length).toBeGreaterThan(4 * 1024 * 1024);
  return { wire, text };
}

describe('a chat turn on the web', () => {
  it('targets the original turn when posting a follow-up', async () => {
    const message = { id: '44', sessionId: '7', role: 'dan', text: 'follow-up', model: null, at: '2026-11-21T10:00:01.000Z' };
    vi.mocked(backendFetch).mockResolvedValueOnce(Response.json(message, { status: 202 }));
    await expect(steerChatTurn(async () => 'token', config, session, 'follow-up', '42')).resolves.toEqual(message);
    expect(backendFetch).toHaveBeenCalledWith(expect.stringContaining('/sessions/7/steer'), expect.objectContaining({
      headers: expect.objectContaining({ 'X-Jarvis-Turn-Id': '42' }),
    }));
  });

  it('lets the composer queue the follow-up if the original turn has ended', async () => {
    vi.mocked(backendFetch).mockResolvedValueOnce(Response.json({ error: 'No active chat turn to steer' }, { status: 409 }));
    await expect(steerChatTurn(async () => 'token', config, session, 'follow-up', '42')).rejects.toMatchObject({
      message: 'No active chat turn to steer', delivery: 'not_accepted',
    });
  });

  it('displays the completed intermediate answer and waits for the follow-up answer', async () => {
    const onIntermediate = vi.fn();
    vi.mocked(backendFetch).mockResolvedValueOnce(stream(user, frame('continued', {
      id: '44', sessionId: '7', role: 'jarvis', text: 'I checked the map.', model: 'pi', at: '2026-11-21T10:00:01.000Z',
    }), reply));
    const result = await sendChatTurn(async () => 'token', config, session, 'hi', vi.fn(), vi.fn(),
      undefined, undefined, undefined, undefined, onIntermediate);
    expect(onIntermediate).toHaveBeenCalledWith(expect.objectContaining({ text: 'I checked the map.' }), false);
    expect(result.id).toBe('43');
  });

  it('stays a success when an error frame follows the saved reply', async () => {
    const message = await send(user, reply, frame('error', { error: failureCopy.stopped.chat }));
    expect(message).toMatchObject({ id: '43', text: 'Hello' });
  });

  it('shows the plain sentence of a PI failure and never its code', async () => {
    const failure = await send(user, frame('error', { error: failureCopy.service_busy.chat, code: 'pi_unavailable' })).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ChatTurnError);
    expect((failure as ChatTurnError).message).toBe(failureCopy.service_busy.chat);
    expect((failure as ChatTurnError).code).toBeUndefined();
  });

  it('never shows words the server did not choose', async () => {
    const failure = await send(user, frame('error', { error: 'PI asked for an approval the gateway does not answer.', code: 'pi_failed' })).catch((error: unknown) => error);
    expect((failure as ChatTurnError).message).toBe(failureCopy.cut_off.chat);
  });

  it('says plainly that it could not read a broken stream', async () => {
    await expect(send(user, 'event: done\ndata: {broken\n\n')).rejects.toThrow(clientFailureCopy.unreadable_reply.chat);
  });

  it('says plainly that the connection was lost when the stream ends before anything arrives', async () => {
    await expect(send()).rejects.toThrow(clientFailureCopy.lost_connection.chat);
  });

  it('says plainly that the message could not be sent, without a status code', async () => {
    vi.mocked(backendFetch).mockResolvedValueOnce(new Response('{}', { status: 500 }));
    await expect(sendChatTurn(async () => 'token', config, session, 'hi', () => {}, () => {})).rejects.toThrow(clientFailureCopy.not_sent.chat);
  });

  it('treats the busy answer as a message that was not accepted', async () => {
    vi.mocked(backendFetch).mockResolvedValueOnce(Response.json({ error: failureCopy.still_answering.chat }, { status: 409 }));
    const failure = await sendChatTurn(async () => 'token', config, session, 'hi', () => {}, () => {}).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: failureCopy.still_answering.chat, delivery: 'not_accepted' });
  });

  it('delivers a saved reply whose done frame takes the stream past 1 MiB', async () => {
    // The server stops progress frames at 1 MiB but always sends `done`, so this is a stream it accepted and saved.
    const long = 'a'.repeat(600_000);
    const message = await send(user, frame('delta', { text: long }), frame('done', { id: '43', sessionId: '7', role: 'jarvis', text: long, model: 'pi', at: '2026-11-21T10:00:01.000Z' }));
    expect(message.text).toHaveLength(long.length);
  });

  it('still stops a stream that runs far past what the server ever sends', async () => {
    const chunk = frame('delta', { text: 'a'.repeat(900_000) });
    await expect(send(user, ...Array<string>(20).fill(chunk))).rejects.toThrow(failureCopy.reply_too_long.chat);
    expect(backendFetch).toHaveBeenCalledTimes(1);
  });

  it.each(['streamed', 'reattached'])('delivers the largest validated reply once when %s in split chunks, without rescanning it', async (path) => {
    const { wire, text } = largestReply();
    if (path === 'reattached') {
      vi.mocked(backendFetch).mockResolvedValueOnce(chunked(wire.subarray(0, wire.length - 1_000_000)));
    }
    vi.mocked(backendFetch).mockResolvedValueOnce(chunked(wire));
    const split = vi.spyOn(String.prototype, 'split');
    let streamed = '';
    let message;
    let scanned: number;
    try {
      message = await sendChatTurn(async () => 'token', config, session, 'hi', () => {}, (delta) => { streamed += delta; },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        () => { streamed = ''; });
      scanned = split.mock.contexts.reduce<number>((total, value) => total + String(value).length, 0);
    } finally {
      split.mockRestore();
    }

    expect(message).toMatchObject({ id: '43', text });
    expect(streamed).toBe(text);
    expect(scanned).toBeLessThan(wire.length * (path === 'streamed' ? 3 : 6));
    const calls = vi.mocked(backendFetch).mock.calls;
    expect(calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(calls).toHaveLength(path === 'streamed' ? 1 : 2);
    if (path === 'reattached') expect(String(calls[1]![0])).toContain('/sessions/7/turns/42/events');
  });

  it('reports an unfinished reply that can no longer be reattached, without sending it again', async () => {
    vi.mocked(backendFetch).mockResolvedValueOnce(stream(user, reply.slice(0, -10)))
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(history([saved('42', 'dan')], '42'));
    await expect(sendChatTurn(async () => 'token', config, session, 'hi', () => {}, () => {}))
      .rejects.toThrow(clientFailureCopy.lost_track.chat);
    // The lookup stops at the turn itself: its reply could only be newer.
    expect(backendFetch).toHaveBeenCalledTimes(3);
    expect(vi.mocked(backendFetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('takes a resumed turn that was already evicted from history, past newer rows', async () => {
    vi.mocked(backendFetch).mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(history([saved('45', 'dan')], '45'))
      .mockResolvedValueOnce(history([saved('43', 'jarvis', { replyToTurnId: '42' })], '43'));
    const message = await sendChatTurn(async () => 'token', config, session, '', () => {}, () => {}, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, '42');

    expect(message).toMatchObject({ id: '43', sessionId: '7', role: 'jarvis' });
    const urls = vi.mocked(backendFetch).mock.calls.map(([url]) => String(url));
    expect(urls.slice(1)).toEqual([
      'https://backend.example/conversation/history?limit=50&sessionId=7',
      'https://backend.example/conversation/history?limit=50&before=45&sessionId=7',
    ]);
    expect(vi.mocked(backendFetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('stops looking for an evicted reply when the cursor does not move or the turn is dropped', async () => {
    const stuck = () => history([saved('45', 'dan')], '45');
    vi.mocked(backendFetch).mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(stuck()).mockResolvedValueOnce(stuck());
    const resume = (signal?: AbortSignal) => sendChatTurn(async () => 'token', config, session, '', () => {}, () => {}, undefined,
      undefined, undefined, signal, undefined, undefined, undefined, undefined, undefined, '42');
    await expect(resume()).rejects.toThrow(clientFailureCopy.lost_track.chat);
    expect(backendFetch).toHaveBeenCalledTimes(3);

    const controller = new AbortController();
    vi.mocked(backendFetch).mockReset().mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockImplementationOnce(async () => { controller.abort(); return stuck(); });
    await expect(resume(controller.signal)).rejects.toThrow('aborted');
    expect(backendFetch).toHaveBeenCalledTimes(2);
  });
});
